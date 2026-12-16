//! Small Chrome DevTools Protocol client running over one WebSocket.
//!
//! Requests are JSON text frames `{"id": n, "method": ..., "params": ...}`.
//! Every read is non-blocking and bounded by a deadline so that a hung browser
//! turns into an `Err` instead of blocking forever.

use serde_json::{json, Value};
use std::io;
use std::net::{SocketAddr, TcpStream, ToSocketAddrs};
use std::time::{Duration, Instant};
use tungstenite::client::IntoClientRequest;
use tungstenite::{Error as WsError, Message, WebSocket};

pub(crate) struct WsClient {
    socket: WebSocket<TcpStream>,
    next_id: u64,
    timeout: Duration,
    console: Vec<String>,
    lifecycle_enabled: bool,
    /// `Page.lifecycleEvent` payloads whose `name` is `"load"`. Unlike
    /// `Page.loadEventFired` they carry a `frameId` and `loaderId`, which lets
    /// a load be matched to the exact navigation that requested it.
    lifecycle_loads: Vec<Value>,
    /// `Page.loadEventFired` payloads (used when lifecycle events are not
    /// available).
    page_loads: Vec<Value>,
    /// `Page.navigatedWithinDocument` payloads. A same-document navigation
    /// (fragment or history API) emits no load event and reports no loader id,
    /// so this event is what completes it.
    within_document: Vec<Value>,
}

impl WsClient {
    /// Opens a WebSocket to a `ws://` DevTools target URL.
    pub(crate) fn connect(ws_url: &str, timeout: Duration) -> Result<Self, String> {
        let request = ws_url
            .into_client_request()
            .map_err(|e| format!("invalid DevTools WebSocket URL {ws_url}: {e}"))?;
        let uri = request.uri();
        if uri.scheme_str() != Some("ws") {
            return Err(format!(
                "unsupported DevTools WebSocket URL (only ws:// is supported): {ws_url}"
            ));
        }
        let host = uri
            .host()
            .ok_or_else(|| format!("DevTools WebSocket URL has no host: {ws_url}"))?;
        let port = uri.port_u16().unwrap_or(80);
        let addresses: Vec<SocketAddr> = (host, port)
            .to_socket_addrs()
            .map_err(|e| {
                format!("failed to resolve {host}:{port} for the DevTools WebSocket: {e}")
            })?
            .collect();

        let mut stream = None;
        let mut last_error = None;
        for address in addresses {
            match TcpStream::connect_timeout(&address, timeout) {
                Ok(connected) => {
                    stream = Some(connected);
                    break;
                }
                Err(e) => last_error = Some(e),
            }
        }
        let Some(stream) = stream else {
            return Err(match last_error {
                Some(e) => {
                    format!("failed to connect to the DevTools WebSocket at {host}:{port}: {e}")
                }
                None => format!("failed to resolve {host}:{port} for the DevTools WebSocket"),
            });
        };
        stream.set_nodelay(true).ok();
        stream.set_read_timeout(Some(timeout)).ok();
        stream.set_write_timeout(Some(timeout)).ok();

        let (socket, _response) = tungstenite::client(ws_url, stream)
            .map_err(|e| format!("DevTools WebSocket handshake failed: {e}"))?;
        Ok(Self {
            socket,
            next_id: 1,
            timeout,
            console: Vec::new(),
            lifecycle_enabled: false,
            lifecycle_loads: Vec::new(),
            page_loads: Vec::new(),
            within_document: Vec::new(),
        })
    }

    /// Asks the browser to emit `Page.lifecycleEvent` notifications. When this
    /// succeeds, `wait_for_load` matches the `"load"` lifecycle event of the
    /// exact navigation (by loader id); otherwise it falls back to
    /// `Page.loadEventFired`.
    pub(crate) fn enable_lifecycle_events(&mut self) {
        if self
            .call("Page.setLifecycleEventsEnabled", json!({ "enabled": true }))
            .is_ok()
        {
            self.lifecycle_enabled = true;
        }
    }

    pub(crate) fn timeout(&self) -> Duration {
        self.timeout
    }

    /// Sends one command and waits for the response with the matching id.
    /// Events that arrive in the meantime are handled and (for page loads)
    /// queued.
    pub(crate) fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let mut request = json!({ "id": id, "method": method });
        if !params.is_null() {
            request["params"] = params;
        }
        self.send_value(&request)?;

        let deadline = Instant::now() + self.timeout;
        loop {
            let Some(message) = self.read_message_until(deadline)? else {
                return Err(format!(
                    "timed out after {:?} waiting for the CDP response to {method}",
                    self.timeout
                ));
            };
            let Some(response_id) = message.get("id").and_then(Value::as_u64) else {
                self.dispatch_event(&message);
                continue;
            };
            if response_id != id {
                // A response to an older request; there should be no
                // outstanding requests, so ignore it.
                continue;
            }
            if let Some(error) = message.get("error") {
                let text = error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown error");
                let code = error.get("code").and_then(Value::as_i64).unwrap_or(0);
                return Err(format!("CDP {method} failed: {text} (code {code})"));
            }
            return Ok(message.get("result").cloned().unwrap_or(Value::Null));
        }
    }

    /// Drops queued load events. Called right before navigating so that a load
    /// event from the previous document cannot satisfy the new navigation.
    pub(crate) fn clear_load_events(&mut self) {
        self.lifecycle_loads.clear();
        self.page_loads.clear();
        self.within_document.clear();
    }

    /// Waits until the load event for the navigation identified by `frame_id`
    /// / `loader_id` arrives, or until `deadline`.
    ///
    /// When lifecycle events are enabled and the navigation reported a loader
    /// id, only the `load` lifecycle event with that loader id (and frame id)
    /// counts. A navigation without a loader id is a same-document navigation:
    /// it completes with `Page.navigatedWithinDocument`, or (on older
    /// browsers) with any queued page load event.
    pub(crate) fn wait_for_load(
        &mut self,
        frame_id: Option<&str>,
        loader_id: Option<&str>,
        deadline: Instant,
    ) -> Result<(), String> {
        loop {
            if self.take_matching_load(frame_id, loader_id) {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err("timed out waiting for the page load event".to_string());
            }
            let Some(message) = self.read_message_until(deadline)? else {
                return Err("timed out waiting for the page load event".to_string());
            };
            if message.get("id").is_none() {
                self.dispatch_event(&message);
            }
        }
    }

    /// Returns console errors/warnings/exceptions collected since the previous
    /// call and clears the buffer.
    pub(crate) fn take_console(&mut self) -> Vec<String> {
        std::mem::take(&mut self.console)
    }

    fn send_value(&mut self, value: &Value) -> Result<(), String> {
        let text = serde_json::to_string(value)
            .map_err(|e| format!("failed to encode a CDP request: {e}"))?;
        // The socket is left in non-blocking mode while reading; writes need
        // blocking mode (bounded by the write timeout).
        self.socket
            .get_mut()
            .set_nonblocking(false)
            .map_err(|e| format!("failed to configure the DevTools WebSocket socket: {e}"))?;
        self.socket
            .get_mut()
            .set_write_timeout(Some(self.timeout))
            .ok();
        self.socket
            .send(Message::text(text))
            .map_err(|e| format!("failed to send a CDP request over the DevTools WebSocket: {e}"))
    }

    /// Reads one JSON message before `deadline`, or returns `Ok(None)` on
    /// timeout. Uses non-blocking reads so a timeout never corrupts the frame
    /// reassembly state (tungstenite explicitly supports `WouldBlock`).
    fn read_message_until(&mut self, deadline: Instant) -> Result<Option<Value>, String> {
        self.socket
            .get_mut()
            .set_nonblocking(true)
            .map_err(|e| format!("failed to configure the DevTools WebSocket socket: {e}"))?;
        let result = self.read_loop(deadline);
        let restored = self
            .socket
            .get_mut()
            .set_nonblocking(false)
            .map_err(|e| format!("failed to configure the DevTools WebSocket socket: {e}"));
        let value = result?;
        restored?;
        Ok(value)
    }

    fn read_loop(&mut self, deadline: Instant) -> Result<Option<Value>, String> {
        loop {
            match self.socket.read() {
                Ok(Message::Text(text)) => {
                    let value = serde_json::from_str::<Value>(text.as_str()).map_err(|e| {
                        format!("the browser sent invalid JSON over the DevTools WebSocket: {e}")
                    })?;
                    return Ok(Some(value));
                }
                Ok(Message::Close(_)) => {
                    return Err("the browser closed the DevTools WebSocket connection".to_string());
                }
                // CDP is text-only; binary frames and control frames are
                // ignored (tungstenite handles ping/pong replies itself).
                Ok(_) => {}
                Err(WsError::Io(err))
                    if matches!(
                        err.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    let now = Instant::now();
                    if now >= deadline {
                        return Ok(None);
                    }
                    std::thread::sleep(
                        Duration::from_millis(2).min(deadline.saturating_duration_since(now)),
                    );
                }
                Err(WsError::ConnectionClosed | WsError::AlreadyClosed) => {
                    return Err("the browser closed the DevTools WebSocket connection".to_string());
                }
                Err(err) => {
                    return Err(format!("failed to read from the DevTools WebSocket: {err}"));
                }
            }
        }
    }

    fn dispatch_event(&mut self, message: &Value) {
        let Some(method) = message.get("method").and_then(Value::as_str) else {
            return;
        };
        let params = message.get("params").cloned().unwrap_or(Value::Null);
        self.handle_event(method, &params);
    }

    fn handle_event(&mut self, method: &str, params: &Value) {
        match method {
            "Runtime.consoleAPICalled" => {
                let kind = params
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if kind == "error" || kind == "warning" {
                    let text = params
                        .get("args")
                        .and_then(Value::as_array)
                        .map(|args| {
                            args.iter()
                                .map(format_remote_object)
                                .collect::<Vec<_>>()
                                .join(" ")
                        })
                        .unwrap_or_default();
                    self.console.push(format!("console.{kind}: {text}"));
                }
            }
            "Runtime.exceptionThrown" => {
                let details = params.get("exceptionDetails");
                let description = details
                    .and_then(|d| d.pointer("/exception/description"))
                    .and_then(Value::as_str)
                    .or_else(|| details.and_then(|d| d.get("text")).and_then(Value::as_str))
                    .unwrap_or("unknown exception");
                self.console.push(format!("exception: {description}"));
            }
            "Log.entryAdded" => {
                let entry = params.get("entry");
                let level = entry
                    .and_then(|e| e.get("level"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if level == "error" || level == "warning" {
                    let text = entry
                        .and_then(|e| e.get("text"))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    let url = entry
                        .and_then(|e| e.get("url"))
                        .and_then(Value::as_str)
                        .unwrap_or_default();
                    if url.is_empty() {
                        self.console.push(format!("log.{level}: {text}"));
                    } else {
                        self.console.push(format!("log.{level}: {text} ({url})"));
                    }
                }
            }
            "Page.lifecycleEvent" => {
                if params.get("name").and_then(Value::as_str) == Some("load") {
                    self.lifecycle_loads.push(params.clone());
                }
            }
            "Page.loadEventFired" => self.page_loads.push(params.clone()),
            "Page.navigatedWithinDocument" => self.within_document.push(params.clone()),
            _ => {}
        }
    }

    /// Removes and reports whether a load event matching the navigation is
    /// queued.
    fn take_matching_load(&mut self, frame_id: Option<&str>, loader_id: Option<&str>) -> bool {
        let frame_matches = |params: &Value| match frame_id {
            Some(expected) => params.get("frameId").and_then(Value::as_str) == Some(expected),
            None => true,
        };

        // `Page.navigate` reports no loader id for a same-document navigation,
        // and such a navigation never fires a load event. Completion is the
        // `Page.navigatedWithinDocument` notification instead.
        if loader_id.is_none() {
            let position = self.within_document.iter().position(frame_matches);
            if let Some(index) = position {
                self.within_document.remove(index);
                return true;
            }
        }

        if self.lifecycle_enabled {
            if let Some(loader) = loader_id {
                let position = self.lifecycle_loads.iter().position(|params| {
                    frame_matches(params)
                        && params.get("loaderId").and_then(Value::as_str) == Some(loader)
                });
                return match position {
                    Some(index) => {
                        self.lifecycle_loads.remove(index);
                        true
                    }
                    None => false,
                };
            }
            if let Some(index) = self.lifecycle_loads.iter().position(frame_matches) {
                self.lifecycle_loads.remove(index);
                return true;
            }
        }

        // Fallback: `Page.loadEventFired` has no frame or loader identity, so
        // any queued one is accepted. Stale ones are cleared before navigate.
        if self.page_loads.is_empty() {
            false
        } else {
            self.page_loads.remove(0);
            true
        }
    }
}

/// Renders a CDP `RemoteObject` the same way `eval` renders a top-level result.
pub(crate) fn format_remote_object(object: &Value) -> String {
    if let Some(value) = object.get("value") {
        return match value {
            Value::String(text) => text.clone(),
            Value::Null => "null".to_string(),
            other => other.to_string(),
        };
    }
    if let Some(unserializable) = object.get("unserializableValue").and_then(Value::as_str) {
        return unserializable.to_string();
    }
    if let Some(description) = object.get("description").and_then(Value::as_str) {
        return description.to_string();
    }
    object
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("undefined")
        .to_string()
}
