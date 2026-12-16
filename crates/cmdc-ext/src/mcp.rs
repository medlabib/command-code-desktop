//! Model Context Protocol (MCP) client: stdio transport, config discovery,
//! and a process-reusing tool registry.
//!
//! Servers are configured through `{"mcpServers": {...}}` files. Workspace
//! files (`.mcp.json`, then `.cmd-ui/mcp.json`) override the user file
//! (`~/.commandcode/mcp.json`) by server name.
//!
//! Every server process is kept alive and shared for the lifetime of the
//! process, keyed by workspace root. Editing a server's command, args or env
//! reconnects it on the next call; an unchanged failed server stays failed
//! until its config changes or [`shutdown_all`] clears the registry (which is
//! also how a test or the Settings UI can force a fresh retry). Discovery
//! results are not cached by the registry.

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const PROTOCOL_VERSION: &str = "2025-06-18";
const DEFAULT_SCHEMA_TYPE: &str = "object";
const MAX_TOOL_NAME_LEN: usize = 64;
/// Budget for the whole initialize handshake and initial `tools/list`.
const CONNECT_BUDGET: Duration = Duration::from_secs(15);
/// Budget for a single `tools/call` request.
const CALL_TIMEOUT: Duration = Duration::from_secs(30);

type PendingMap = Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>;
type SharedStdin = Arc<Mutex<ChildStdin>>;

/// A tool advertised by a connected MCP server.
#[derive(Clone, Debug)]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub input_schema: Value,
}

/// A live MCP server process reached over newline-delimited JSON-RPC 2.0 on
/// stdin/stdout.
///
/// A background reader thread routes responses to waiting requests by id and
/// answers server-initiated requests with a `null` result. Dropping the client
/// kills the child process.
pub struct McpClient {
    child: Child,
    stdin: SharedStdin,
    pending: PendingMap,
    next_id: AtomicU64,
    tools: Vec<McpTool>,
}

impl McpClient {
    /// Spawn a server with piped stdio, perform the initialize handshake and
    /// load its tool list. The whole handshake has a 15 second budget.
    pub fn connect(
        command: &str,
        args: &[String],
        env: &[(String, String)],
    ) -> Result<McpClient, String> {
        if command.trim().is_empty() {
            return Err("MCP server command is empty".to_string());
        }

        let mut child = spawn_server(command, args, env)
            .map_err(|error| format!("failed to start MCP server '{command}': {error}"))?;

        let (stdin, stdout) = match (child.stdin.take(), child.stdout.take()) {
            (Some(stdin), Some(stdout)) => (stdin, stdout),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!(
                    "failed to capture piped stdio for MCP server '{command}'"
                ));
            }
        };

        let pending: PendingMap = Arc::new(Mutex::new(HashMap::new()));
        let stdin: SharedStdin = Arc::new(Mutex::new(stdin));
        let reader_pending = Arc::clone(&pending);
        let reader_stdin = Arc::clone(&stdin);
        let spawned = thread::Builder::new()
            .name("cmdc-mcp-reader".to_string())
            .spawn(move || reader_loop(stdout, reader_stdin, reader_pending));
        if let Err(error) = spawned {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("failed to start MCP reader thread: {error}"));
        }

        let mut client = McpClient {
            child,
            stdin,
            pending,
            next_id: AtomicU64::new(1),
            tools: Vec::new(),
        };

        let deadline = Instant::now() + CONNECT_BUDGET;
        client.request_before(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": {
                    "name": "cmdc-ext",
                    "version": env!("CARGO_PKG_VERSION")
                }
            }),
            deadline,
        )?;

        // MCP requires the initialized notification after a successful
        // initialize response. It has no id and expects no reply.
        client.send(&json!({
            "jsonrpc": "2.0",
            "method": "notifications/initialized"
        }))?;

        let tools_result = client.request_before("tools/list", json!({}), deadline)?;
        client.tools = parse_tools(&tools_result);

        Ok(client)
    }

    /// Tools reported by the most recent `tools/list` during connect.
    pub fn list_tools(&self) -> Vec<McpTool> {
        self.tools.clone()
    }

    /// Call a tool, joining its text content blocks with newlines. A result
    /// marked `isError` is returned as `Err(text)`. Times out after 30s.
    pub fn call_tool(&mut self, name: &str, args: &Value) -> Result<String, String> {
        let arguments = if args.is_object() {
            args.clone()
        } else {
            json!({})
        };
        let result = self.request_before(
            "tools/call",
            json!({"name": name, "arguments": arguments}),
            Instant::now() + CALL_TIMEOUT,
        )?;

        let mut parts: Vec<String> = Vec::new();
        if let Some(content) = result.get("content").and_then(Value::as_array) {
            for block in content {
                if block.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        parts.push(text.to_string());
                    }
                }
            }
        }
        let text = parts.join("\n");
        let is_error = result
            .get("isError")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if is_error {
            if text.is_empty() {
                return Err(format!("MCP tool '{name}' returned an error"));
            }
            return Err(text);
        }
        Ok(text)
    }

    /// Send a request and wait for its response, bounded by `deadline`.
    fn request_before(
        &mut self,
        method: &str,
        params: Value,
        deadline: Instant,
    ) -> Result<Value, String> {
        let timeout = deadline.saturating_duration_since(Instant::now());
        if timeout.is_zero() {
            return Err(format!(
                "MCP request '{method}' timed out before it could be sent"
            ));
        }

        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let (sender, receiver) = mpsc::channel();
        lock(&self.pending).insert(id, sender);
        let request = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params
        });
        if let Err(error) = self.send(&request) {
            lock(&self.pending).remove(&id);
            return Err(error);
        }

        match receiver.recv_timeout(timeout) {
            Ok(response) => match response.get("error") {
                Some(error) => Err(format_rpc_error(error)),
                None => Ok(response.get("result").cloned().unwrap_or(Value::Null)),
            },
            Err(mpsc::RecvTimeoutError::Timeout) => {
                lock(&self.pending).remove(&id);
                Err(format!(
                    "MCP request '{method}' timed out after {}s",
                    timeout.as_secs()
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                lock(&self.pending).remove(&id);
                Err(format!(
                    "MCP server connection closed while waiting for '{method}'"
                ))
            }
        }
    }

    /// Write one JSON value followed by a newline and flush.
    fn send(&self, value: &Value) -> Result<(), String> {
        let mut stdin = lock(&self.stdin);
        writeln!(stdin, "{value}").map_err(|error| format!("MCP write failed: {error}"))?;
        stdin
            .flush()
            .map_err(|error| format!("MCP flush failed: {error}"))
    }
}

impl Drop for McpClient {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        // Release anyone blocked on a response from this client.
        lock(&self.pending).clear();
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Apply the stdio, environment and windowing settings shared by both spawn
/// paths.
fn configure_process(command: &mut Command, env: &[(String, String)]) {
    command
        .envs(
            env.iter()
                .map(|(key, value)| (key.as_str(), value.as_str())),
        )
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
}

/// Spawn a server. On Windows, `CreateProcess` cannot start `.cmd`/`.bat`
/// shims, so commands such as `npx` (which resolves to `npx.cmd`) are retried
/// through `cmd.exe` with an explicitly quoted command line. Direct `.exe`
/// spawning is unchanged.
fn spawn_server(
    command: &str,
    args: &[String],
    env: &[(String, String)],
) -> std::io::Result<Child> {
    let mut direct = Command::new(command);
    direct.args(args);
    configure_process(&mut direct, env);
    match direct.spawn() {
        Ok(child) => Ok(child),
        Err(first_error) => {
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                if let Some(shim) = windows_batch_shim(command) {
                    let mut batch = Command::new("cmd.exe");
                    batch.args(["/D", "/S", "/C"]);
                    batch.raw_arg(windows_cmd_script(&shim, args));
                    configure_process(&mut batch, env);
                    if let Ok(child) = batch.spawn() {
                        return Ok(child);
                    }
                }
            }
            Err(first_error)
        }
    }
}

/// Resolve a command that is, or names, a `.cmd`/`.bat` shim.
#[cfg(windows)]
fn windows_batch_shim(command: &str) -> Option<std::path::PathBuf> {
    let path = Path::new(command);
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or("");
    if extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat") {
        return resolve_command_file(command);
    }
    if !extension.is_empty() {
        return None;
    }
    for suffix in ["cmd", "bat"] {
        if let Some(found) = resolve_command_file(&format!("{command}.{suffix}")) {
            return Some(found);
        }
    }
    None
}

/// Return an existing file for a path, or the first `PATH` match for a bare
/// command name.
#[cfg(windows)]
fn resolve_command_file(command: &str) -> Option<std::path::PathBuf> {
    let path = Path::new(command);
    if path.is_file() {
        return Some(path.to_path_buf());
    }
    if command.contains('\\') || command.contains('/') || command.contains(':') {
        return None;
    }
    let path_var = std::env::var_os("PATH")?;
    std::env::split_paths(&path_var)
        .map(|directory| directory.join(command))
        .find(|candidate| candidate.is_file())
}

/// Build the single argument passed to `cmd.exe /D /S /C`. `/S` strips the
/// outer pair of quotes and leaves the inner, per-argument quoted command for
/// cmd to execute.
#[cfg(windows)]
fn windows_cmd_script(shim: &Path, args: &[String]) -> String {
    let mut script = quote_windows_arg(&shim.to_string_lossy());
    for arg in args {
        script.push(' ');
        script.push_str(&quote_windows_arg(arg));
    }
    format!("\"{script}\"")
}

/// Quote one argument using the Windows C runtime/CommandLineToArgvW rules.
#[cfg(windows)]
fn quote_windows_arg(arg: &str) -> String {
    let needs_quotes = arg.is_empty()
        || arg
            .chars()
            .any(|character| matches!(character, ' ' | '\t' | '\n' | '\u{0b}' | '"'));
    if !needs_quotes {
        return arg.to_string();
    }
    let mut quoted = String::with_capacity(arg.len() + 2);
    quoted.push('"');
    let mut backslashes = 0usize;
    for character in arg.chars() {
        match character {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    quoted.push('\\');
                }
                quoted.push('"');
                backslashes = 0;
            }
            _ => {
                for _ in 0..backslashes {
                    quoted.push('\\');
                }
                backslashes = 0;
                quoted.push(character);
            }
        }
    }
    for _ in 0..backslashes * 2 {
        quoted.push('\\');
    }
    quoted.push('"');
    quoted
}

fn parse_tools(result: &Value) -> Vec<McpTool> {
    let mut tools = Vec::new();
    let Some(items) = result.get("tools").and_then(Value::as_array) else {
        return tools;
    };
    for item in items {
        let Some(name) = item.get("name").and_then(Value::as_str) else {
            continue;
        };
        if name.is_empty() {
            continue;
        }
        let description = item
            .get("description")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let input_schema = item
            .get("inputSchema")
            .filter(|schema| schema.is_object())
            .cloned()
            .unwrap_or_else(default_schema);
        tools.push(McpTool {
            name: name.to_string(),
            description,
            input_schema,
        });
    }
    tools
}

fn default_schema() -> Value {
    json!({"type": DEFAULT_SCHEMA_TYPE, "properties": {}})
}

fn format_rpc_error(error: &Value) -> String {
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("unknown error");
    match error.get("code").and_then(Value::as_i64) {
        Some(code) => format!("MCP error {code}: {message}"),
        None => format!("MCP error: {message}"),
    }
}

/// Reader loop: route responses by id, reply to server-initiated requests and
/// ignore notifications. On EOF, wake every waiting request.
fn reader_loop(stdout: ChildStdout, stdin: SharedStdin, pending: PendingMap) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let id = message.get("id").cloned();
        if message.get("method").is_some() {
            // Server-to-client request: answer with a null result. Server
            // notifications (no id) are ignored.
            if let Some(id) = id {
                let reply = json!({"jsonrpc": "2.0", "id": id, "result": null});
                let mut out = lock(&stdin);
                if writeln!(out, "{reply}").is_ok() {
                    let _ = out.flush();
                }
            }
            continue;
        }
        if let Some(id) = id.and_then(|value| value.as_u64()) {
            let waiting = lock(&pending).remove(&id);
            if let Some(sender) = waiting {
                let _ = sender.send(message);
            }
        }
    }
    lock(&pending).clear();
}

/// One configured MCP server.
#[derive(Clone, Debug)]
pub struct McpServerConfig {
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub disabled: bool,
    /// `"workspace"` or `"user"`.
    pub origin: String,
}

/// Discover configured MCP servers.
///
/// Workspace files are read first (`.mcp.json`, then `.cmd-ui/mcp.json`,
/// which overrides it), followed by `~/.commandcode/mcp.json`; entries from
/// lower-priority files are only added when no workspace entry uses the name.
pub fn discover_servers(root: &str) -> Vec<McpServerConfig> {
    let root = Path::new(root);
    let mut servers: Vec<McpServerConfig> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();

    for file in [
        root.join(".mcp.json"),
        root.join(".cmd-ui").join("mcp.json"),
    ] {
        merge_config_file(&file, "workspace", true, &mut servers, &mut index);
    }
    if let Some(home) = crate::util::home_dir() {
        merge_config_file(
            &home.join(".commandcode").join("mcp.json"),
            "user",
            false,
            &mut servers,
            &mut index,
        );
    }
    servers
}

fn merge_config_file(
    file: &Path,
    origin: &str,
    replace_existing: bool,
    servers: &mut Vec<McpServerConfig>,
    index: &mut HashMap<String, usize>,
) {
    let Some(text) = std::fs::read_to_string(file).ok() else {
        return;
    };
    let Ok(document) =
        serde_json::from_str::<Value>(text.strip_prefix('\u{feff}').unwrap_or(&text))
    else {
        return;
    };
    let Some(entries) = document.get("mcpServers").and_then(Value::as_object) else {
        return;
    };

    for (name, value) in entries {
        let Some(command) = value.get("command").and_then(Value::as_str) else {
            continue;
        };
        if command.trim().is_empty() {
            continue;
        }
        let args = value
            .get("args")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(Value::as_str)
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let env = parse_env(value.get("env"));
        let disabled = value
            .get("disabled")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let config = McpServerConfig {
            name: name.clone(),
            command: command.to_string(),
            args,
            env,
            disabled,
            origin: origin.to_string(),
        };
        match index.get(name) {
            Some(&position) => {
                if replace_existing {
                    servers[position] = config;
                }
            }
            None => {
                index.insert(name.clone(), servers.len());
                servers.push(config);
            }
        }
    }
}

fn parse_env(value: Option<&Value>) -> Vec<(String, String)> {
    match value {
        Some(Value::Object(map)) => map
            .iter()
            .filter_map(|(key, value)| value.as_str().map(|text| (key.clone(), text.to_string())))
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .filter_map(|item| item.split_once('='))
            .map(|(key, value)| (key.to_string(), value.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

// ---------------------------------------------------------------------------
// Process registry
// ---------------------------------------------------------------------------

#[derive(Clone, PartialEq, Eq)]
struct ServerSignature {
    command: String,
    args: Vec<String>,
    env: Vec<(String, String)>,
}

impl ServerSignature {
    fn from_config(config: &McpServerConfig) -> ServerSignature {
        ServerSignature {
            command: config.command.clone(),
            args: config.args.clone(),
            env: config.env.clone(),
        }
    }
}

#[derive(Default)]
struct ServerEntry {
    /// Identity of the config that was last attempted. A missing signature
    /// means "not attempted"; an unchanged signature means the attempt result
    /// (success or failure) is cached and not retried on every call.
    signature: Option<ServerSignature>,
    client: Option<McpClient>,
    error: Option<String>,
}

#[derive(Default)]
struct RootState {
    servers: HashMap<String, ServerEntry>,
}

#[derive(Default)]
struct Registry {
    roots: HashMap<String, RootState>,
}

static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();

fn registry() -> &'static Mutex<Registry> {
    REGISTRY.get_or_init(|| Mutex::new(Registry::default()))
}

fn with_registry<T>(f: impl FnOnce(&mut Registry) -> T) -> T {
    let mut guard = lock(registry());
    f(&mut guard)
}

/// Stable key for a workspace root. Canonicalization makes `./x`, `x` and an
/// absolute `x` share one set of server processes when the path exists.
fn root_key(root: &str) -> String {
    std::fs::canonicalize(root)
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|_| root.to_string())
}

fn ensure_connected<'a>(
    root_state: &'a mut RootState,
    config: &McpServerConfig,
) -> &'a mut ServerEntry {
    let signature = ServerSignature::from_config(config);
    let entry = root_state.servers.entry(config.name.clone()).or_default();
    if entry.signature.as_ref() != Some(&signature) {
        // First attempt for this config, or the server's command/args/env
        // changed: drop any old process and try the new config exactly once.
        // Failures stay cached while the config is unchanged.
        entry.client = None;
        entry.error = None;
        entry.signature = Some(signature);
        match McpClient::connect(&config.command, &config.args, &config.env) {
            Ok(client) => {
                entry.client = Some(client);
                entry.error = None;
            }
            Err(error) => {
                entry.client = None;
                entry.error = Some(error);
            }
        }
    }
    entry
}

/// OpenAI function-tool definitions for every tool of every enabled server.
///
/// Servers are connected lazily, once per (root, server, config). A server
/// whose command, args and env are unchanged is never respawned; a failed
/// attempt stays cached until the config changes or [`shutdown_all`] is
/// called. Failed servers are skipped. Names are `mcp__<server>__<tool>`,
/// sanitized to `[A-Za-z0-9_-]`, truncated to 64 characters and made unique
/// within the returned list.
pub fn tool_definitions(root: &str) -> Vec<Value> {
    let configs = discover_servers(root);
    let key = root_key(root);
    with_registry(|registry| {
        let root_state = registry.roots.entry(key).or_default();
        let mut used: HashSet<String> = HashSet::new();
        let mut definitions: Vec<Value> = Vec::new();
        for config in &configs {
            if config.disabled {
                continue;
            }
            let entry = ensure_connected(root_state, config);
            let Some(client) = entry.client.as_ref() else {
                continue;
            };
            for tool in client.list_tools() {
                let full_name = unique_tool_name(&config.name, &tool.name, &mut used);
                let parameters = if tool.input_schema.is_object() {
                    tool.input_schema.clone()
                } else {
                    default_schema()
                };
                definitions.push(json!({
                    "type": "function",
                    "function": {
                        "name": full_name,
                        "description": tool.description,
                        "parameters": parameters,
                    }
                }));
            }
        }
        definitions
    })
}

/// Call a tool by its generated name, routing to the owning server process.
/// Unknown names (or tools of failed/disabled servers) return an error.
pub fn call(root: &str, full_name: &str, args: &Value) -> Result<String, String> {
    let configs = discover_servers(root);
    let key = root_key(root);
    with_registry(|registry| {
        let root_state = registry.roots.entry(key).or_default();
        let mut used: HashSet<String> = HashSet::new();
        for config in &configs {
            if config.disabled {
                continue;
            }
            let entry = ensure_connected(root_state, config);
            let Some(client) = entry.client.as_mut() else {
                continue;
            };
            let tools = client.list_tools();
            for tool in &tools {
                let generated = unique_tool_name(&config.name, &tool.name, &mut used);
                if generated == full_name {
                    return client.call_tool(&tool.name, args);
                }
            }
        }
        Err(format!("unknown MCP tool '{full_name}'"))
    })
}

/// Settings-UI view of the discovered servers: name, command, disabled flag,
/// cached tool names, and the connection error when one is known.
///
/// Like [`tool_definitions`], this lazily connects enabled servers so that
/// tools and errors are populated.
pub fn status(root: &str) -> Vec<Value> {
    let configs = discover_servers(root);
    let key = root_key(root);
    with_registry(|registry| {
        let root_state = registry.roots.entry(key).or_default();
        let mut rows = Vec::new();
        for config in &configs {
            let mut row = json!({
                "server": config.name,
                "command": config.command,
                "disabled": config.disabled,
                "tools": [],
            });
            if !config.disabled {
                let entry = ensure_connected(root_state, config);
                let names: Vec<String> = entry
                    .client
                    .as_ref()
                    .map(|client| {
                        client
                            .list_tools()
                            .into_iter()
                            .map(|tool| tool.name)
                            .collect()
                    })
                    .unwrap_or_default();
                row["tools"] = json!(names);
                if let Some(error) = &entry.error {
                    row["error"] = json!(error);
                }
            }
            rows.push(row);
        }
        rows
    })
}

/// Kill every cached server process and forget all registry state, including
/// cached connection failures. The next call reconnects from scratch; this is
/// the retry/reset hook for tests and the Settings UI.
pub fn shutdown_all() {
    let clients: Vec<McpClient> = with_registry(|registry| {
        let mut clients = Vec::new();
        for (_, root_state) in registry.roots.drain() {
            for (_, entry) in root_state.servers {
                if let Some(client) = entry.client {
                    clients.push(client);
                }
            }
        }
        clients
    });
    // Dropping outside the registry lock kills children without stalling
    // unrelated registry users for the duration of process teardown.
    drop(clients);
}

// ---------------------------------------------------------------------------
// Tool naming
// ---------------------------------------------------------------------------

fn sanitize_component(component: &str) -> String {
    let mut sanitized: String = component
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '_' || character == '-' {
                character
            } else {
                '_'
            }
        })
        .collect();
    if sanitized.is_empty() {
        sanitized.push('_');
    }
    sanitized
}

fn unique_tool_name(server: &str, tool: &str, used: &mut HashSet<String>) -> String {
    let base = format!(
        "mcp__{}__{}",
        sanitize_component(server),
        sanitize_component(tool)
    );
    let truncated: String = base.chars().take(MAX_TOOL_NAME_LEN).collect();
    if used.insert(truncated.clone()) {
        return truncated;
    }
    let mut suffix = 2u32;
    loop {
        let tail = format!("_{suffix}");
        let keep = MAX_TOOL_NAME_LEN.saturating_sub(tail.len());
        let mut candidate: String = base.chars().take(keep).collect();
        candidate.push_str(&tail);
        if used.insert(candidate.clone()) {
            return candidate;
        }
        suffix += 1;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_and_truncates_tool_names() {
        assert_eq!(sanitize_component("my server/tool"), "my_server_tool");
        assert_eq!(sanitize_component(""), "_");

        let mut used = HashSet::new();
        let long_server = "s".repeat(80);
        let long_tool = "t".repeat(80);
        let name = unique_tool_name(&long_server, &long_tool, &mut used);
        assert!(name.len() <= MAX_TOOL_NAME_LEN);
        assert!(name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
        assert!(name.starts_with("mcp__"));
    }

    #[test]
    fn makes_colliding_names_unique() {
        let mut used = HashSet::new();
        let first = unique_tool_name("server one", "echo/me", &mut used);
        let second = unique_tool_name("server_one", "echo_me", &mut used);
        assert_eq!(first, "mcp__server_one__echo_me");
        assert_ne!(first, second);
        assert_eq!(second, "mcp__server_one__echo_me_2");
        assert!(used.contains(&first));
        assert!(used.contains(&second));
    }

    #[test]
    fn parses_env_map_and_list() {
        assert_eq!(
            parse_env(Some(&json!({"A": "1", "B": 2}))),
            vec![("A".to_string(), "1".to_string())]
        );
        assert_eq!(
            parse_env(Some(&json!(["C=3", "D=4", "bad"]))),
            vec![
                ("C".to_string(), "3".to_string()),
                ("D".to_string(), "4".to_string())
            ]
        );
        assert!(parse_env(None).is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn quotes_batch_arguments() {
        assert_eq!(quote_windows_arg("plain"), "plain");
        assert_eq!(quote_windows_arg(""), "\"\"");
        assert_eq!(quote_windows_arg("with space"), "\"with space\"");
        assert_eq!(quote_windows_arg("a\"b"), "\"a\\\"b\"");
        assert_eq!(quote_windows_arg("trail \\"), "\"trail \\\\\"");
    }
}
