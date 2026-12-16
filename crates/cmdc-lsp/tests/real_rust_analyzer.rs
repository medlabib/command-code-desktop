//! Manual smoke test against a real `rust-analyzer`.
//!
//! Ignored by default because CI machines may not have rust-analyzer installed
//! and the first analysis run can take tens of seconds. Run it with:
//!
//! ```text
//! cargo test -p cmdc-lsp --test real_rust_analyzer -- --ignored --nocapture
//! ```
//!
//! It creates a tiny standalone Cargo project under `<workspace>/target/test-tmp/`
//! (with its own `[workspace]` table so Cargo does not treat it as a member of
//! the outer workspace), opens `src/main.rs`, waits up to 45 seconds for a
//! semantic diagnostic (syntax errors arrive first while `cargo check` runs)
//! and then asks for completions.
//!
//! Completion against standard-library types (`Vec<i32>` methods, `std::`)
//! requires the `rust-src` component (`rustup component add rust-src`). Without
//! it rust-analyzer still publishes diagnostics, but those completions come
//! back empty; the test reports the counts instead of failing on that.

use cmdc_lsp::{CompletionItem, LspClient};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

const DIAGNOSTIC_TIMEOUT: Duration = Duration::from_secs(45);
const COMPLETION_TIMEOUT: Duration = Duration::from_secs(30);

fn scratch_project() -> (PathBuf, PathBuf, String) {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let project = workspace
        .join("target")
        .join("test-tmp")
        .join(format!("cmdc-lsp-ra-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&project);
    std::fs::create_dir_all(project.join("src")).expect("create scratch project");
    std::fs::write(
        project.join("Cargo.toml"),
        "[package]\nname = \"cmdc_lsp_ra_probe\"\nversion = \"0.1.0\"\nedition = \"2021\"\n\n[workspace]\n",
    )
    .expect("write Cargo.toml");
    // Two deliberate errors (type mismatch and unresolved function) and two
    // incomplete expressions that give completion something to work with.
    let source = "fn main() {\n    let x: i32 = \"str\";\n    let _ = unknown_function();\n    let v: Vec<i32> = Vec::new();\n    let _w = v.;\n    let _z = std::;\n    let _use = (x, _w, _z);\n}\n";
    std::fs::write(project.join("src").join("main.rs"), source).expect("write main.rs");
    let project = project.canonicalize().unwrap_or(project);
    let main_rs = project.join("src").join("main.rs");
    (project, main_rs, source.to_string())
}

/// 0-based LSP position just after `needle` on the given 0-based line.
fn position_after(source: &str, line: usize, needle: &str) -> (u32, u32) {
    let line_text = source
        .lines()
        .nth(line)
        .unwrap_or_else(|| panic!("line {line} missing from source"));
    let byte_index = line_text
        .find(needle)
        .unwrap_or_else(|| panic!("needle {needle:?} missing from line {line}: {line_text:?}"));
    let character: usize = line_text[..byte_index + needle.len()]
        .chars()
        .map(char::len_utf16)
        .sum();
    (
        u32::try_from(line).expect("line fits u32"),
        u32::try_from(character).expect("column fits u32"),
    )
}

fn completion_until_items(
    client: &mut LspClient,
    file: &str,
    line: u32,
    character: u32,
    timeout: Duration,
) -> Vec<CompletionItem> {
    let start = Instant::now();
    loop {
        match client.completion(file, line, character) {
            Ok(items) if !items.is_empty() => {
                let labels: Vec<&str> = items
                    .iter()
                    .take(10)
                    .map(|item| item.label.as_str())
                    .collect();
                println!(
                    "completion at line {line}, character {character}: {} items after {:?}; first labels: {labels:?}",
                    items.len(),
                    start.elapsed()
                );
                return items;
            }
            Ok(_) => {}
            Err(error) => {
                println!("completion at line {line}, character {character} failed: {error}");
                return Vec::new();
            }
        }
        if start.elapsed() >= timeout {
            println!(
                "completion at line {line}, character {character}: no items within {timeout:?}"
            );
            return Vec::new();
        }
        std::thread::sleep(Duration::from_millis(500));
    }
}

#[test]
#[ignore = "requires a working rust-analyzer; slow (cargo check + analysis)"]
fn real_rust_analyzer_reports_diagnostics_and_completion() {
    let (project, main_rs, source) = scratch_project();
    let file = main_rs.to_string_lossy().into_owned();
    println!("scratch project: {}", project.display());

    let started = Instant::now();
    let mut client = LspClient::start("rust-analyzer", &[], &project).expect("start rust-analyzer");
    println!(
        "rust-analyzer initialized in {:?}; alive={}",
        started.elapsed(),
        client.is_alive()
    );
    client
        .did_open(&file, "rust", &source)
        .expect("did_open src/main.rs");

    // Wait for rust-analyzer to load the project and publish diagnostics.
    // Syntax errors arrive first, while `cargo check` is still running; keep
    // polling until a semantic diagnostic (the type mismatch or an unresolved
    // name) shows up, which proves the project was actually analysed.
    let start = Instant::now();
    let mut diagnostics = Vec::new();
    let mut saw_any = false;
    let mut semantic_after = None;
    while start.elapsed() < DIAGNOSTIC_TIMEOUT {
        diagnostics = client.diagnostics(&file);
        if !diagnostics.is_empty() && !saw_any {
            saw_any = true;
            println!(
                "first (syntax) diagnostics after {:?}: {}",
                start.elapsed(),
                diagnostics.len()
            );
        }
        if diagnostics.iter().any(|diagnostic| {
            !diagnostic
                .message
                .to_ascii_lowercase()
                .contains("syntax error")
        }) {
            semantic_after = Some(start.elapsed());
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    println!(
        "diagnostics: {} after {:?}",
        diagnostics.len(),
        semantic_after.unwrap_or_else(|| start.elapsed())
    );
    for diagnostic in &diagnostics {
        println!(
            "  {}:{} severity {} [{}] {}",
            diagnostic.line + 1,
            diagnostic.character + 1,
            diagnostic.severity,
            diagnostic.source,
            diagnostic.message.lines().next().unwrap_or("")
        );
    }
    assert!(
        !diagnostics.is_empty(),
        "rust-analyzer published no diagnostics for src/main.rs within {DIAGNOSTIC_TIMEOUT:?}"
    );
    assert!(
        semantic_after.is_some(),
        "only syntax diagnostics arrived within {DIAGNOSTIC_TIMEOUT:?}; the type mismatch was never reported"
    );

    // Completion in two incomplete expressions; count and print what comes back.
    let (v_line, v_character) = position_after(&source, 4, "v.");
    let (std_line, std_character) = position_after(&source, 5, "std::");
    let member_items =
        completion_until_items(&mut client, &file, v_line, v_character, COMPLETION_TIMEOUT);
    println!(
        "completion after `v.` returned {} items",
        member_items.len()
    );
    let std_items = completion_until_items(
        &mut client,
        &file,
        std_line,
        std_character,
        COMPLETION_TIMEOUT,
    );
    println!(
        "completion after `std::` returned {} items",
        std_items.len()
    );
    println!(
        "completion total: {} items (capped at 200 per request)",
        member_items.len() + std_items.len()
    );
    assert!(
        member_items.len() <= 200 && std_items.len() <= 200,
        "completion results must be capped at 200 items"
    );
    if member_items.is_empty() || std_items.is_empty() {
        println!(
            "note: an empty completion result usually means the rust-src component is missing (`rustup component add rust-src`)"
        );
    }

    assert!(
        client.is_alive(),
        "rust-analyzer should still be alive before shutdown"
    );
    client.shutdown();
    assert!(!client.is_alive(), "client should be dead after shutdown");
    println!("shutdown complete; total wall time {:?}", started.elapsed());
}
