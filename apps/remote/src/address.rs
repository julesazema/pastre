//! The address of the computer running Pastre, as typed or pasted.

use tauri::Url;

/// The page to open: the computer's origin, with the pairing code when a pairing
/// link (`…/#pair=CODE`) was pasted.
pub fn parse(typed: &str) -> Result<Url, String> {
    let typed = typed.trim();
    if typed.is_empty() {
        return Err("Type the computer's address.".into());
    }
    let with_scheme = if typed.contains("://") { typed.to_string() } else { format!("https://{typed}") };
    let mut url = Url::parse(&with_scheme).map_err(|_| format!("“{typed}” is not an address."))?;
    let here = matches!(url.host_str(), Some("localhost" | "127.0.0.1"));
    if url.host_str().is_none() || !(url.scheme() == "https" || (url.scheme() == "http" && here)) {
        return Err("The address starts with https:// (Settings → Remote access shows it).".into());
    }
    let pairing = url.fragment().filter(|f| f.starts_with("pair=")).map(str::to_string);
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(pairing.as_deref());
    Ok(url)
}

/// `https://host[:port]`, what is kept and compared.
pub fn origin(url: &Url) -> String {
    url.origin().ascii_serialization()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_completed_and_cleaned() {
        let ok = |s: &str| parse(s).unwrap().to_string();
        assert_eq!(ok(" desk.tail1.ts.net "), "https://desk.tail1.ts.net/");
        assert_eq!(ok("https://desk.tail1.ts.net:8443/x?y=1#session=2"), "https://desk.tail1.ts.net:8443/");
        assert_eq!(ok("https://desk.tail1.ts.net/#pair=ABCD-EFGH"), "https://desk.tail1.ts.net/#pair=ABCD-EFGH");
        assert_eq!(ok("https://me:secret@desk.ts.net"), "https://desk.ts.net/");
        assert_eq!(ok("http://127.0.0.1:7458"), "http://127.0.0.1:7458/");
        assert_eq!(origin(&parse("desk.ts.net:443/#pair=A").unwrap()), "https://desk.ts.net");
    }

    #[test]
    fn only_secure_addresses() {
        for bad in ["", "http://desk.tail1.ts.net", "file:///etc/passwd", "javascript://x", "a b"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
}
