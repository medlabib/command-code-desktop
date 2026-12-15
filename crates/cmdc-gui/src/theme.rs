//! Built-in color themes. Each theme supplies egui visuals plus the palette
//! used by the editor/diff/chat accents. Switching is live and persisted in
//! `.cmd-ui/gui-settings.json`.

use eframe::egui::{self, Color32, Stroke};
use std::sync::{OnceLock, RwLock};

#[derive(Clone, Copy, Debug)]
pub struct ThemeDef {
    pub id: &'static str,
    pub name: &'static str,
    pub dark: bool,
    pub bg: Color32,
    pub deep: Color32,
    pub raise: Color32,
    pub hover: Color32,
    pub active: Color32,
    pub faint: Color32,
    pub border: Color32,
    pub text: Color32,
    pub weak: Color32,
    pub accent: Color32,
    pub green: Color32,
    pub red: Color32,
    pub yellow: Color32,
    pub blue: Color32,
    pub purple: Color32,
    pub selection: Color32,
    pub code_bg: Color32,
    pub code_text: Color32,
}

const fn hex(v: u32) -> Color32 {
    Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8)
}

#[allow(clippy::too_many_arguments)]
const fn make(
    id: &'static str,
    name: &'static str,
    dark: bool,
    bg: u32,
    deep: u32,
    raise: u32,
    hover: u32,
    active: u32,
    faint: u32,
    border: u32,
    text: u32,
    weak: u32,
    accent: u32,
    green: u32,
    red: u32,
    yellow: u32,
    blue: u32,
    purple: u32,
    selection: u32,
    code_bg: u32,
    code_text: u32,
) -> ThemeDef {
    ThemeDef {
        id,
        name,
        dark,
        bg: hex(bg),
        deep: hex(deep),
        raise: hex(raise),
        hover: hex(hover),
        active: hex(active),
        faint: hex(faint),
        border: hex(border),
        text: hex(text),
        weak: hex(weak),
        accent: hex(accent),
        green: hex(green),
        red: hex(red),
        yellow: hex(yellow),
        blue: hex(blue),
        purple: hex(purple),
        selection: hex(selection),
        code_bg: hex(code_bg),
        code_text: hex(code_text),
    }
}

/// All built-in themes, in display order.
pub fn all() -> Vec<ThemeDef> {
    vec![
        make(
            "midnight", "Midnight", true, 0x16181d, 0x0f1115, 0x1e2128, 0x262a33, 0x2e333e,
            0x1a1d23, 0x2a2f39, 0xd7dce5, 0x8c93a0, 0x6cb6ff, 0x7fd088, 0xf07676, 0xe6c06a,
            0x6cb6ff, 0xb58cff, 0x2c4a6e, 0x0f1115, 0xcfd6e4,
        ),
        make(
            "obsidian", "Obsidian", true, 0x141414, 0x0d0d0d, 0x1f1f1f, 0x2a2a2a, 0x333333,
            0x191919, 0x2c2c2c, 0xe2e2e2, 0x8f8f8f, 0xd0a85c, 0x8bc98b, 0xe27777, 0xe0b060,
            0x8bb8e8, 0xc39be8, 0x3a3a52, 0x0d0d0d, 0xdcdcdc,
        ),
        make(
            "nord", "Nord", true, 0x2e3440, 0x242933, 0x3b4252, 0x434c5e, 0x4c566a, 0x333b48,
            0x434c5e, 0xe5e9f0, 0x9aa4b6, 0x88c0d0, 0xa3be8c, 0xbf616a, 0xebcb8b, 0x81a1c1,
            0xb48ead, 0x4c566a, 0x242933, 0xe5e9f0,
        ),
        make(
            "gruvbox", "Gruvbox", true, 0x282828, 0x1d2021, 0x3c3836, 0x504945, 0x665c54, 0x32302f,
            0x504945, 0xebdbb2, 0xa89984, 0xfabd2f, 0xb8bb26, 0xfb4934, 0xfabd2f, 0x83a598,
            0xd3869b, 0x504945, 0x1d2021, 0xebdbb2,
        ),
        make(
            "dracula", "Dracula", true, 0x282a36, 0x21222c, 0x343746, 0x44475a, 0x565a73, 0x2f313f,
            0x44475a, 0xf8f8f2, 0xa6aac2, 0xbd93f9, 0x50fa7b, 0xff5555, 0xf1fa8c, 0x8be9fd,
            0xff79c6, 0x44475a, 0x21222c, 0xf8f8f2,
        ),
        make(
            "tokyo-night",
            "Tokyo Night",
            true,
            0x1a1b26,
            0x16161e,
            0x24283b,
            0x2e3448,
            0x3b4261,
            0x1f2335,
            0x2e3448,
            0xc0caf5,
            0x7f88b3,
            0x7aa2f7,
            0x9ece6a,
            0xf7768e,
            0xe0af68,
            0x7dcfff,
            0xbb9af7,
            0x33467c,
            0x16161e,
            0xc0caf5,
        ),
        make(
            "solarized-light",
            "Solarized Light",
            false,
            0xfdf6e3,
            0xf7efd9,
            0xeee8d5,
            0xe6dfc8,
            0xddd6c0,
            0xf5eedb,
            0xd9d2c0,
            0x3b4a54,
            0x7c8a93,
            0x268bd2,
            0x2e8b57,
            0xdc322f,
            0xb58900,
            0x268bd2,
            0x6c71c4,
            0xcfe3f2,
            0xf7efd9,
            0x3b4a54,
        ),
        make(
            "github-light",
            "GitHub Light",
            false,
            0xffffff,
            0xf6f8fa,
            0xf0f2f5,
            0xe6e9ee,
            0xd8dde4,
            0xf6f8fa,
            0xd0d7de,
            0x1f2328,
            0x59636e,
            0x0969da,
            0x1a7f37,
            0xcf222e,
            0x9a6700,
            0x0969da,
            0x8250df,
            0xb6d7ff,
            0xf6f8fa,
            0x1f2328,
        ),
        make(
            "matrix", "Matrix", true, 0x000000, 0x000000, 0x0a140a, 0x122412, 0x1a331a, 0x050a05,
            0x1f4d1f, 0xc8ffc8, 0x6ac46a, 0x00ff66, 0x00ff66, 0xff5555, 0xffee55, 0x55ccff,
            0xcc99ff, 0x0f3a0f, 0x000000, 0xb8ffb8,
        ),
    ]
}

pub const DEFAULT_THEME: &str = "midnight";

pub fn find(id: &str) -> ThemeDef {
    all()
        .into_iter()
        .find(|t| t.id == id)
        .unwrap_or_else(|| all()[0])
}

static CURRENT: OnceLock<RwLock<ThemeDef>> = OnceLock::new();

fn cell() -> &'static RwLock<ThemeDef> {
    CURRENT.get_or_init(|| RwLock::new(find(DEFAULT_THEME)))
}

pub fn set_current(t: &ThemeDef) {
    if let Ok(mut c) = cell().write() {
        *c = *t;
    }
}

pub fn current() -> ThemeDef {
    cell()
        .read()
        .map(|c| *c)
        .unwrap_or_else(|_| find(DEFAULT_THEME))
}

/// Use a theme now (sets the global palette) and build its egui visuals so
/// the caller can apply them to the context.
pub fn activate(id: &str) -> (ThemeDef, egui::Visuals) {
    let t = find(id);
    set_current(&t);
    (t, visuals(&t))
}

/// Build egui visuals for a theme.
pub fn visuals(t: &ThemeDef) -> egui::Visuals {
    let mut v = if t.dark {
        egui::Visuals::dark()
    } else {
        egui::Visuals::light()
    };
    v.panel_fill = t.bg;
    v.window_fill = t.bg;
    v.window_stroke = Stroke::new(1.0, t.border);
    v.faint_bg_color = t.faint;
    v.extreme_bg_color = t.deep;
    v.text_edit_bg_color = Some(t.deep);
    v.code.bg_color = t.code_bg;
    v.code.text_color = Some(t.code_text);
    v.override_text_color = Some(t.text);
    v.weak_text_color = Some(t.weak);
    v.hyperlink_color = t.accent;
    v.warn_fg_color = t.yellow;
    v.error_fg_color = t.red;
    v.selection.bg_fill = t.selection;
    v.selection.stroke = Stroke::new(1.0, t.accent);
    v.widgets.noninteractive.bg_fill = t.bg;
    v.widgets.noninteractive.weak_bg_fill = t.bg;
    v.widgets.noninteractive.fg_stroke = Stroke::new(1.0, t.text);
    v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, t.border);
    v.widgets.inactive.bg_fill = t.raise;
    v.widgets.inactive.weak_bg_fill = t.raise;
    v.widgets.inactive.fg_stroke = Stroke::new(1.0, t.text);
    v.widgets.inactive.bg_stroke = Stroke::new(1.0, t.border);
    v.widgets.hovered.bg_fill = t.hover;
    v.widgets.hovered.weak_bg_fill = t.hover;
    v.widgets.hovered.fg_stroke = Stroke::new(1.0, t.text);
    v.widgets.hovered.bg_stroke = Stroke::new(1.0, t.accent);
    v.widgets.active.bg_fill = t.active;
    v.widgets.active.weak_bg_fill = t.active;
    v.widgets.active.fg_stroke = Stroke::new(1.0, t.text);
    v.widgets.active.bg_stroke = Stroke::new(1.0, t.accent);
    v.widgets.open.bg_fill = t.raise;
    v.widgets.open.weak_bg_fill = t.raise;
    v.widgets.open.bg_stroke = Stroke::new(1.0, t.border);
    v.widgets.open.fg_stroke = Stroke::new(1.0, t.text);
    v
}

/* ---- palette shortcuts used across the UI ---- */

pub fn accent() -> Color32 {
    current().accent
}
pub fn ok() -> Color32 {
    current().green
}
pub fn warn() -> Color32 {
    current().yellow
}
pub fn err() -> Color32 {
    current().red
}
pub fn dim() -> Color32 {
    current().weak
}
pub fn text() -> Color32 {
    current().text
}
pub fn diff_color(t: char) -> Color32 {
    match t {
        '+' => ok(),
        '-' => err(),
        _ => dim(),
    }
}

/* ---- editor syntax highlighting ---- */

#[derive(Clone, Copy, PartialEq, Eq)]
enum Lang {
    Rust,
    Js,
    Ts,
    Py,
    Json,
    Toml,
    Yaml,
    Shell,
    Markdown,
    Generic,
}

fn lang_for(path: &str) -> Lang {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "rs" => Lang::Rust,
        "js" | "jsx" | "mjs" | "cjs" => Lang::Js,
        "ts" | "tsx" => Lang::Ts,
        "py" => Lang::Py,
        "json" => Lang::Json,
        "toml" => Lang::Toml,
        "yml" | "yaml" => Lang::Yaml,
        "sh" | "bash" | "ps1" | "bat" | "cmd" => Lang::Shell,
        "md" | "markdown" => Lang::Markdown,
        _ => Lang::Generic,
    }
}

fn keywords(lang: Lang) -> &'static [&'static str] {
    match lang {
        Lang::Rust => &[
            "fn",
            "let",
            "mut",
            "pub",
            "use",
            "mod",
            "struct",
            "enum",
            "impl",
            "trait",
            "for",
            "while",
            "loop",
            "if",
            "else",
            "match",
            "return",
            "true",
            "false",
            "self",
            "Self",
            "crate",
            "const",
            "static",
            "async",
            "await",
            "move",
            "ref",
            "where",
            "type",
            "unsafe",
            "as",
            "in",
            "dyn",
            "Some",
            "None",
            "Ok",
            "Err",
            "break",
            "continue",
            "extern",
            "super",
            "macro_rules",
            "unsafe",
        ],
        Lang::Js | Lang::Ts => &[
            "function",
            "const",
            "let",
            "var",
            "if",
            "else",
            "for",
            "while",
            "return",
            "import",
            "export",
            "from",
            "class",
            "extends",
            "new",
            "async",
            "await",
            "try",
            "catch",
            "throw",
            "typeof",
            "this",
            "null",
            "undefined",
            "true",
            "false",
            "interface",
            "type",
            "enum",
            "public",
            "private",
            "implements",
            "of",
            "in",
            "instanceof",
            "switch",
            "case",
            "break",
        ],
        Lang::Py => &[
            "def", "class", "import", "from", "return", "if", "elif", "else", "for", "while", "in",
            "not", "and", "or", "None", "True", "False", "try", "except", "with", "as", "lambda",
            "pass", "break", "continue", "raise", "yield", "async", "await", "global", "nonlocal",
        ],
        Lang::Json | Lang::Toml | Lang::Yaml | Lang::Shell => &["true", "false", "null"],
        Lang::Markdown => &[],
        Lang::Generic => &["true", "false", "null"],
    }
}

/// Build a LayoutJob with lightweight syntax highlighting for the editor.
/// Colors come from the active theme; Markdown and unknown files stay plain.
pub fn highlight_job(
    text: &str,
    path: &str,
    wrap_width: f32,
    font_size: f32,
) -> egui::text::LayoutJob {
    let t = current();
    let font = egui::FontId::monospace(font_size);
    let mut job = egui::text::LayoutJob::default();
    job.wrap.max_width = wrap_width;
    let lang = lang_for(path);
    if lang == Lang::Markdown {
        job.append(
            text,
            0.0,
            egui::text::TextFormat {
                font_id: font,
                color: t.code_text,
                ..Default::default()
            },
        );
        return job;
    }
    let kws = keywords(lang);
    let code_color = t.code_text;
    let mut i = 0usize;
    let mut plain = 0usize;
    let push = |job: &mut egui::text::LayoutJob, from: usize, to: usize, color: Color32| {
        if to > from {
            job.append(
                &text[from..to],
                0.0,
                egui::text::TextFormat {
                    font_id: font.clone(),
                    color,
                    ..Default::default()
                },
            );
        }
    };
    while i < text.len() {
        let rest = &text[i..];
        let ch = rest.chars().next().unwrap_or('\0');
        let line_comment = if matches!(lang, Lang::Rust | Lang::Js | Lang::Ts | Lang::Generic) {
            rest.starts_with("//")
        } else if matches!(lang, Lang::Py | Lang::Toml | Lang::Yaml | Lang::Shell) {
            ch == '#'
        } else {
            false
        };
        if line_comment {
            push(&mut job, plain, i, code_color);
            let end = text[i..].find('\n').map(|p| i + p).unwrap_or(text.len());
            push(&mut job, i, end, t.weak);
            i = end;
            plain = i;
            continue;
        }
        if matches!(lang, Lang::Rust | Lang::Js | Lang::Ts | Lang::Generic)
            && rest.starts_with("/*")
        {
            push(&mut job, plain, i, code_color);
            let end = text[i + 2..]
                .find("*/")
                .map(|p| i + 2 + p + 2)
                .unwrap_or(text.len());
            push(&mut job, i, end, t.weak);
            i = end;
            plain = i;
            continue;
        }
        if ch == '"' || ch == '`' || (ch == '\'' && !matches!(lang, Lang::Rust)) {
            push(&mut job, plain, i, code_color);
            let mut j = i + ch.len_utf8();
            let mut escaped = false;
            while j < text.len() {
                let c = text[j..].chars().next().unwrap_or('\0');
                if escaped {
                    escaped = false;
                    j += c.len_utf8();
                    continue;
                }
                if c == '\\' {
                    escaped = true;
                    j += c.len_utf8();
                    continue;
                }
                j += c.len_utf8();
                if c == ch {
                    break;
                }
                if c == '\n' && ch != '`' {
                    break;
                }
            }
            push(&mut job, i, j, t.green);
            i = j;
            plain = i;
            continue;
        }
        if ch.is_ascii_digit() {
            let mut j = i;
            while j < text.len() {
                let c = text[j..].chars().next().unwrap_or('\0');
                if c.is_ascii_alphanumeric() || c == '.' || c == '_' {
                    j += c.len_utf8();
                } else {
                    break;
                }
            }
            push(&mut job, plain, i, code_color);
            push(&mut job, i, j, t.yellow);
            i = j;
            plain = i;
            continue;
        }
        if ch.is_ascii_alphabetic() || ch == '_' {
            let mut j = i;
            while j < text.len() {
                let c = text[j..].chars().next().unwrap_or('\0');
                if c.is_ascii_alphanumeric() || c == '_' {
                    j += c.len_utf8();
                } else {
                    break;
                }
            }
            let word = &text[i..j];
            let mut color = code_color;
            if kws.contains(&word) {
                color = t.purple;
            } else {
                let after = text[j..].trim_start();
                if after.starts_with('(') {
                    color = t.blue;
                } else if word
                    .chars()
                    .next()
                    .map(|c| c.is_ascii_uppercase())
                    .unwrap_or(false)
                {
                    color = t.yellow;
                }
            }
            if color != code_color {
                push(&mut job, plain, i, code_color);
                push(&mut job, i, j, color);
                plain = j;
            }
            i = j;
            continue;
        }
        i += ch.len_utf8();
    }
    push(&mut job, plain, text.len(), code_color);
    job
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// Tests that touch the global current theme must not run concurrently.
    static THEME_TEST_LOCK: Mutex<()> = Mutex::new(());

    #[test]
    fn themes_are_unique_and_complete() {
        let all = all();
        let mut ids = std::collections::HashSet::new();
        for t in &all {
            assert!(ids.insert(t.id), "duplicate theme id {}", t.id);
            assert!(!t.name.is_empty());
            assert_eq!(visuals(t).dark_mode, t.dark, "{} dark flag", t.id);
            assert_ne!(t.bg, t.text, "{} readable base colors", t.id);
        }
        assert!(all.iter().any(|t| t.dark));
        assert!(all.iter().any(|t| !t.dark));
        assert!(all.len() >= 8, "multiple themes");
        assert_eq!(find("does-not-exist").id, DEFAULT_THEME);
        assert_eq!(find("nord").name, "Nord");
    }

    #[test]
    fn highlight_colors_keywords_strings_comments_numbers() {
        let _guard = THEME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let t = find("midnight");
        set_current(&t);
        let job = highlight_job(
            "// hi\nfn main() { let s = \"str\"; let n = 42; }\n",
            "a.rs",
            600.0,
            13.0,
        );
        let colors: Vec<Color32> = job.sections.iter().map(|s| s.format.color).collect();
        assert!(colors.contains(&t.weak), "comment colored");
        assert!(colors.contains(&t.purple), "keyword colored");
        assert!(colors.contains(&t.green), "string colored");
        assert!(colors.contains(&t.yellow), "number colored");
        assert!(colors.contains(&t.blue), "function call colored");
        // markdown stays plain
        let md = highlight_job("# title\nbody\n", "README.md", 400.0, 13.0);
        assert!(md.sections.iter().all(|s| s.format.color == t.code_text));
    }

    #[test]
    fn activate_switches_current_theme() {
        let _guard = THEME_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let (td, vis) = activate("nord");
        assert_eq!(td.id, "nord");
        assert_eq!(current().id, "nord");
        assert_eq!(accent(), td.accent);
        assert_eq!(vis.selection.bg_fill, td.selection);
        assert_eq!(diff_color('+'), td.green);
        assert_eq!(diff_color('-'), td.red);
        set_current(&find(DEFAULT_THEME));
    }
}
