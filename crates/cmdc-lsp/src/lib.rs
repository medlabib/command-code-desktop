//! `cmdc-lsp` — a small, synchronous JSON-RPC/LSP client for Command Code Desktop.
//!
//! The client speaks JSON-RPC 2.0 over a child process' stdin/stdout using LSP
//! `Content-Length` framing. A dedicated reader thread demultiplexes responses
//! (routed to blocked callers by request id), caches `publishDiagnostics`
//! notifications and answers server-to-client requests so language servers never
//! stall waiting for the host. Callers therefore get simple blocking calls with
//! bounded timeouts: [`LspClient::diagnostics`] never blocks, while
//! [`LspClient::completion`] waits at most 10 seconds.
//!
//! ```no_run
//! use cmdc_lsp::{default_server, LspClient};
//! use std::path::Path;
//!
//! let root = Path::new(".");
//! if let Some((command, args)) = default_server(root, "src/main.rs") {
//!     let mut lsp = LspClient::start(&command, &args, root)?;
//!     lsp.did_open("src/main.rs", "rust", "fn main() {}")?;
//!     let _items = lsp.completion("src/main.rs", 0, 11)?;
//!     let _diagnostics = lsp.diagnostics("src/main.rs");
//!     lsp.shutdown();
//! }
//! # Ok::<(), String>(())
//! ```
//!
//! `LspClient` is `Send` (it can be moved to another thread) but every operation
//! that talks to the server takes `&mut self`; wrap it in a `Mutex` when shared
//! between GUI state and background work. A `Drop` kills the child process.

#![forbid(unsafe_code)]

mod client;
mod protocol;
mod server;
mod uri;

pub use client::LspClient;
pub use server::default_server;
pub use uri::file_uri;

/// One diagnostic published by a language server.
///
/// `line` and `character` are 0-based and use LSP units: lines are split on
/// `\n` and `character` counts UTF-16 code units. `severity` follows LSP
/// (`1` error, `2` warning, `3` information, `4` hint) and defaults to `1` when
/// the server omits it. `source` is empty when the server does not report one.
#[derive(Clone, Debug, Default)]
pub struct Diagnostic {
    /// 0-based line of the diagnostic start.
    pub line: u32,
    /// 0-based UTF-16 offset of the diagnostic start within the line.
    pub character: u32,
    /// LSP severity (1 = error, 2 = warning, 3 = information, 4 = hint).
    pub severity: u32,
    /// Human-readable diagnostic message.
    pub message: String,
    /// Tool that produced the diagnostic, e.g. `rust-analyzer`; may be empty.
    pub source: String,
}

/// One completion item offered by a language server.
///
/// `insert_text` is resolved in this order: `insertText`, then
/// `textEdit.newText`, then `label`. `kind` is the LSP completion kind
/// (`1` text, `2` method, `3` function, ...) and is `0` when the server omits it.
#[derive(Clone, Debug, Default)]
pub struct CompletionItem {
    /// Text shown to the user in the completion list.
    pub label: String,
    /// Secondary detail shown next to the label (often a type signature).
    pub detail: String,
    /// Text to insert into the editor, already resolved to a plain string.
    pub insert_text: String,
    /// LSP completion kind, `0` when absent.
    pub kind: u32,
}
