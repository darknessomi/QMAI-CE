pub(crate) mod paths;
mod protocol;
mod server;
mod stdio;

use std::sync::{Arc, Mutex};

use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use server::RunningServer;

pub struct McpState {
    pending: server::PendingCalls,
    server: Mutex<Option<RunningServer>>,
}

impl Default for McpState {
    fn default() -> Self {
        Self {
            pending: Arc::new(Mutex::new(std::collections::HashMap::new())),
            server: Mutex::new(None),
        }
    }
}

pub fn stdio_requested() -> bool {
    std::env::args().any(|arg| arg == "--mcp-stdio")
}

pub fn run_stdio() {
    stdio::run();
}

#[tauri::command]
pub fn mcp_set_enabled<R: tauri::Runtime>(
    app: AppHandle<R>,
    state: State<'_, McpState>,
    enabled: bool,
) -> Result<(), String> {
    let mut server = state.server.lock().map_err(|_| "MCP 状态不可用".to_string())?;
    if !enabled {
        if let Some(running) = server.take() {
            running.stop();
        }
        let _ = std::fs::remove_file(paths::endpoint_file());
        return Ok(());
    }
    if server.is_some() {
        return Ok(());
    }
    let running = server::start(app, state.pending.clone())?;
    paths::write_endpoint(running.port(), running.token())?;
    *server = Some(running);
    Ok(())
}

#[derive(serde::Serialize)]
pub struct McpStatus {
    enabled: bool,
    port: Option<u16>,
}

#[tauri::command]
pub fn mcp_status(state: State<'_, McpState>) -> Result<McpStatus, String> {
    let server = state.server.lock().map_err(|_| "MCP 状态不可用".to_string())?;
    Ok(McpStatus {
        enabled: server.is_some(),
        port: server.as_ref().map(|running| running.port()),
    })
}

#[tauri::command]
pub fn mcp_respond(state: State<'_, McpState>, id: String, body: Value) -> Result<(), String> {
    server::complete_call(&state.pending, &id, body)
}

#[tauri::command]
pub fn mcp_stdio_executable() -> Result<String, String> {
    std::env::current_exe()
        .map(|path| path.to_string_lossy().to_string())
        .map_err(|error| format!("无法定位程序路径：{error}"))
}

#[tauri::command]
pub fn resolve_qmai_mcp_skill_dir(app: AppHandle) -> Result<String, String> {
    let mut starts = Vec::new();
    if let Ok(resource) = app.path().resource_dir() {
        starts.push(resource);
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            starts.push(dir.to_path_buf());
        }
    }
    if let Ok(current) = std::env::current_dir() {
        starts.push(current);
    }
    paths::find_skill_dir(&starts)
        .map(|path| path.to_string_lossy().to_string())
        .ok_or_else(|| "找不到随包 qmai-mcp skill".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::test;
    use tauri::Listener;

    #[test]
    fn command_status_and_responses_match_the_managed_server_and_request_ids() {
        let app = test::mock_builder()
            .manage(McpState::default())
            .build(test::mock_context(test::noop_assets()))
            .unwrap();
        let state = app.state::<McpState>();
        let status = mcp_status(state.clone()).unwrap();
        assert!(!status.enabled);
        assert_eq!(status.port, None);

        let running = server::start_with(Arc::new(|_| Ok(json!({})))).unwrap();
        let port = running.port();
        *state.server.lock().unwrap() = Some(running);
        let status = mcp_status(state.clone()).unwrap();
        assert!(status.enabled);
        assert_eq!(status.port, Some(port));
        state.server.lock().unwrap().take().unwrap().stop();
        assert!(!mcp_status(state.clone()).unwrap().enabled);

        let timeout = Duration::from_secs(1);
        let cases = [
            (
                "match",
                json!({"ok": true, "result": {"text": "已保存"}}),
                Ok(json!({"text": "已保存"})),
            ),
            ("empty", json!({"ok": true}), Ok(Value::Null)),
            (
                "error",
                json!({"ok": false, "message": "没有打开书籍"}),
                Err("没有打开书籍".into()),
            ),
            (
                "default-error",
                json!({"ok": false}),
                Err("MCP 调用失败".into()),
            ),
        ];
        for (id, input, expected) in cases {
            let (sender, receiver) = mpsc::channel();
            state.pending.lock().unwrap().insert(id.into(), sender);
            mcp_respond(state.clone(), id.into(), input).unwrap();
            assert_eq!(receiver.recv_timeout(timeout).unwrap(), expected);
            assert!(mcp_respond(state.clone(), id.into(), json!({"ok": true}))
                .unwrap_err()
                .contains("找不到对应的 MCP 请求"));
        }
        assert_eq!(
            std::path::PathBuf::from(mcp_stdio_executable().unwrap()),
            std::env::current_exe().unwrap()
        );
    }

    #[test]
    fn enabling_mcp_publishes_endpoint_and_bridges_a_request_to_the_frontend() {
        const FIXTURE: &str = "QMAI_TEST_MCP_ENDPOINT_DIRECTORY";
        let Some(directory) = std::env::var_os(FIXTURE) else {
            let fixture = tempfile::tempdir().unwrap();
            let directory = fixture.path().canonicalize().unwrap();
            let child = std::process::Command::new(std::env::current_exe().unwrap())
                .args(["--exact", "mcp::tests::enabling_mcp_publishes_endpoint_and_bridges_a_request_to_the_frontend"])
                .env_clear()
                .env(FIXTURE, &directory)
                .envs(std::env::var_os("LLVM_PROFILE_FILE").map(|path| ("LLVM_PROFILE_FILE", path)))
                .current_dir(&directory)
                .output()
                .unwrap();
            assert!(child.status.success(), "{}", String::from_utf8_lossy(&child.stdout));
            assert!(String::from_utf8_lossy(&child.stdout).contains("1 passed"));
            return;
        };
        assert_eq!(std::env::current_dir().unwrap().canonicalize().unwrap(), std::path::PathBuf::from(directory));
        let endpoint = paths::endpoint_file();
        assert!(endpoint.is_relative());
        let app = test::mock_builder()
            .manage(McpState::default())
            .build(test::mock_context(test::noop_assets()))
            .unwrap();
        let app = app.handle();
        let state = || app.state::<McpState>();
        mcp_set_enabled(app.clone(), state(), true).unwrap();
        let (port, token) = paths::read_endpoint(&endpoint).unwrap();
        assert!(port > 0 && !token.is_empty());
        assert_eq!(mcp_status(state()).unwrap().port, Some(port));
        mcp_set_enabled(app.clone(), state(), true).unwrap();
        let (same_port, same_token) = paths::read_endpoint(&endpoint).unwrap();
        assert_eq!(same_port, port);
        assert!(same_token == token, "重复启用复用当前连接");

        let callback = app.clone();
        let (requests, received) = mpsc::channel();
        let listener = app.listen("mcp-request", move |event| {
            let request: Value = serde_json::from_str(event.payload()).unwrap();
            let id = request["id"].as_str().unwrap().to_owned();
            requests.send(request).unwrap();
            mcp_respond(callback.state::<McpState>(), id, json!({"ok":true,"result":"测试项目"})).unwrap();
        });
        let forwarded = stdio::bridge_line(
            r#"{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"get_current","arguments":{}}}"#,
            Ok((port, token.as_str())),
        ).unwrap();
        let request = received.recv_timeout(Duration::from_secs(1)).unwrap();
        assert_eq!(request["params"], json!({"name":"get_current","arguments":{}}));
        let reply: Value = serde_json::from_str(&forwarded).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"], "测试项目");
        app.unlisten(listener);
        mcp_set_enabled(app.clone(), state(), false).unwrap();
        assert!(!mcp_status(state()).unwrap().enabled);
        assert!(!endpoint.exists());
        mcp_set_enabled(app.clone(), state(), false).unwrap();
    }
}
