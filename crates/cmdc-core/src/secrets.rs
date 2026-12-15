//! Secret detection and scrubbing. The detection regex mirrors the legacy
//! `SECRET_RE` (credential-looking words/prefixes); `scrub_secrets` mirrors
//! the Cockpit's token-shape scrubbing used in snapshots, audit and memory.

use regex::Regex;
use std::sync::OnceLock;

fn secret_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r"(?i)(api[_-]?key|secret|password|passwd|token|bearer|private[_-]?key|BEGIN .*PRIVATE KEY|aws_access|ghp_[A-Za-z0-9]|sk-[A-Za-z0-9]|xox[baprs]-)",
        )
        .expect("valid SECRET_RE")
    })
}

/// True when the text looks like a credential (same test the legacy memory
/// store applied on write).
pub fn matches_secret(s: &str) -> bool {
    secret_re().is_match(s)
}

fn scrub_patterns() -> &'static Vec<Regex> {
    static RES: OnceLock<Vec<Regex>> = OnceLock::new();
    RES.get_or_init(|| {
        [
            r"\bsk-[A-Za-z0-9_\-]{12,}\b",
            r"\bgh[pousr]_[A-Za-z0-9]{16,}\b",
            r"\bgithub_pat_[A-Za-z0-9_]{16,}\b",
            r"\bAIza[0-9A-Za-z_\-]{20,}\b",
            r"(?i)\bBearer\s+[A-Za-z0-9._\-]{12,}\b",
            r"\b\d{8,10}:[A-Za-z0-9_\-]{30,}\b",
            r"\bxox[baprs]-[A-Za-z0-9\-]{10,}\b",
            r"\b[A-Fa-f0-9]{40,}\b",
        ]
        .iter()
        .map(|p| Regex::new(p).expect("valid scrub pattern"))
        .collect()
    })
}

/// Replace every well-known token shape with `[redacted]`.
pub fn scrub_secrets(s: &str) -> String {
    let mut out = s.to_string();
    for re in scrub_patterns() {
        out = re.replace_all(&out, "[redacted]").into_owned();
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detection_words() {
        assert!(matches_secret("api_key = abc"));
        assert!(matches_secret("the Bearer token"));
        assert!(matches_secret("BEGIN RSA PRIVATE KEY"));
        assert!(!matches_secret("hello world"));
    }

    #[test]
    fn scrubbing_shapes() {
        assert_eq!(
            scrub_secrets("key sk-abcdefghijklmnopqrstuvwx end"),
            "key [redacted] end"
        );
        assert_eq!(
            scrub_secrets("AIzaSyA1234567890abcdefghijklmnop"),
            "[redacted]"
        );
        assert_eq!(scrub_secrets("plain text"), "plain text");
    }
}
