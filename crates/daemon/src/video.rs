//! Videos played on a device: a file served by byte ranges, as players ask for it
//! (Safari plays nothing from a server without them). Nothing is converted: what
//! plays depends on the device.

use crate::{files, hub::Hub};
use axum::{
    body::{Body, Bytes},
    extract::{Path, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use std::{io::SeekFrom, sync::Arc};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// Read from the file at a time.
const CHUNK: u64 = 256 * 1024;

#[derive(Debug, PartialEq)]
enum Range {
    /// No range asked, or one we don't serve (several at once): the whole file, as HTTP allows.
    Whole,
    /// From the first byte to the last one, included.
    Part(u64, u64),
    /// Beyond the file's end.
    Outside,
}

fn parse_range(header: Option<&str>, size: u64) -> Range {
    let Some((from, to)) = header.and_then(|h| h.trim().strip_prefix("bytes=")).and_then(|r| r.split_once('-')) else {
        return Range::Whole;
    };
    let (from, to) = (from.trim(), to.trim());
    if from.is_empty() {
        // The last `to` bytes.
        return match to.parse::<u64>() {
            Ok(n) if n == 0 || size == 0 => Range::Outside,
            Ok(n) => Range::Part(size.saturating_sub(n), size - 1),
            Err(_) => Range::Whole,
        };
    }
    let Ok(from) = from.parse::<u64>() else { return Range::Whole };
    let to = match to {
        "" => u64::MAX,
        to => match to.parse::<u64>() {
            Ok(to) if to >= from => to,
            _ => return Range::Whole,
        },
    };
    if from >= size {
        return Range::Outside;
    }
    Range::Part(from, to.min(size - 1))
}

pub async fn handler(State(hub): State<Arc<Hub>>, Path(ticket): Path<String>, headers: HeaderMap) -> Response {
    let Some(path) = hub.remote.video_file(&ticket) else { return StatusCode::NOT_FOUND.into_response() };
    let checked = {
        let path = path.clone();
        tokio::task::spawn_blocking(move || files::check_video(&path)).await
    };
    let Ok(Ok((mime, _))) = checked else { return StatusCode::NOT_FOUND.into_response() };
    let Ok(mut file) = tokio::fs::File::open(&path).await else { return StatusCode::NOT_FOUND.into_response() };
    let Ok(size) = file.metadata().await.map(|m| m.len()) else { return StatusCode::NOT_FOUND.into_response() };

    let range = parse_range(headers.get(header::RANGE).and_then(|v| v.to_str().ok()), size);
    let (status, from, len) = match range {
        Range::Whole => (StatusCode::OK, 0, size),
        Range::Part(from, to) => (StatusCode::PARTIAL_CONTENT, from, to - from + 1),
        Range::Outside => {
            return (StatusCode::RANGE_NOT_SATISFIABLE, [(header::CONTENT_RANGE, format!("bytes */{size}"))]).into_response()
        }
    };
    if file.seek(SeekFrom::Start(from)).await.is_err() {
        return StatusCode::INTERNAL_SERVER_ERROR.into_response();
    }
    let body = futures_util::stream::try_unfold((file, len), move |(mut file, left)| {
        let (hub, ticket) = (hub.clone(), ticket.clone());
        async move {
            if left == 0 {
                return Ok(None);
            }
            // A device revoked meanwhile gets no more of it.
            if hub.remote.video_file(&ticket).is_none() {
                return Err(std::io::Error::other("access revoked"));
            }
            let mut chunk = vec![0; left.min(CHUNK) as usize];
            let n = file.read(&mut chunk).await?;
            if n == 0 {
                return Err(std::io::ErrorKind::UnexpectedEof.into()); // cut short meanwhile
            }
            chunk.truncate(n);
            Ok(Some((Bytes::from(chunk), (file, left - n as u64))))
        }
    });
    let mut response = (
        status,
        [
            (header::CONTENT_TYPE, mime.to_string()),
            (header::CONTENT_LENGTH, len.to_string()),
            (header::ACCEPT_RANGES, "bytes".to_string()),
            (header::CACHE_CONTROL, "private, no-cache".to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
        Body::from_stream(body),
    )
        .into_response();
    if status == StatusCode::PARTIAL_CONTENT {
        let value = format!("bytes {from}-{}/{size}", from + len - 1);
        response.headers_mut().insert(header::CONTENT_RANGE, value.parse().expect("ASCII"));
    }
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_ranges() {
        assert_eq!(parse_range(None, 100), Range::Whole);
        assert_eq!(parse_range(Some("bytes=0-1"), 100), Range::Part(0, 1), "Safari's first question");
        assert_eq!(parse_range(Some("bytes=10-"), 100), Range::Part(10, 99));
        assert_eq!(parse_range(Some("bytes=10-500"), 100), Range::Part(10, 99));
        assert_eq!(parse_range(Some("bytes=-30"), 100), Range::Part(70, 99));
        assert_eq!(parse_range(Some("bytes=-300"), 100), Range::Part(0, 99));
        assert_eq!(parse_range(Some("bytes=100-"), 100), Range::Outside);
        assert_eq!(parse_range(Some("bytes=-0"), 100), Range::Outside);
        assert_eq!(parse_range(Some("bytes=0-"), 0), Range::Outside);
        for odd in ["bytes=5-2", "bytes=0-1,5-6", "bytes=a-b", "lines=0-1"] {
            assert_eq!(parse_range(Some(odd), 100), Range::Whole, "{odd}");
        }
    }
}
