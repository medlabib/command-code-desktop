//! Provider adapters: Command Code Provider API (OpenAI-compatible SSE
//! chat/completions) plus native BYOK adapters for Anthropic and Google.
//! A scripted StubProvider exists for tests and the headless selftest.

use serde_json::{json, Map, Value};
use std::io::Read;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

pub const DEFAULT_MODEL: &str = "deepseek/deepseek-v4-flash";
const CC_DEFAULT_BASE: &str = "https://api.commandcode.ai/provider/v1";

#[derive(Debug, Clone, Default)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    pub tool_calls: Option<Vec<Value>>,
    pub tool_call_id: Option<String>,
    pub name: Option<String>,
}

impl ChatMessage {
    pub fn user(content: &str) -> ChatMessage {
        ChatMessage {
            role: "user".into(),
            content: content.into(),
            ..Default::default()
        }
    }
    pub fn assistant(content: &str) -> ChatMessage {
        ChatMessage {
            role: "assistant".into(),
            content: content.into(),
            ..Default::default()
        }
    }
    pub fn to_openai(&self) -> Value {
        let mut o = Map::new();
        o.insert("role".into(), json!(self.role));
        o.insert("content".into(), json!(self.content));
        if let Some(tc) = &self.tool_calls {
            o.insert("tool_calls".into(), json!(tc));
        }
        if let Some(id) = &self.tool_call_id {
            o.insert("tool_call_id".into(), json!(id));
        }
        if let Some(n) = &self.name {
            o.insert("name".into(), json!(n));
        }
        Value::Object(o)
    }
}

#[derive(Debug, Clone, Default)]
pub struct ChatResponse {
    pub content: String,
    pub tool_calls: Vec<Value>,
    pub usage: Option<Value>,
    pub finish_reason: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ChatRequest {
    pub model: String,
    pub system: String,
    pub messages: Vec<ChatMessage>,
    pub tools: Vec<Value>,
    pub max_tokens: u32,
    pub temperature: Option<f64>,
    pub model_meta: Option<Value>,
}

pub trait Provider: Send + Sync {
    fn name(&self) -> String;
    fn stream_chat(
        &self,
        req: &ChatRequest,
        cancel: &Arc<AtomicBool>,
        on_delta: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, String>;
}

/* ---------------- key + model resolution ---------------- */

pub fn cc_api_key() -> Option<String> {
    for var in ["COMMAND_CODE_API_KEY", "CMD_API_KEY"] {
        if let Ok(v) = std::env::var(var) {
            if !v.is_empty() {
                return Some(v);
            }
        }
    }
    let p = cmdc_core::store::home_dir()
        .join(".commandcode")
        .join("auth.json");
    let raw = cmdc_core::store::read_capped(&p, 256 * 1024)?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    v.get("apiKey")
        .and_then(|k| k.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string())
}

pub fn anthropic_key() -> Option<String> {
    std::env::var("ANTHROPIC_API_KEY")
        .ok()
        .filter(|s| !s.is_empty())
}

pub fn google_key() -> Option<String> {
    std::env::var("GEMINI_API_KEY")
        .ok()
        .filter(|s| !s.is_empty())
        .or_else(|| {
            std::env::var("GOOGLE_API_KEY")
                .ok()
                .filter(|s| !s.is_empty())
        })
}

pub fn cc_base() -> String {
    std::env::var("COMMAND_CODE_BASE_URL")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| CC_DEFAULT_BASE.to_string())
}

/// Pick a provider for the model id: claude* → Anthropic (if key), gemini* →
/// Google (if key), everything else → Command Code Provider API.
pub fn provider_for_model(model: &str) -> Arc<dyn Provider> {
    let m = model.to_lowercase();
    if m.starts_with("claude") && anthropic_key().is_some() {
        return Arc::new(AnthropicProvider);
    }
    if m.starts_with("gemini") && google_key().is_some() {
        return Arc::new(GoogleProvider);
    }
    Arc::new(CommandCodeProvider)
}

/// Human-readable provider status for the settings view (never the key).
pub fn provider_status() -> Value {
    json!({
        "commandcode": { "label": "Command Code Provider API", "configured": cc_api_key().is_some(), "destination": "api.commandcode.ai" },
        "anthropic": { "label": "Anthropic (native, BYOK)", "configured": anthropic_key().is_some(), "destination": "api.anthropic.com" },
        "google": { "label": "Google Gemini (native, BYOK)", "configured": google_key().is_some(), "destination": "generativelanguage.googleapis.com" },
    })
}

/* ---------------- HTTP helpers ---------------- */

fn client() -> Result<reqwest::blocking::Client, String> {
    reqwest::blocking::Client::builder()
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(30 * 60))
        .build()
        .map_err(|e| format!("http client error: {}", e))
}

fn read_sse(
    url: &str,
    headers: &[(&str, &str)],
    body: &Value,
    cancel: &Arc<AtomicBool>,
    on_data: &mut dyn FnMut(&Value) -> Result<(), String>,
) -> Result<(), String> {
    let c = client()?;
    let mut rb = c.post(url).header("Content-Type", "application/json");
    for (k, v) in headers {
        rb = rb.header(*k, *v);
    }
    let resp = rb.json(body).send().map_err(|e| {
        if e.is_timeout() {
            "request timed out".to_string()
        } else if e.is_connect() {
            format!("network error: could not connect to {}", host_of(url))
        } else {
            format!("network error: {}", e)
        }
    })?;
    let status = resp.status();
    if !status.is_success() {
        let mut text = String::new();
        let _ = resp.take(4096).read_to_string(&mut text);
        return Err(format!(
            "provider HTTP {}: {}",
            status.as_u16(),
            cmdc_core::jsutil::cap_str(text.trim(), 400)
        ));
    }
    let mut reader = resp;
    let mut buf: Vec<u8> = Vec::new();
    let mut line: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("__aborted__".into());
        }
        let n = reader
            .read(&mut chunk)
            .map_err(|e| format!("stream read error: {}", e))?;
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
        while let Some(pos) = buf.iter().position(|b| *b == b'\n') {
            let l: Vec<u8> = buf.drain(0..=pos).collect();
            let s = String::from_utf8_lossy(&l[..l.len() - 1])
                .trim_end_matches('\r')
                .to_string();
            line.clear();
            let text = s.trim();
            if let Some(payload) = text.strip_prefix("data:") {
                let payload = payload.trim();
                if payload.is_empty() || payload == "[DONE]" {
                    continue;
                }
                if let Ok(v) = serde_json::from_str::<Value>(payload) {
                    on_data(&v)?;
                }
            }
        }
    }
    Ok(())
}

fn host_of(url: &str) -> String {
    url.split("://")
        .nth(1)
        .unwrap_or(url)
        .split('/')
        .next()
        .unwrap_or(url)
        .to_string()
}

/* ---------------- Command Code Provider API (OpenAI chat completions) ---------------- */

pub struct CommandCodeProvider;

impl Provider for CommandCodeProvider {
    fn name(&self) -> String {
        "commandcode".into()
    }

    fn stream_chat(
        &self,
        req: &ChatRequest,
        cancel: &Arc<AtomicBool>,
        on_delta: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, String> {
        let key = cc_api_key().ok_or_else(|| {
            "Command Code provider key is not configured. Set COMMAND_CODE_API_KEY or run `cmdc login` (writes ~/.commandcode/auth.json).".to_string()
        })?;
        let mut messages: Vec<Value> = Vec::new();
        if !req.system.is_empty() {
            messages.push(json!({ "role": "system", "content": req.system }));
        }
        for m in &req.messages {
            messages.push(m.to_openai());
        }
        let mut body = json!({
            "model": req.model,
            "messages": messages,
            "stream": true,
            "stream_options": { "include_usage": true },
        });
        if !req.tools.is_empty() {
            body["tools"] = json!(req.tools);
        }
        if let Some(t) = req.temperature {
            body["temperature"] = json!(t);
        }
        if req.max_tokens > 0 {
            body["max_tokens"] = json!(req.max_tokens);
        }
        let url = format!("{}/chat/completions", cc_base());
        let auth = format!("Bearer {}", key);
        let mut resp = ChatResponse::default();
        let mut tool_acc: Vec<(String, String, String)> = Vec::new(); // id, name, args
        let mut stream_error: Option<String> = None;
        let mut usage: Option<Value> = None;
        read_sse(&url, &[("Authorization", &auth)], &body, cancel, &mut |v| {
            if let Some(err) = v.get("error") {
                let msg = err
                    .get("message")
                    .and_then(|m| m.as_str())
                    .unwrap_or("chat stream error");
                stream_error = Some(msg.to_string());
                return Ok(());
            }
            if let Some(u) = v.get("usage") {
                if u.is_object() {
                    usage = Some(u.clone());
                }
            }
            if let Some(choice) = v.get("choices").and_then(|c| c.get(0)) {
                if let Some(fr) = choice.get("finish_reason").and_then(|f| f.as_str()) {
                    resp.finish_reason = Some(fr.to_string());
                }
                if let Some(delta) = choice.get("delta") {
                    if let Some(content) = delta.get("content").and_then(|c| c.as_str()) {
                        resp.content.push_str(content);
                        on_delta(content);
                    }
                    if let Some(tcs) = delta.get("tool_calls").and_then(|t| t.as_array()) {
                        for tc in tcs {
                            let idx = tc
                                .get("index")
                                .and_then(|i| i.as_u64())
                                .unwrap_or(tool_acc.len() as u64)
                                as usize;
                            while tool_acc.len() <= idx {
                                tool_acc.push((String::new(), String::new(), String::new()));
                            }
                            let slot = &mut tool_acc[idx];
                            if let Some(id) = tc.get("id").and_then(|x| x.as_str()) {
                                if !id.is_empty() {
                                    slot.0 = id.to_string();
                                }
                            }
                            if let Some(f) = tc.get("function") {
                                if let Some(n) = f.get("name").and_then(|x| x.as_str()) {
                                    slot.1.push_str(n);
                                }
                                if let Some(a) = f.get("arguments").and_then(|x| x.as_str()) {
                                    slot.2.push_str(a);
                                }
                            }
                        }
                    }
                }
            }
            Ok(())
        })?;
        if let Some(e) = stream_error {
            return Err(e);
        }
        resp.usage = usage;
        for (id, name, args) in tool_acc {
            if name.is_empty() {
                continue;
            }
            resp.tool_calls.push(json!({
                "id": if id.is_empty() { format!("call-{}", cmdc_core::jsutil::rand_hex(3)) } else { id },
                "type": "function",
                "function": { "name": name, "arguments": if args.is_empty() { "{}".to_string() } else { args } }
            }));
        }
        Ok(resp)
    }
}

/// Fetch the available models from the Command Code Provider API (bounded).
pub fn list_cc_models() -> Result<Vec<Value>, String> {
    let key = cc_api_key();
    let mut headers: Vec<(&str, &str)> = vec![];
    let auth;
    if let Some(k) = key {
        auth = format!("Bearer {}", k);
        headers.push(("Authorization", &auth));
    }
    let url = format!("{}/models", cc_base());
    let c = client()?;
    let mut rb = c.get(&url);
    for (k, v) in &headers {
        rb = rb.header(*k, *v);
    }
    let resp = rb.send().map_err(|e| format!("network error: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("models HTTP {}", resp.status().as_u16()));
    }
    let text = resp.text().map_err(|e| e.to_string())?;
    let v: Value = serde_json::from_str(&text).map_err(|e| e.to_string())?;
    let arr = v
        .get("data")
        .or_else(|| v.get("models"))
        .and_then(|d| d.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(arr
        .into_iter()
        .take(500)
        .map(|m| {
            json!({
                "id": m.get("id").and_then(|i| i.as_str()).unwrap_or(""),
                "provider": "commandcode",
                "owned_by": m.get("owned_by").or_else(|| m.get("owner")).and_then(|o| o.as_str()).unwrap_or(""),
                "endpoints": m.get("supported_endpoints").or_else(|| m.get("endpoints")).cloned().unwrap_or(Value::Null),
            })
        })
        .filter(|m| !m["id"].as_str().unwrap_or("").is_empty())
        .collect())
}

/* ---------------- Anthropic native (BYOK, env key) ---------------- */

pub struct AnthropicProvider;

fn to_anthropic_messages(messages: &[ChatMessage]) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let parse_args = |s: &str| -> Value { serde_json::from_str(s).unwrap_or_else(|_| json!({})) };
    for m in messages {
        if m.role == "user" {
            out.push(json!({ "role": "user", "content": [{ "type": "text", "text": m.content }] }));
        } else if m.role == "assistant" {
            let mut blocks: Vec<Value> = Vec::new();
            if !m.content.is_empty() {
                blocks.push(json!({ "type": "text", "text": m.content }));
            }
            if let Some(tcs) = &m.tool_calls {
                for tc in tcs {
                    let id = tc.get("id").and_then(|i| i.as_str()).unwrap_or("call");
                    let f = tc.get("function").cloned().unwrap_or(Value::Null);
                    let name = f.get("name").and_then(|n| n.as_str()).unwrap_or("tool");
                    let args =
                        parse_args(f.get("arguments").and_then(|a| a.as_str()).unwrap_or("{}"));
                    blocks
                        .push(json!({ "type": "tool_use", "id": id, "name": name, "input": args }));
                }
            }
            out.push(json!({ "role": "assistant", "content": blocks }));
        } else if m.role == "tool" {
            // tool results ride in a user message
            out.push(json!({ "role": "user", "content": [{ "type": "tool_result", "tool_use_id": m.tool_call_id.clone().unwrap_or_default(), "content": m.content }] }));
        }
    }
    out
}

fn to_anthropic_tools(tools: &[Value]) -> Vec<Value> {
    tools
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            Some(json!({
                "name": f.get("name")?,
                "description": f.get("description").cloned().unwrap_or(json!("")),
                "input_schema": f.get("parameters").cloned().unwrap_or(json!({ "type": "object" })),
            }))
        })
        .collect()
}

impl Provider for AnthropicProvider {
    fn name(&self) -> String {
        "anthropic-native".into()
    }

    fn stream_chat(
        &self,
        req: &ChatRequest,
        cancel: &Arc<AtomicBool>,
        on_delta: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, String> {
        let key = anthropic_key().ok_or_else(|| "ANTHROPIC_API_KEY not set".to_string())?;
        let mut body = json!({
            "model": req.model,
            "max_tokens": if req.max_tokens > 0 { req.max_tokens } else { 8192 },
            "messages": to_anthropic_messages(&req.messages),
            "stream": true,
        });
        if !req.system.is_empty() {
            body["system"] = json!(req.system);
        }
        if !req.tools.is_empty() {
            body["tools"] = json!(to_anthropic_tools(&req.tools));
        }
        let mut resp = ChatResponse::default();
        let mut tool_blocks: Vec<(usize, String, String, String)> = Vec::new(); // index, id, name, args
        let mut input_tokens = 0.0;
        let mut output_tokens = 0.0;
        let mut stream_error: Option<String> = None;
        read_sse(
            "https://api.anthropic.com/v1/messages",
            &[("x-api-key", &key), ("anthropic-version", "2023-06-01")],
            &body,
            cancel,
            &mut |v| {
                let t = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
                match t {
                    "error" => {
                        stream_error = Some(
                            v.get("error")
                                .and_then(|e| e.get("message"))
                                .and_then(|m| m.as_str())
                                .unwrap_or("anthropic stream error")
                                .to_string(),
                        );
                    }
                    "message_start" => {
                        if let Some(u) = v.get("message").and_then(|m| m.get("usage")) {
                            input_tokens = u
                                .get("input_tokens")
                                .and_then(|n| n.as_f64())
                                .unwrap_or(0.0);
                        }
                    }
                    "content_block_start" => {
                        if let Some(cb) = v.get("content_block") {
                            if cb.get("type").and_then(|x| x.as_str()) == Some("tool_use") {
                                let idx =
                                    v.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                                tool_blocks.push((
                                    idx,
                                    cb.get("id")
                                        .and_then(|i| i.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    cb.get("name")
                                        .and_then(|i| i.as_str())
                                        .unwrap_or("")
                                        .to_string(),
                                    String::new(),
                                ));
                            }
                        }
                    }
                    "content_block_delta" => {
                        if let Some(delta) = v.get("delta") {
                            match delta.get("type").and_then(|x| x.as_str()).unwrap_or("") {
                                "text_delta" => {
                                    if let Some(txt) = delta.get("text").and_then(|x| x.as_str()) {
                                        resp.content.push_str(txt);
                                        on_delta(txt);
                                    }
                                }
                                "input_json_delta" => {
                                    let idx = v.get("index").and_then(|i| i.as_u64()).unwrap_or(0)
                                        as usize;
                                    if let Some(pj) =
                                        delta.get("partial_json").and_then(|x| x.as_str())
                                    {
                                        if let Some(tb) =
                                            tool_blocks.iter_mut().find(|b| b.0 == idx)
                                        {
                                            tb.3.push_str(pj);
                                        }
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "message_delta" => {
                        if let Some(u) = v.get("usage") {
                            output_tokens = u
                                .get("output_tokens")
                                .and_then(|n| n.as_f64())
                                .unwrap_or(output_tokens);
                        }
                        if let Some(sr) = v
                            .get("delta")
                            .and_then(|d| d.get("stop_reason"))
                            .and_then(|s| s.as_str())
                        {
                            resp.finish_reason = Some(sr.to_string());
                        }
                    }
                    _ => {}
                }
                Ok(())
            },
        )?;
        if let Some(e) = stream_error {
            return Err(e);
        }
        for (_idx, id, name, args) in tool_blocks {
            if name.is_empty() {
                continue;
            }
            resp.tool_calls.push(json!({
                "id": if id.is_empty() { format!("call-{}", cmdc_core::jsutil::rand_hex(3)) } else { id },
                "type": "function",
                "function": { "name": name, "arguments": if args.is_empty() { "{}".to_string() } else { args } }
            }));
        }
        resp.usage = Some(json!({
            "prompt_tokens": input_tokens,
            "completion_tokens": output_tokens,
            "total_tokens": input_tokens + output_tokens,
        }));
        Ok(resp)
    }
}

/* ---------------- Google Gemini native (BYOK, env key) ---------------- */

pub struct GoogleProvider;

fn to_google_contents(messages: &[ChatMessage]) -> Vec<Value> {
    let parse_args = |s: &str| -> Value { serde_json::from_str(s).unwrap_or_else(|_| json!({})) };
    let mut out: Vec<Value> = Vec::new();
    for m in messages {
        match m.role.as_str() {
            "user" => out.push(json!({ "role": "user", "parts": [{ "text": m.content }] })),
            "assistant" => {
                let mut parts: Vec<Value> = Vec::new();
                if !m.content.is_empty() {
                    parts.push(json!({ "text": m.content }));
                }
                if let Some(tcs) = &m.tool_calls {
                    for tc in tcs {
                        let f = tc.get("function").cloned().unwrap_or(Value::Null);
                        parts.push(json!({
                            "functionCall": {
                                "name": f.get("name").and_then(|n| n.as_str()).unwrap_or("tool"),
                                "args": parse_args(f.get("arguments").and_then(|a| a.as_str()).unwrap_or("{}")),
                            }
                        }));
                    }
                }
                out.push(json!({ "role": "model", "parts": parts }));
            }
            "tool" => out.push(json!({
                "role": "user",
                "parts": [{ "functionResponse": { "name": m.name.clone().unwrap_or_else(|| "tool".into()), "response": { "result": m.content } } }]
            })),
            _ => {}
        }
    }
    out
}

fn to_google_tools(tools: &[Value]) -> Vec<Value> {
    let decls: Vec<Value> = tools
        .iter()
        .filter_map(|t| {
            let f = t.get("function")?;
            Some(json!({
                "name": f.get("name")?,
                "description": f.get("description").cloned().unwrap_or(json!("")),
                "parameters": f.get("parameters").cloned().unwrap_or(json!({ "type": "object" })),
            }))
        })
        .collect();
    if decls.is_empty() {
        vec![]
    } else {
        vec![json!({ "functionDeclarations": decls })]
    }
}

impl Provider for GoogleProvider {
    fn name(&self) -> String {
        "google-native".into()
    }

    fn stream_chat(
        &self,
        req: &ChatRequest,
        cancel: &Arc<AtomicBool>,
        on_delta: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, String> {
        let key =
            google_key().ok_or_else(|| "GEMINI_API_KEY / GOOGLE_API_KEY not set".to_string())?;
        let mut body = json!({
            "contents": to_google_contents(&req.messages),
            "generationConfig": { "maxOutputTokens": if req.max_tokens > 0 { req.max_tokens } else { 8192 } },
        });
        if !req.system.is_empty() {
            body["systemInstruction"] = json!({ "parts": [{ "text": req.system }] });
        }
        if !req.tools.is_empty() {
            let tools = to_google_tools(&req.tools);
            if !tools.is_empty() {
                body["tools"] = json!(tools);
            }
        }
        let url = format!(
            "https://generativelanguage.googleapis.com/v1beta/models/{}:streamGenerateContent?alt=sse&key={}",
            req.model, key
        );
        let mut resp = ChatResponse::default();
        let mut usage: Option<Value> = None;
        let mut stream_error: Option<String> = None;
        read_sse(&url, &[], &body, cancel, &mut |v| {
            if let Some(err) = v.get("error") {
                stream_error = Some(
                    err.get("message")
                        .and_then(|m| m.as_str())
                        .unwrap_or("google stream error")
                        .to_string(),
                );
                return Ok(());
            }
            if let Some(u) = v.get("usageMetadata") {
                usage = Some(u.clone());
            }
            if let Some(cand) = v.get("candidates").and_then(|c| c.get(0)) {
                if let Some(fr) = cand.get("finishReason").and_then(|f| f.as_str()) {
                    resp.finish_reason = Some(fr.to_string());
                }
                if let Some(parts) = cand
                    .get("content")
                    .and_then(|c| c.get("parts"))
                    .and_then(|p| p.as_array())
                {
                    for p in parts {
                        if let Some(txt) = p.get("text").and_then(|t| t.as_str()) {
                            resp.content.push_str(txt);
                            on_delta(txt);
                        }
                        if let Some(fc) = p.get("functionCall") {
                            let name = fc.get("name").and_then(|n| n.as_str()).unwrap_or("");
                            if !name.is_empty() {
                                resp.tool_calls.push(json!({
                                    "id": format!("call-{}", cmdc_core::jsutil::rand_hex(3)),
                                    "type": "function",
                                    "function": { "name": name, "arguments": fc.get("args").cloned().unwrap_or(json!({})).to_string() }
                                }));
                            }
                        }
                    }
                }
            }
            Ok(())
        })?;
        if let Some(e) = stream_error {
            return Err(e);
        }
        if let Some(u) = usage {
            let input = u
                .get("promptTokenCount")
                .and_then(|n| n.as_f64())
                .unwrap_or(0.0);
            let output = u
                .get("candidatesTokenCount")
                .and_then(|n| n.as_f64())
                .unwrap_or(0.0);
            let total = u
                .get("totalTokenCount")
                .and_then(|n| n.as_f64())
                .unwrap_or(input + output);
            resp.usage = Some(
                json!({ "prompt_tokens": input, "completion_tokens": output, "total_tokens": total }),
            );
        }
        Ok(resp)
    }
}

/* ---------------- Stub provider (tests / selftest) ---------------- */

/// Scripted provider returning queued responses in order; useful for the
/// headless selftest and integration tests without network or keys.
pub struct StubProvider {
    pub name: String,
    pub responses: std::sync::Mutex<std::collections::VecDeque<ChatResponse>>,
    pub requests: std::sync::Mutex<Vec<ChatRequest>>,
}

impl StubProvider {
    pub fn new(name: &str, responses: Vec<ChatResponse>) -> StubProvider {
        StubProvider {
            name: name.to_string(),
            responses: std::sync::Mutex::new(responses.into()),
            requests: std::sync::Mutex::new(Vec::new()),
        }
    }
}

impl Provider for StubProvider {
    fn name(&self) -> String {
        self.name.clone()
    }

    fn stream_chat(
        &self,
        req: &ChatRequest,
        cancel: &Arc<AtomicBool>,
        on_delta: &mut dyn FnMut(&str),
    ) -> Result<ChatResponse, String> {
        if cancel.load(Ordering::Relaxed) {
            return Err("__aborted__".into());
        }
        if let Ok(mut list) = self.requests.lock() {
            list.push(req.clone());
        }
        let next = self.responses.lock().ok().and_then(|mut q| q.pop_front());
        match next {
            Some(r) => {
                if !r.content.is_empty() {
                    on_delta(&r.content);
                }
                Ok(r)
            }
            None => Ok(ChatResponse {
                content: "done".into(),
                ..Default::default()
            }),
        }
    }
}

/// Build an assistant response with a tool call (for scripted tests).
pub fn scripted_tool_call(name: &str, args: Value) -> ChatResponse {
    ChatResponse {
        content: String::new(),
        tool_calls: vec![json!({
            "id": format!("call-{}", cmdc_core::jsutil::rand_hex(3)),
            "type": "function",
            "function": { "name": name, "arguments": args.to_string() }
        })],
        usage: Some(json!({ "prompt_tokens": 5, "completion_tokens": 3, "total_tokens": 8 })),
        finish_reason: Some("tool_calls".into()),
    }
}

pub fn scripted_text(text: &str) -> ChatResponse {
    ChatResponse {
        content: text.to_string(),
        tool_calls: vec![],
        usage: Some(json!({ "prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6 })),
        finish_reason: Some("stop".into()),
    }
}
