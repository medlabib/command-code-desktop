//! Path and URI helpers.
//!
//! `file_uri` is purely lexical (plus an optional current-directory anchor for
//! relative inputs), so Windows-style paths produce the same URI on every host.
//! `uri_key` maps a `file:` URI back to a comparable path key; language servers
//! sometimes re-encode a URI (for example `%3A` for the drive colon or a
//! lower-case drive letter), so diagnostics are cached under that key instead of
//! under the raw URI string.

use std::path::{Component, Path, PathBuf};

const HEX: &[u8; 16] = b"0123456789ABCDEF";

/// Convert a filesystem path to a `file:///` URI.
///
/// Windows paths become `file:///C:/...` (drive colon kept, backslashes turned
/// into forward slashes), UNC paths become `file://server/share/...`, and Unix
/// paths become `file:///home/...`. Spaces, `#`, `?`, `%`, non-ASCII bytes and
/// other characters outside the URI unreserved set are percent-encoded.
/// Relative paths are resolved against the current directory when possible.
pub fn file_uri(path: &Path) -> String {
    let raw = strip_verbatim_prefix(&path.to_string_lossy());
    if is_windows_like(&raw) {
        let forward = raw.replace('\\', "/");
        if let Some(rest) = forward.strip_prefix("//") {
            return format!("file://{}", encode_uri_path(rest));
        }
        return format!("file:///{}", encode_uri_path(&forward));
    }
    if let Some(rest) = raw.strip_prefix('/') {
        return format!("file:///{}", encode_uri_path(rest));
    }
    // A relative path cannot be represented as an absolute file URI directly;
    // anchor it to the current directory when that is available.
    if let Ok(cwd) = std::env::current_dir() {
        return file_uri(&cwd.join(path));
    }
    format!("file:///{}", encode_uri_path(&raw))
}

/// Resolve a workspace root to an absolute, cleaned path.
pub(crate) fn resolve_workspace_root(root: &Path) -> Result<PathBuf, String> {
    let absolute = if root.is_absolute() {
        root.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("failed to resolve the current directory: {e}"))?
            .join(root)
    };
    Ok(match std::fs::canonicalize(&absolute) {
        Ok(canonical) => clean_path(canonical),
        Err(_) => lexically_normalize(&absolute),
    })
}

/// Turn a caller-supplied path (absolute or workspace-relative) into an
/// absolute, canonical path when the file exists, or a lexically normalised
/// path when it does not. Windows verbatim prefixes (`\\?\`) are removed.
pub(crate) fn normalize_file_path(root: &Path, path: &str) -> PathBuf {
    let candidate = Path::new(path);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        root.join(candidate)
    };
    match std::fs::canonicalize(&joined) {
        Ok(canonical) => clean_path(canonical),
        Err(_) => lexically_normalize(&joined),
    }
}

/// Comparable cache key for a URI. `file:` URIs are percent-decoded and
/// normalised so `file:///c%3A/work/a.rs` and `file:///C:/work/a.rs` match.
pub(crate) fn uri_key(uri: &str) -> String {
    let Some(rest) = uri.strip_prefix("file://") else {
        return uri.to_string();
    };
    let decoded = percent_decode(rest).replace('\\', "/");
    let mut key = if decoded.starts_with('/') && is_drive_like(&decoded[1..]) {
        decoded[1..].to_string()
    } else {
        decoded
    };
    if is_drive_like(&key) {
        // Drive letters are case-insensitive; normalise them so `c:/x` and
        // `C:/x` resolve to the same entry.
        let mut bytes = key.into_bytes();
        bytes[0] = bytes[0].to_ascii_uppercase();
        key = String::from_utf8(bytes).unwrap_or_default();
    }
    key
}

fn strip_verbatim_prefix(raw: &str) -> String {
    if let Some(rest) = raw.strip_prefix("\\\\?\\UNC\\") {
        return format!("\\\\{rest}");
    }
    if let Some(rest) = raw.strip_prefix("\\\\?\\") {
        return rest.to_string();
    }
    raw.to_string()
}

fn is_drive_like(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_windows_like(raw: &str) -> bool {
    raw.starts_with('\\') || is_drive_like(raw)
}

fn encode_uri_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 16);
    for &byte in path.as_bytes() {
        let keep =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~' | b'/' | b':');
        if keep {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push(char::from(HEX[(byte >> 4) as usize]));
            out.push(char::from(HEX[(byte & 0x0f) as usize]));
        }
    }
    out
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' && index + 2 < bytes.len() {
            if let (Some(high), Some(low)) =
                (hex_value(bytes[index + 1]), hex_value(bytes[index + 2]))
            {
                out.push((high << 4) | low);
                index += 3;
                continue;
            }
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Remove a Windows verbatim prefix and normalise separators to `/`.
pub(crate) fn clean_path(path: PathBuf) -> PathBuf {
    let text = path.to_string_lossy().replace('\\', "/");
    if let Some(rest) = text.strip_prefix("//?/UNC/") {
        PathBuf::from(format!("//{rest}"))
    } else if let Some(rest) = text.strip_prefix("//?/") {
        PathBuf::from(rest)
    } else {
        path
    }
}

/// Resolve `.` and `..` without touching the filesystem.
fn lexically_normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                let last = out.components().next_back();
                if matches!(last, Some(Component::Normal(_))) {
                    out.pop();
                } else if !matches!(last, Some(Component::RootDir | Component::Prefix(_))) {
                    out.push(component.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_drive_paths_become_file_uris() {
        let uri = file_uri(Path::new(r"C:\Users\Test User\my project\a#b.rs"));
        assert_eq!(uri, "file:///C:/Users/Test%20User/my%20project/a%23b.rs");
        assert!(!uri.contains(' '));
        assert!(!uri.contains('#'));
    }

    #[test]
    fn forward_slash_drive_paths_work_on_every_host() {
        let uri = file_uri(Path::new("C:/Users/Test User/src/main.rs"));
        assert_eq!(uri, "file:///C:/Users/Test%20User/src/main.rs");
    }

    #[test]
    fn unix_paths_become_file_uris() {
        let uri = file_uri(Path::new("/home/user/my project/a#b.rs"));
        assert_eq!(uri, "file:///home/user/my%20project/a%23b.rs");
        assert!(uri.starts_with("file:///"));
        assert!(!uri.contains(' '));
        assert!(!uri.contains('#'));
    }

    #[test]
    fn question_marks_percent_and_unicode_are_encoded() {
        let uri = file_uri(Path::new("/tmp/a?b%c\u{00e9}.rs"));
        assert_eq!(uri, "file:///tmp/a%3Fb%25c%C3%A9.rs");
    }

    #[test]
    fn verbatim_windows_prefix_is_removed() {
        assert_eq!(
            file_uri(Path::new(r"\\?\C:\work dir\a.rs")),
            "file:///C:/work%20dir/a.rs"
        );
        assert_eq!(
            file_uri(Path::new(r"\\?\UNC\server\share\a b.rs")),
            "file://server/share/a%20b.rs"
        );
    }

    #[test]
    fn unc_paths_become_file_uris() {
        let uri = file_uri(Path::new(r"\\server\share\dir\a b.rs"));
        assert_eq!(uri, "file://server/share/dir/a%20b.rs");
    }

    #[test]
    fn uri_key_matches_differently_encoded_file_uris() {
        let key = uri_key("file:///C:/Users/Test%20User/a%23b.rs");
        assert_eq!(key, "C:/Users/Test User/a#b.rs");
        assert_eq!(uri_key("file:///C:/Users/Test%20User/a%23b.rs"), key);
        assert_eq!(uri_key("file:///C:/Users/Test User/a#b.rs"), key);
        assert_eq!(uri_key("file:///c:/Users/Test%20User/a%23b.rs"), key);
        assert_eq!(uri_key("file:///c%3A/Users/Test%20User/a%23b.rs"), key);
        // Non-file URIs (e.g. untitled: buffers) are kept verbatim.
        assert_eq!(uri_key("untitled:Untitled-1"), "untitled:Untitled-1");
    }

    #[test]
    fn uri_key_handles_unix_paths() {
        assert_eq!(
            uri_key("file:///home/user/my%20project/a%23b.rs"),
            "/home/user/my project/a#b.rs"
        );
        assert_eq!(
            uri_key("file:///home/user/my project/a#b.rs"),
            "/home/user/my project/a#b.rs"
        );
    }

    #[test]
    fn lexical_normalisation_resolves_dots() {
        assert_eq!(
            lexically_normalize(Path::new("/work/crates/../src/main.rs")),
            PathBuf::from("/work/src/main.rs")
        );
        #[cfg(windows)]
        assert_eq!(
            lexically_normalize(Path::new(r"C:\work\crates\..\src\main.rs")),
            PathBuf::from(r"C:\work\src\main.rs")
        );
    }

    #[test]
    fn uri_key_round_trips_through_file_uri() {
        let paths = [
            Path::new("/home/user/my project/a#b.rs"),
            Path::new("/home/user/a?b%c.rs"),
            Path::new("C:/Users/Test User/a#b.rs"),
            Path::new(r"\\?\C:\work dir\a.rs"),
        ];
        for path in paths {
            let uri = file_uri(path);
            let expected = strip_verbatim_prefix(&path.to_string_lossy()).replace('\\', "/");
            assert_eq!(uri_key(&uri), expected, "uri {uri} for {path:?}");
        }
    }
}
