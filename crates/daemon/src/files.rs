//! What the files panel shows: a folder's entries, the repository's uncommitted
//! changes, a file's text and its diff. Read-only.

use crate::worktrees::git;
use pastre_protocol::{DirEntry, FileChange, FILE_READ_MAX, PDF_PART, PDF_READ_MAX, PICTURE_READ_MAX};
use anyhow::{Context, Result};
use std::{
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    process::Stdio,
};

/// Entries sent for one folder; a huge folder is cut (and says so).
const MAX_ENTRIES: usize = 2000;
/// Changes sent for one repository (a big untracked folder can list thousands).
const MAX_CHANGES: usize = 3000;
/// The longest diff sent.
const MAX_DIFF: usize = 2 * 1024 * 1024;

/// `path`'s entries without `.git`, folders first, then by name (case-insensitive).
/// Returns whether the list was cut.
pub fn list_dir(path: &Path) -> Result<(Vec<DirEntry>, bool)> {
    let mut entries: Vec<DirEntry> = std::fs::read_dir(path)
        .with_context(|| format!("reading {}", path.display()))?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            if name == ".git" {
                return None;
            }
            // Follows links, so a link to a folder opens like one.
            let dir = std::fs::metadata(e.path()).map(|m| m.is_dir()).unwrap_or(false);
            Some(DirEntry { name, dir, ignored: false })
        })
        .collect();
    entries.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    let truncated = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);
    mark_ignored(path, &mut entries);
    Ok((entries, truncated))
}

/// Sets `ignored` from git's ignore rules (nothing happens outside a repository).
fn mark_ignored(dir: &Path, entries: &mut [DirEntry]) {
    if entries.is_empty() {
        return;
    }
    // Folders with a trailing slash, so `name/` patterns match them.
    let names: Vec<String> =
        entries.iter().map(|e| if e.dir { format!("{}/", e.name) } else { e.name.clone() }).collect();
    let Ok(mut child) = git(dir)
        .args(["check-ignore", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
    else {
        return;
    };
    if let Some(mut stdin) = child.stdin.take() {
        let input = names.join("\0");
        // Written from a thread: git answers while reading, and a full pipe would block us.
        std::thread::spawn(move || {
            let _ = stdin.write_all(input.as_bytes());
        });
    }
    let Ok(out) = child.wait_with_output() else { return };
    // Exit 1: nothing ignored; 128: not a repository.
    if !out.status.success() {
        return;
    }
    let ignored: std::collections::HashSet<&[u8]> = out.stdout.split(|b| *b == 0).filter(|s| !s.is_empty()).collect();
    for (entry, name) in entries.iter_mut().zip(&names) {
        entry.ignored = ignored.contains(name.as_bytes());
    }
}

/// The repository containing `path` (its working tree) and its uncommitted changes,
/// untracked files included, as absolute paths. `None` outside a repository.
pub fn git_changes(path: &Path) -> Result<(Option<PathBuf>, Vec<FileChange>)> {
    let top = git(path).args(["rev-parse", "--show-toplevel"]).stderr(Stdio::null()).output().context("running git")?;
    if !top.status.success() {
        return Ok((None, Vec::new()));
    }
    let root = PathBuf::from(String::from_utf8_lossy(&top.stdout).trim_end());
    let out = git(&root)
        .args(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"])
        .stderr(Stdio::piped())
        .output()
        .context("running git status")?;
    anyhow::ensure!(out.status.success(), "git status: {}", String::from_utf8_lossy(&out.stderr).trim());
    let changes = out
        .stdout
        .split(|b| *b == 0)
        .filter(|rec| rec.len() > 3)
        .take(MAX_CHANGES)
        .map(|rec| FileChange {
            status: String::from_utf8_lossy(&rec[..2]).into_owned(),
            path: root.join(String::from_utf8_lossy(&rec[3..]).as_ref()),
        })
        .collect();
    Ok((Some(root), changes))
}

/// A file's text: `None` if it isn't text. Only the first `FILE_READ_MAX` bytes are
/// read (`truncated` says so). Returns the size too.
pub fn read_file(path: &Path) -> Result<(Option<String>, u64, bool)> {
    let file = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "{} is not a file", path.display());
    let size = meta.len();
    let mut bytes = Vec::new();
    file.take(FILE_READ_MAX).read_to_end(&mut bytes)?;
    let truncated = size > bytes.len() as u64;
    if bytes[..bytes.len().min(8192)].contains(&0) {
        return Ok((None, size, truncated));
    }
    let text = match String::from_utf8(bytes) {
        Ok(text) => text,
        Err(e) => {
            // Cut in the middle of a character, or not UTF-8 at all.
            let valid = e.utf8_error().valid_up_to();
            if !truncated || valid + 4 < e.as_bytes().len() {
                return Ok((None, size, truncated));
            }
            let mut bytes = e.into_bytes();
            bytes.truncate(valid);
            String::from_utf8(bytes).expect("checked")
        }
    };
    Ok((Some(text), size, truncated))
}

/// The MIME type of a picture, from its first bytes.
pub fn picture_mime(bytes: &[u8]) -> Option<&'static str> {
    let at = |i: usize, sig: &[u8]| bytes.len() >= i + sig.len() && &bytes[i..i + sig.len()] == sig;
    if at(0, b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if at(0, b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if at(0, b"GIF87a") || at(0, b"GIF89a") {
        Some("image/gif")
    } else if at(0, b"RIFF") && at(8, b"WEBP") {
        Some("image/webp")
    } else if at(4, b"ftypavif") || at(4, b"ftypavis") {
        Some("image/avif")
    } else if at(0, b"BM") && bytes.len() > 26 {
        Some("image/bmp")
    } else if at(0, b"\x00\x00\x01\x00") {
        Some("image/x-icon")
    } else {
        None
    }
}

/// A picture file as its MIME type and bytes. SVG is sent as an image too (an
/// `<img>` never runs its scripts).
pub fn read_picture(path: &Path) -> Result<(&'static str, Vec<u8>)> {
    let meta = std::fs::metadata(path).with_context(|| format!("opening {}", path.display()))?;
    anyhow::ensure!(meta.is_file(), "{} is not a file", path.display());
    anyhow::ensure!(
        meta.len() <= PICTURE_READ_MAX,
        "this picture is too big to show here ({} MB, {} MB at most)",
        meta.len().div_ceil(1024 * 1024),
        PICTURE_READ_MAX / (1024 * 1024)
    );
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    if let Some(mime) = picture_mime(&bytes) {
        return Ok((mime, bytes));
    }
    let svg = path.extension().is_some_and(|e| e.eq_ignore_ascii_case("svg"))
        && std::str::from_utf8(&bytes[..bytes.len().min(4096)]).is_ok_and(|t| t.contains("<svg"));
    anyhow::ensure!(svg, "not a picture this view can show");
    Ok(("image/svg+xml", bytes))
}

/// A part of a PDF file, from byte `from` on, and the whole file's size.
pub fn read_pdf(path: &Path, from: u64) -> Result<(Vec<u8>, u64)> {
    let mut file = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    let meta = file.metadata()?;
    anyhow::ensure!(meta.is_file(), "{} is not a file", path.display());
    let size = meta.len();
    anyhow::ensure!(
        size <= PDF_READ_MAX,
        "this PDF is too big to show here ({} MB, {} MB at most)",
        size.div_ceil(1024 * 1024),
        PDF_READ_MAX / (1024 * 1024)
    );
    file.seek(SeekFrom::Start(from))?;
    let mut bytes = Vec::new();
    file.take(PDF_PART).read_to_end(&mut bytes)?;
    // Some writers put a few bytes before the header: readers look for it in the first 1024.
    let header = &bytes[..bytes.len().min(1024)];
    anyhow::ensure!(from > 0 || header.windows(5).any(|w| w == b"%PDF-"), "not a PDF file");
    Ok((bytes, size))
}

/// The MIME type of a video a browser may play, from its first bytes.
pub fn video_mime(bytes: &[u8]) -> Option<&'static str> {
    let at = |i: usize, sig: &[u8]| bytes.get(i..i + sig.len()) == Some(sig);
    if at(4, b"ftyp") {
        // The same container holds pictures (AVIF, HEIC).
        let picture = [&b"avif"[..], b"avis", b"heic", b"heix", b"mif1", b"msf1"].iter().any(|brand| at(8, brand));
        if picture {
            None
        } else if at(8, b"qt  ") {
            Some("video/quicktime")
        } else {
            Some("video/mp4")
        }
    } else if [&b"moov"[..], b"mdat", b"wide"].iter().any(|atom| at(4, atom)) {
        Some("video/quicktime") // older files say no more
    } else if at(0, b"\x1a\x45\xdf\xa3") {
        let webm = bytes[..bytes.len().min(64)].windows(4).any(|w| w == b"webm");
        Some(if webm { "video/webm" } else { "video/x-matroska" })
    } else if at(0, b"OggS") {
        Some("video/ogg")
    } else {
        None
    }
}

/// Checks that `path` is a video: its MIME type and size.
pub fn check_video(path: &Path) -> Result<(&'static str, u64)> {
    let meta = std::fs::metadata(path).with_context(|| format!("opening {}", path.display()))?;
    anyhow::ensure!(meta.is_file(), "{} is not a file", path.display());
    let mut start = Vec::new();
    let file = std::fs::File::open(path).with_context(|| format!("opening {}", path.display()))?;
    file.take(64).read_to_end(&mut start)?;
    let mime = video_mime(&start).context("not a video this view can play")?;
    Ok((mime, meta.len()))
}

/// The uncommitted changes of `path` (a file) as a unified diff against `HEAD`,
/// staged and not; an untracked file shows as all added. Empty when unchanged.
pub fn file_diff(path: &Path) -> Result<(String, bool)> {
    let dir = path.parent().context("no folder")?;
    let name = path.file_name().context("no file name")?;
    let tracked = git(dir).args(["ls-files", "--error-unmatch", "--"]).arg(name).stdout(Stdio::null()).stderr(Stdio::null()).status().context("running git")?.success();
    let out = if tracked {
        // Without any commit yet, against the empty tree.
        let has_head = git(dir).args(["rev-parse", "--verify", "-q", "HEAD"]).stdout(Stdio::null()).status()?.success();
        let base = if has_head { "HEAD" } else { "4b825dc642cb6eb9a060e54bf8d69288fbee4904" };
        git(dir).args(["diff", "--no-color", "--no-ext-diff", base, "--"]).arg(name).output()
    } else {
        anyhow::ensure!(path.is_file(), "{} is not a file", path.display());
        // `--no-index` exits with 1 when the files differ.
        git(dir).args(["diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null"]).arg(name).output()
    }
    .context("running git diff")?;
    if !(out.status.success() || out.status.code() == Some(1) && !out.stdout.is_empty()) {
        anyhow::bail!("git diff: {}", String::from_utf8_lossy(&out.stderr).trim());
    }
    let truncated = out.stdout.len() > MAX_DIFF;
    let text = String::from_utf8_lossy(&out.stdout[..out.stdout.len().min(MAX_DIFF)]).into_owned();
    Ok((text, truncated))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn sh(dir: &Path, script: &str) {
        let out = Command::new("sh").arg("-c").arg(script).current_dir(dir).env("LC_ALL", "C").output().unwrap();
        assert!(out.status.success(), "{script}: {}", String::from_utf8_lossy(&out.stderr));
    }

    #[test]
    fn lists_folders_first_and_marks_ignored_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        sh(
            root,
            "git init -q -b main && mkdir -p src node_modules/x Build && touch b.txt A.md src/m.rs debug.log \
             && printf 'node_modules/\\n*.log\\n' > .gitignore",
        );
        let (entries, truncated) = list_dir(root).unwrap();
        assert!(!truncated);
        let names: Vec<_> = entries.iter().map(|e| (e.name.as_str(), e.dir, e.ignored)).collect();
        assert_eq!(
            names,
            [
                ("Build", true, false),
                ("node_modules", true, true),
                ("src", true, false),
                (".gitignore", false, false),
                ("A.md", false, false),
                ("b.txt", false, false),
                ("debug.log", false, true),
            ],
            ".git is hidden"
        );
    }

    #[test]
    fn outside_a_repository_nothing_is_ignored_and_there_are_no_changes() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("x.log"), "").unwrap();
        let (entries, _) = list_dir(dir.path()).unwrap();
        assert!(!entries[0].ignored);
        assert_eq!(git_changes(dir.path()).unwrap(), (None, vec![]));
    }

    #[test]
    fn changes_are_absolute_and_include_untracked_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        sh(
            &root,
            "git init -q -b main && git config user.name T && git config user.email t@example.com \
             && git config commit.gpgsign false && mkdir sub && echo 1 > a.txt && echo 1 > gone.txt \
             && git add -A && git commit -qm init \
             && echo 2 > a.txt && rm gone.txt && mkdir -p sub/new && echo n > 'sub/new/with space.txt'",
        );
        // Asked from a subfolder: the whole repository's changes.
        let (top, mut changes) = git_changes(&root.join("sub")).unwrap();
        assert_eq!(top.as_deref(), Some(root.as_path()));
        changes.sort_by(|a, b| a.path.cmp(&b.path));
        let got: Vec<_> = changes.iter().map(|c| (c.status.as_str(), c.path.clone())).collect();
        assert_eq!(
            got,
            [
                (" M", root.join("a.txt")),
                (" D", root.join("gone.txt")),
                ("??", root.join("sub/new/with space.txt")),
            ]
        );
    }

    #[test]
    fn reads_text_and_spots_binary_files() {
        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("a.txt");
        std::fs::write(&text, "héllo\n").unwrap();
        assert_eq!(read_file(&text).unwrap(), (Some("héllo\n".into()), 7, false));
        let bin = dir.path().join("b.bin");
        std::fs::write(&bin, b"PK\x03\x04\x00\x00").unwrap();
        assert_eq!(read_file(&bin).unwrap(), (None, 6, false));
        // A big file is cut, even in the middle of a character.
        let big = dir.path().join("big.txt");
        let mut content = "a".repeat(FILE_READ_MAX as usize - 1);
        content.push('é');
        std::fs::write(&big, &content).unwrap();
        let (got, size, truncated) = read_file(&big).unwrap();
        assert_eq!((got.unwrap().len() as u64, size, truncated), (FILE_READ_MAX - 1, FILE_READ_MAX + 1, true));
        assert!(read_file(dir.path()).is_err());
    }

    #[test]
    fn diffs_changed_new_and_unchanged_files() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        sh(
            &root,
            "git init -q -b main && git config user.name T && git config user.email t@example.com \
             && git config commit.gpgsign false && mkdir sub && printf 'one\\ntwo\\n' > sub/a.txt && echo same > b.txt \
             && git add -A && git commit -qm init && printf 'one\\nthree\\n' > sub/a.txt && echo new > 'c d.txt'",
        );
        let (diff, truncated) = file_diff(&root.join("sub/a.txt")).unwrap();
        assert!(!truncated);
        assert!(diff.contains("-two\n+three\n"), "{diff}");
        let (diff, _) = file_diff(&root.join("c d.txt")).unwrap();
        assert!(diff.contains("new file mode") && diff.contains("+new\n"), "{diff}");
        assert_eq!(file_diff(&root.join("b.txt")).unwrap().0, "");

        // Before the first commit: everything staged shows as added.
        let fresh = tempfile::tempdir().unwrap();
        sh(fresh.path(), "git init -q -b main && echo x > f.txt && git add f.txt");
        assert!(file_diff(&fresh.path().join("f.txt")).unwrap().0.contains("+x\n"));
    }

    #[test]
    fn reads_pictures_by_their_bytes() {
        let dir = tempfile::tempdir().unwrap();
        let png = dir.path().join("named.txt");
        std::fs::write(&png, b"\x89PNG\r\n\x1a\nrest").unwrap();
        assert_eq!(read_picture(&png).unwrap().0, "image/png", "the content counts, not the name");
        let svg = dir.path().join("logo.svg");
        std::fs::write(&svg, "<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>").unwrap();
        assert_eq!(read_picture(&svg).unwrap().0, "image/svg+xml");
        let text = dir.path().join("a.svg");
        std::fs::write(&text, "just text").unwrap();
        assert!(read_picture(&text).unwrap_err().to_string().contains("not a picture"));
        assert!(read_picture(dir.path()).is_err());
    }

    #[test]
    fn knows_videos_by_their_bytes() {
        assert_eq!(video_mime(b"\0\0\0\x20ftypisom\0\0\x02\0"), Some("video/mp4"));
        assert_eq!(video_mime(b"\0\0\0\x14ftypqt  \0\0\0\0"), Some("video/quicktime"));
        assert_eq!(video_mime(b"\x1a\x45\xdf\xa3\x9f\x42\x86\x81\x01\x42\x82\x84webm"), Some("video/webm"));
        assert_eq!(video_mime(b"\x1a\x45\xdf\xa3\xa3\x42\x82\x88matroska"), Some("video/x-matroska"));
        assert_eq!(video_mime(b"\0\0\0\x20ftypavif"), None, "a picture");
        assert_eq!(video_mime(b"text"), None);

        let dir = tempfile::tempdir().unwrap();
        let text = dir.path().join("a.mp4");
        std::fs::write(&text, "just text").unwrap();
        assert!(check_video(&text).unwrap_err().to_string().contains("not a video"));
        assert!(check_video(dir.path()).is_err());
    }

    #[test]
    fn reads_a_pdf_in_parts() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("a.pdf");
        let mut content = b"%PDF-1.7\n".to_vec();
        content.resize(PDF_PART as usize + 10, b'x');
        std::fs::write(&pdf, &content).unwrap();
        let (mut got, size) = read_pdf(&pdf, 0).unwrap();
        assert_eq!((got.len() as u64, size), (PDF_PART, PDF_PART + 10));
        got.extend(read_pdf(&pdf, PDF_PART).unwrap().0);
        assert_eq!(got, content);
        assert_eq!(read_pdf(&pdf, size).unwrap(), (Vec::new(), size));

        std::fs::write(&pdf, "just text").unwrap();
        assert!(read_pdf(&pdf, 0).unwrap_err().to_string().contains("not a PDF"));
        std::fs::File::create(&pdf).unwrap().set_len(PDF_READ_MAX + 1).unwrap();
        assert!(read_pdf(&pdf, 0).unwrap_err().to_string().contains("too big"));
        assert!(read_pdf(dir.path(), 0).is_err());
    }
}
