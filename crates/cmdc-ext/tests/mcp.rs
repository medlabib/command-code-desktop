//! End-to-end MCP tests against the crate's own mock server binary.

mod common;

use cmdc_ext::mcp;
use common::{scratch_dir, write_file, HomeGuard};
use serde_json::{json, Value};

fn tool_names(definitions: &[Value]) -> Vec<String> {
    definitions
        .iter()
        .filter_map(|definition| {
            definition
                .pointer("/function/name")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect()
}

#[test]
fn mcp_registry_discovers_calls_and_reports_status() {
    let root = scratch_dir("mcp");
    let home = scratch_dir("mcp-home");
    let _home = HomeGuard::new(&home);
    let exe = env!("CARGO_BIN_EXE_mock_mcp_server").to_string();
    let root_str = root.to_string_lossy().into_owned();

    // User config: a duplicate `mock` (must lose to the workspace file) and a
    // server whose command cannot start (must be skipped, with an error in
    // status).
    write_file(
        &home.join(".commandcode").join("mcp.json"),
        &json!({
            "mcpServers": {
                "mock": {"command": "cmdc-ext-must-not-be-used"},
                "useronly": {"command": "cmdc-ext-definitely-no-such-command", "args": ["--nope"]}
            }
        })
        .to_string(),
    );
    // Workspace config with an enabled server and a disabled one.
    write_file(
        &root.join(".mcp.json"),
        &json!({
            "mcpServers": {
                "mock": {"command": exe, "args": [], "env": {"CMDC_EXT_TEST": "1"}},
                "off": {"command": exe, "disabled": true}
            }
        })
        .to_string(),
    );
    // `.cmd-ui/mcp.json` is also a workspace source.
    write_file(
        &root.join(".cmd-ui").join("mcp.json"),
        &json!({
            "mcpServers": {
                "ui-off": {"command": exe, "disabled": true}
            }
        })
        .to_string(),
    );

    mcp::shutdown_all();

    let servers = mcp::discover_servers(&root_str);
    let mock = servers
        .iter()
        .find(|server| server.name == "mock")
        .expect("mock server discovered");
    assert_eq!(mock.command, exe, "workspace must override the user entry");
    assert_eq!(mock.origin, "workspace");
    assert_eq!(
        mock.env,
        vec![("CMDC_EXT_TEST".to_string(), "1".to_string())]
    );
    let useronly = servers
        .iter()
        .find(|server| server.name == "useronly")
        .expect("user server discovered");
    assert_eq!(useronly.origin, "user");
    assert!(servers
        .iter()
        .any(|server| server.name == "off" && server.disabled));
    assert!(servers
        .iter()
        .any(|server| server.name == "ui-off" && server.disabled));
    assert!(servers
        .iter()
        .any(|server| server.name == "mock" && server.origin == "workspace"));

    // OpenAI function definitions: only the enabled mock advertises `echo`.
    let definitions = mcp::tool_definitions(&root_str);
    let names = tool_names(&definitions);
    assert_eq!(
        names,
        vec!["mcp__mock__echo".to_string()],
        "names: {names:?}"
    );
    let echo = definitions
        .iter()
        .find(|definition| {
            definition.pointer("/function/name").and_then(Value::as_str) == Some("mcp__mock__echo")
        })
        .expect("echo definition");
    assert_eq!(echo["type"], "function");
    assert_eq!(
        echo.pointer("/function/description")
            .and_then(Value::as_str),
        Some("Echo text")
    );
    assert_eq!(
        echo.pointer("/function/parameters/required"),
        Some(&json!(["text"]))
    );
    assert_eq!(
        echo.pointer("/function/parameters/type")
            .and_then(Value::as_str),
        Some("object")
    );
    // A second call reuses the connected process and produces the same list.
    assert_eq!(mcp::tool_definitions(&root_str), definitions);

    // Successful call, server-side error, and unknown names.
    assert_eq!(
        mcp::call(&root_str, "mcp__mock__echo", &json!({"text": "hi"})),
        Ok("echo: hi".to_string())
    );
    assert!(mcp::call(&root_str, "mcp__mock__nope", &json!({})).is_err());
    assert!(mcp::call(&root_str, "not_a_tool", &json!({})).is_err());
    // Disabled and failed servers have no routable tools.
    assert!(mcp::call(&root_str, "mcp__off__echo", &json!({})).is_err());
    assert!(mcp::call(&root_str, "mcp__useronly__echo", &json!({})).is_err());

    let status = mcp::status(&root_str);
    let mock_row = status
        .iter()
        .find(|row| row["server"] == "mock")
        .expect("mock status row");
    assert_eq!(mock_row["command"], json!(exe));
    assert_eq!(mock_row["disabled"], json!(false));
    assert_eq!(mock_row["tools"], json!(["echo"]));
    assert!(mock_row.get("error").is_none());

    let off_row = status
        .iter()
        .find(|row| row["server"] == "off")
        .expect("off status row");
    assert_eq!(off_row["disabled"], json!(true));
    assert_eq!(off_row["tools"], json!([]));
    assert!(off_row.get("error").is_none());

    let failed_row = status
        .iter()
        .find(|row| row["server"] == "useronly")
        .expect("useronly status row");
    assert_eq!(failed_row["tools"], json!([]));
    let error = failed_row["error"].as_str().unwrap_or_default();
    assert!(!error.is_empty(), "failed server must report an error");

    // Editing the failed server's command reconnects it on the next call,
    // without requiring shutdown_all. The unchanged `mock` entry is reused.
    write_file(
        &home.join(".commandcode").join("mcp.json"),
        &json!({
            "mcpServers": {
                "mock": {"command": "cmdc-ext-must-not-be-used"},
                "useronly": {"command": exe, "args": []}
            }
        })
        .to_string(),
    );
    let refreshed = mcp::tool_definitions(&root_str);
    let refreshed_names = tool_names(&refreshed);
    assert!(
        refreshed_names.contains(&"mcp__useronly__echo".to_string()),
        "names after config edit: {refreshed_names:?}"
    );
    assert!(refreshed_names.contains(&"mcp__mock__echo".to_string()));
    assert_eq!(
        mcp::call(&root_str, "mcp__useronly__echo", &json!({"text": "again"})),
        Ok("echo: again".to_string())
    );
    let refreshed_status = mcp::status(&root_str);
    let refreshed_row = refreshed_status
        .iter()
        .find(|row| row["server"] == "useronly")
        .expect("useronly row after reconnect");
    assert_eq!(refreshed_row["tools"], json!(["echo"]));
    assert!(refreshed_row.get("error").is_none());

    // Cleanup so the child process and cached state do not outlive the test.
    mcp::shutdown_all();
}

#[cfg(windows)]
#[test]
fn mcp_connects_through_cmd_shim_with_spaced_paths_and_args() {
    let root = scratch_dir("mcp shim");
    let exe = env!("CARGO_BIN_EXE_mock_mcp_server");
    // A batch shim in a directory whose name contains a space, like `npx.cmd`
    // living under "Program Files". The server itself ignores its arguments;
    // the point is that cmd.exe can parse the quoted shim path and the spaced
    // argument and still keep stdio attached to the mock server.
    let shim = root.join("mock shim.cmd");
    std::fs::write(&shim, format!("@echo off\r\n\"{exe}\" %*\r\n")).expect("write shim");
    let mut client = mcp::McpClient::connect(
        &shim.to_string_lossy(),
        &["argument with spaces".to_string()],
        &[],
    )
    .expect("connect through the .cmd shim");
    assert_eq!(client.list_tools()[0].name, "echo");
    assert_eq!(
        client.call_tool("echo", &json!({"text": "shim"})),
        Ok("echo: shim".to_string())
    );
}

#[test]
fn mcp_client_calls_tools_and_surfaces_errors() {
    let exe = env!("CARGO_BIN_EXE_mock_mcp_server");
    let mut client = mcp::McpClient::connect(exe, &[], &[]).expect("connect to mock server");

    let tools = client.list_tools();
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "echo");
    assert_eq!(tools[0].description, "Echo text");
    assert_eq!(tools[0].input_schema["required"], json!(["text"]));
    assert_eq!(
        tools[0].input_schema["properties"]["text"]["type"],
        json!("string")
    );

    assert_eq!(
        client.call_tool("echo", &json!({"text": "hi"})),
        Ok("echo: hi".to_string())
    );
    // Echo with a missing argument still reaches the server and uses "".
    assert_eq!(
        client.call_tool("echo", &json!({})),
        Ok("echo: ".to_string())
    );
    // `fail` is not advertised by tools/list, but the server understands it.
    assert_eq!(
        client.call_tool("fail", &json!({})),
        Err("mock failure".to_string())
    );
    let unknown = client.call_tool("nope", &json!({})).unwrap_err();
    assert!(unknown.contains("unknown tool"), "error: {unknown}");
    drop(client);

    // A missing executable is a connect error, not a hang.
    let failed = mcp::McpClient::connect("cmdc-ext-no-such-mock-server", &[], &[]);
    assert!(failed.is_err());
}
