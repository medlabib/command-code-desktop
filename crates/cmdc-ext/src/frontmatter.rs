//! Minimal YAML-frontmatter splitter for `SKILL.md` and plugin command files.
//!
//! Only what the extension format needs is supported: a `---` delimited header
//! of `key: value` lines (quoted or plain scalars) followed by a markdown body.
//! Nested YAML, block scalars and inline comments are deliberately not parsed.

/// Split a document into optional frontmatter key/value pairs and its body.
///
/// Returns `(None, content)` when the document has no closed frontmatter
/// block; the whole document is then treated as the body.
pub(crate) fn parse_document(content: &str) -> (Option<Vec<(String, String)>>, &str) {
    let content = content.strip_prefix('\u{feff}').unwrap_or(content);
    let Some(first_end) = content.find('\n') else {
        return (None, content);
    };
    if content[..first_end].trim_end_matches('\r').trim() != "---" {
        return (None, content);
    }

    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut position = first_end + 1;
    while position <= content.len() {
        let rest = &content[position..];
        let (line, next) = match rest.find('\n') {
            Some(index) => (&rest[..index], position + index + 1),
            None => (rest, content.len()),
        };
        let clean = line.trim_end_matches('\r').trim();
        if clean == "---" || clean == "..." {
            let body = &content[next.min(content.len())..];
            return (Some(pairs), body);
        }
        if let Some((key, value)) = line.trim_end_matches('\r').split_once(':') {
            let key = key.trim();
            if !key.is_empty() {
                pairs.push((key.to_string(), parse_scalar(value)));
            }
        }
        if next >= content.len() {
            break;
        }
        position = next;
    }

    (None, content)
}

/// First value for `key` from parsed frontmatter pairs.
pub(crate) fn value<'a>(pairs: &'a [(String, String)], key: &str) -> Option<&'a str> {
    pairs
        .iter()
        .find(|(candidate, _)| candidate == key)
        .map(|(_, value)| value.as_str())
}

fn parse_scalar(raw: &str) -> String {
    let value = raw.trim();
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        return unescape_double_quoted(&value[1..value.len() - 1]);
    }
    if value.len() >= 2 && value.starts_with('\'') && value.ends_with('\'') {
        return value[1..value.len() - 1].replace("''", "'");
    }
    value.to_string()
}

fn unescape_double_quoted(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            out.push(ch);
            continue;
        }
        match chars.next() {
            Some('n') => out.push('\n'),
            Some('r') => out.push('\r'),
            Some('t') => out.push('\t'),
            Some('"') => out.push('"'),
            Some('\\') => out.push('\\'),
            Some(other) => {
                out.push('\\');
                out.push(other);
            }
            None => out.push('\\'),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_plain_and_quoted_frontmatter() {
        let doc =
            "---\nname: demo\ndescription: \"A: quoted \\\"value\\\"\"\n---\n\n# Body\ntext\n";
        let (pairs, body) = parse_document(doc);
        let pairs = pairs.expect("frontmatter");
        assert_eq!(value(&pairs, "name"), Some("demo"));
        assert_eq!(value(&pairs, "description"), Some("A: quoted \"value\""));
        assert_eq!(body.trim(), "# Body\ntext");
    }

    #[test]
    fn handles_crlf_and_missing_frontmatter() {
        let doc = "---\r\nname: win\r\n---\r\nbody";
        let (pairs, body) = parse_document(doc);
        assert_eq!(value(&pairs.expect("frontmatter"), "name"), Some("win"));
        assert_eq!(body.trim(), "body");

        let plain = "# Just a heading\ncontent";
        let (pairs, body) = parse_document(plain);
        assert!(pairs.is_none());
        assert_eq!(body, plain);
    }

    #[test]
    fn unclosed_frontmatter_is_body() {
        let doc = "---\nname: broken\nbody";
        let (pairs, body) = parse_document(doc);
        assert!(pairs.is_none());
        assert_eq!(body, doc);
    }

    #[test]
    fn single_quoted_scalar_unescapes_quotes() {
        let doc = "---\ndescription: 'it''s fine'\n---\nbody";
        let (pairs, _) = parse_document(doc);
        let pairs = pairs.expect("frontmatter");
        assert_eq!(value(&pairs, "description"), Some("it's fine"));
    }
}
