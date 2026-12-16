//! Inline review comments on diff lines, attached to the next agent message
//! (Antigravity-style line feedback). Pure formatting helpers, GUI-free.

use crate::jsutil::cap_str;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ReviewComment {
    pub path: String,
    pub line: usize,
    pub text: String,
}

impl ReviewComment {
    pub fn reference(&self) -> String {
        format!("{} #L{}", self.path, self.line)
    }
}

/// Render comments as a block the agent can act on. Bounded: at most 20
/// comments, 500 chars each, path capped at 200. Empty input → empty string.
pub fn format_comments(comments: &[ReviewComment]) -> String {
    let mut lines: Vec<String> = Vec::new();
    for c in comments.iter().take(20) {
        let text = c.text.trim();
        if text.is_empty() {
            continue;
        }
        lines.push(format!(
            "- {} #L{}: {}",
            cap_str(c.path.trim(), 200),
            c.line,
            cap_str(text, 500)
        ));
    }
    if lines.is_empty() {
        return String::new();
    }
    format!("Review comments to address:\n{}", lines.join("\n"))
}

/// Append review comments to a user prompt (no-op when there are none).
pub fn append_to_prompt(prompt: &str, comments: &[ReviewComment]) -> String {
    let block = format_comments(comments);
    if block.is_empty() {
        prompt.to_string()
    } else if prompt.trim().is_empty() {
        block
    } else {
        format!("{}\n\n{}", prompt.trim_end(), block)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn c(path: &str, line: usize, text: &str) -> ReviewComment {
        ReviewComment {
            path: path.into(),
            line,
            text: text.into(),
        }
    }

    #[test]
    fn formats_comments_with_file_and_line() {
        let comments = vec![
            c("src/app.rs", 42, "rename this to retry"),
            c("src/app.rs", 7, ""),
        ];
        let out = format_comments(&comments);
        assert!(out.starts_with("Review comments to address:\n"));
        assert!(out.contains("- src/app.rs #L42: rename this to retry"));
        assert!(!out.contains("#L7"), "empty comments are skipped");
        assert_eq!(format_comments(&[]), "");
        assert_eq!(format_comments(&[c("a", 1, "   ")]), "");
    }

    #[test]
    fn append_is_bounded_and_noop_without_comments() {
        assert_eq!(append_to_prompt("hello", &[]), "hello");
        let long = "x".repeat(2000);
        let out = append_to_prompt("hello", &[c("a.rs", 3, &long)]);
        assert!(out.starts_with("hello\n\nReview comments to address:"));
        let comment_part = out.split("Review comments to address:").nth(1).unwrap();
        assert!(comment_part.len() < 600, "comment text capped at 500 chars");
        assert!(append_to_prompt("   ", &[c("a.rs", 3, "fix")]).starts_with("Review comments"));
        let many: Vec<ReviewComment> = (0..30).map(|i| c("a.rs", i + 1, "fix")).collect();
        let out = format_comments(&many);
        assert_eq!(out.matches("\n- ").count(), 20, "at most 20 comments");
    }
}
