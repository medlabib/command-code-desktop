//! End-to-end tests for [`cmdc_lsp::LspClient`] against the `mock_lsp` binary,
//! plus public-API unit tests for `file_uri` and `default_server`.
//!
//! Scratch files live under `<workspace>/target/test-tmp/` because spawned test
//! binaries may not be allowed to write to the user's temporary directory.

use cmdc_lsp::{default_server, file_uri, LspClient};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// New, empty scratch directory under `<workspace>/target/test-tmp/`.
fn scratch_dir(tag: &str) -> PathBuf {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("..");
    let directory = workspace
        .join("target")
        .join("test-tmp")
        .join(format!("cmdc-lsp-{tag}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&directory);
    std::fs::create_dir_all(&directory).expect("create scratch dir under target/test-tmp");
    // Exercise the verbatim-prefix stripping that canonicalisation produces on
    // Windows by using the canonical path everywhere.
    directory.canonicalize().unwrap_or(directory)
}

/// Poll `condition` until it is true or `timeout` elapses. Diagnostics arrive
/// asynchronously from the reader thread, so tests must wait for them.
fn wait_until(mut condition: impl FnMut() -> bool, timeout: Duration) -> bool {
    let start = Instant::now();
    loop {
        if condition() {
            return true;
        }
        if start.elapsed() >= timeout {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn assert_send<T: Send>() {}

#[test]
fn lsp_client_is_send() {
    assert_send::<LspClient>();
}

#[test]
fn mock_server_diagnostics_and_completion() {
    let root = scratch_dir("basic");
    let file = root.join("main.rs");
    std::fs::write(&file, "let x = 1;\nERROR here\n").expect("write scratch source");
    let file_arg = file.to_string_lossy().into_owned();

    let mut client =
        LspClient::start(env!("CARGO_BIN_EXE_mock_lsp"), &[], &root).expect("start mock LSP");
    assert!(
        client.is_alive(),
        "client should be alive right after start"
    );
    assert!(
        client.diagnostics(&file_arg).is_empty(),
        "no diagnostics before didOpen"
    );

    client
        .did_open(&file_arg, "rust", "let x = 1;\nERROR here")
        .expect("did_open");
    let mut diagnostics = Vec::new();
    let arrived = wait_until(
        || {
            diagnostics = client.diagnostics(&file_arg);
            !diagnostics.is_empty()
        },
        Duration::from_secs(3),
    );
    assert!(arrived, "timed out waiting for mock diagnostics");
    assert_eq!(
        diagnostics.len(),
        1,
        "expected exactly one diagnostic: {diagnostics:?}"
    );
    let diagnostic = &diagnostics[0];
    assert_eq!(
        diagnostic.line, 1,
        "ERROR is on the second line (0-based line 1)"
    );
    assert_eq!(
        diagnostic.character, 0,
        "ERROR starts at the beginning of the line"
    );
    assert_eq!(diagnostic.severity, 1);
    assert_eq!(diagnostic.message, "mock error");
    assert_eq!(diagnostic.source, "mock");
    // A workspace-relative spelling of the same file sees the same cache entry.
    assert_eq!(
        client.diagnostics("main.rs").len(),
        1,
        "relative path lookup should match"
    );

    // didChange with full text clears the diagnostic once the server re-publishes.
    client
        .did_change(&file_arg, "let x = 1;\nno error now\n")
        .expect("did_change");
    let cleared = wait_until(
        || client.diagnostics(&file_arg).is_empty(),
        Duration::from_secs(3),
    );
    assert!(
        cleared,
        "diagnostics should be cleared after did_change without ERROR"
    );
    assert!(client.diagnostics("main.rs").is_empty());

    // Completion at the end of line 0 ("let x = 1;"): identifier prefix is
    // empty, so the mock returns mock_item.
    let items = client.completion(&file_arg, 0, 10).expect("completion");
    let mock_item = items
        .iter()
        .find(|item| item.label == "mock_item")
        .unwrap_or_else(|| panic!("mock_item missing from completion: {items:?}"));
    assert_eq!(mock_item.detail, "mock detail");
    assert_eq!(mock_item.insert_text, "mock_item");
    assert_eq!(mock_item.kind, 3);
    assert_eq!(
        items.len(),
        1,
        "no identifier prefix at that position: {items:?}"
    );

    // The mock derives a second item from the identifier before the cursor.
    client
        .did_change(&file_arg, "let x = 1;\nfn fo")
        .expect("did_change for prefix");
    let items = client
        .completion(&file_arg, 1, 5)
        .expect("completion with identifier prefix");
    let derived = items
        .iter()
        .find(|item| item.label == "fo_mock")
        .unwrap_or_else(|| panic!("fo_mock missing from completion: {items:?}"));
    assert_eq!(derived.insert_text, "fo_mock");
    assert!(
        items.iter().any(|item| item.label == "mock_item"),
        "{items:?}"
    );

    assert!(
        client.is_alive(),
        "client should still be alive before shutdown"
    );
    client.shutdown();
    assert!(!client.is_alive(), "client should be dead after shutdown");
}

#[test]
fn diagnostics_match_across_path_forms_with_spaces_and_hashes() {
    let root = scratch_dir("paths");
    let directory = root.join("dir with space#1");
    std::fs::create_dir_all(&directory).expect("create nested scratch dir");
    let file = directory.join("a b.rs");
    std::fs::write(&file, "ERROR").expect("write scratch source");

    let relative = "dir with space#1/a b.rs";
    let absolute = file.to_string_lossy().into_owned();
    let uri = file_uri(&file);
    assert!(uri.starts_with("file:///"), "{uri}");
    assert!(!uri.contains(' '), "spaces must be percent-encoded: {uri}");
    assert!(!uri.contains('#'), "# must be percent-encoded: {uri}");
    assert!(uri.contains("%20") && uri.contains("%23"), "{uri}");

    let mut client =
        LspClient::start(env!("CARGO_BIN_EXE_mock_lsp"), &[], &root).expect("start mock LSP");
    // didOpen with the relative path, lookups with both spellings.
    client
        .did_open(relative, "rust", "ERROR")
        .expect("did_open");
    let arrived = wait_until(
        || !client.diagnostics(relative).is_empty(),
        Duration::from_secs(3),
    );
    assert!(arrived, "no diagnostics for {uri}");
    let diagnostics = client.diagnostics(relative);
    assert_eq!(diagnostics.len(), 1);
    assert_eq!(diagnostics[0].line, 0);
    assert_eq!(diagnostics[0].message, "mock error");
    assert_eq!(
        client.diagnostics(&absolute).len(),
        1,
        "absolute path should match relative didOpen"
    );
    assert!(client.diagnostics("other file.rs").is_empty());
    client.shutdown();
}

#[test]
fn server_requests_are_answered_during_initialize() {
    let root = scratch_dir("server-requests");
    let file = root.join("main.rs");
    std::fs::write(&file, "ERROR").expect("write scratch source");
    let file_arg = file.to_string_lossy().into_owned();
    // The mock holds its initialize response back until the client has answered
    // workspace/configuration, client/registerCapability,
    // workspace/workspaceFolders and an unknown method; it verifies the answers
    // and fails the handshake otherwise. Without answers this would time out.
    let args = ["--server-requests".to_string()];
    let mut client = LspClient::start(env!("CARGO_BIN_EXE_mock_lsp"), &args, &root)
        .expect("handshake with a mock that sends server-to-client requests");
    assert!(client.is_alive());
    // The connection must still work normally after the handshake exercise.
    client
        .did_open(&file_arg, "rust", "ERROR")
        .expect("did_open");
    assert!(
        wait_until(
            || !client.diagnostics(&file_arg).is_empty(),
            Duration::from_secs(3)
        ),
        "mock should publish diagnostics after the handshake"
    );
    client.shutdown();
    assert!(!client.is_alive());
}

#[test]
fn requests_after_shutdown_fail_fast() {
    let root = scratch_dir("dead");
    let mut client =
        LspClient::start(env!("CARGO_BIN_EXE_mock_lsp"), &[], &root).expect("start mock LSP");
    let started = Instant::now();
    client.shutdown();
    assert!(!client.is_alive());
    let error = client
        .completion("main.rs", 0, 0)
        .expect_err("completion must fail once the server is stopped");
    assert!(error.contains("not running"), "unexpected error: {error}");
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "shutdown/failure should be fast"
    );
    let error = client
        .did_open("main.rs", "rust", "fn main() {}")
        .expect_err("did_open must fail");
    assert!(error.contains("not running"), "unexpected error: {error}");
    // A second shutdown and Drop must be harmless.
    client.shutdown();
}

#[test]
fn file_uri_encodes_windows_and_unix_paths() {
    let windows = file_uri(Path::new(r"C:\Users\Test User\my project\a#b.rs"));
    assert!(
        windows.starts_with("file:///C:/"),
        "unexpected URI: {windows}"
    );
    assert!(
        windows.ends_with("/my%20project/a%23b.rs"),
        "unexpected URI: {windows}"
    );
    assert!(
        !windows.contains(' ') && !windows.contains('#'),
        "unencoded character in {windows}"
    );

    let unix = file_uri(Path::new("/home/user/my project/a#b.rs"));
    assert!(
        unix.starts_with("file:///home/user/"),
        "unexpected URI: {unix}"
    );
    assert!(
        unix.ends_with("/my%20project/a%23b.rs"),
        "unexpected URI: {unix}"
    );
    assert!(
        !unix.contains(' ') && !unix.contains('#'),
        "unencoded character in {unix}"
    );
}

#[test]
fn default_server_handles_rust_typescript_python_and_other_files() {
    let root = Path::new(".");
    match default_server(root, "src/main.rs") {
        Some((command, args)) => {
            assert!(
                args.is_empty(),
                "rust-analyzer takes no arguments here: {args:?}"
            );
            let file_name = Path::new(&command)
                .file_name()
                .and_then(|name| name.to_str())
                .unwrap_or("");
            assert!(
                file_name == "rust-analyzer" || file_name == "rust-analyzer.exe",
                "unexpected command: {command}"
            );
        }
        None => {
            // `None` is only acceptable when rust-analyzer really is absent.
            assert!(
                !rust_analyzer_installed(),
                "rust-analyzer is installed but default_server returned None"
            );
        }
    }
    for file in ["a.ts", "a.tsx", "a.js", "a.jsx"] {
        if let Some((command, args)) = default_server(root, file) {
            assert_eq!(command, "typescript-language-server");
            assert_eq!(args, vec!["--stdio".to_string()]);
        }
    }
    if let Some((command, args)) = default_server(root, "script.py") {
        assert_eq!(command, "pyright-langserver");
        assert_eq!(args, vec!["--stdio".to_string()]);
    }
    assert!(default_server(root, "README.md").is_none());
    assert!(default_server(root, "Makefile").is_none());
}

fn rust_analyzer_installed() -> bool {
    let names = ["rust-analyzer", "rust-analyzer.exe"];
    if let Some(path_var) = std::env::var_os("PATH") {
        for directory in std::env::split_paths(&path_var) {
            if names.iter().any(|name| directory.join(name).is_file()) {
                return true;
            }
        }
    }
    for variable in ["USERPROFILE", "HOME"] {
        if let Some(base) = std::env::var_os(variable) {
            let bin = Path::new(&base).join(".cargo").join("bin");
            if names.iter().any(|name| bin.join(name).is_file()) {
                return true;
            }
        }
    }
    false
}
