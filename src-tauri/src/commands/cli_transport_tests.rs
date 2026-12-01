use super::local_cli_config::CLI_TEST_PROFILE;
use super::{acp_proxy, acp_session, antigravity_cli, antigravity_search, claude_cli, codex_cli, grok_cli};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;
use tauri::{Listener, Manager};
use tokio::sync::{mpsc, oneshot};

const FIXTURE_ROOT: &str = "QMAI_LOCAL_CLI_TEST_FIXTURE";

const CODEX_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const mode = fs.readFileSync(path.join(__dirname, 'codex-mode.txt'), 'utf8');
if (process.argv[2] === '--version') {
  if (mode === 'version-stderr') {
    console.error('fixture version probe failed');
    process.exit(4);
  }
  if (mode === 'version-quiet') process.exit(4);
  console.log('codex-cli 1.2.3-fixture');
  process.exit(0);
}
assert.deepEqual(process.argv.slice(2), ['app-server', '--stdio']);
assert.equal(fs.existsSync(path.join(process.env.CODEX_HOME, 'auth.json')), false);
assert.match(fs.readFileSync(path.join(process.env.CODEX_HOME, 'config.toml'), 'utf8'), /project_doc_max_bytes = 0/);
let initialized = false;
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
readline.createInterface({ input: process.stdin }).on('line', line => {
  const data = JSON.parse(line);
  switch (data.method) {
    case 'initialize':
      assert.equal(data.params.clientInfo.name, 'QMaiWrite');
      if (mode === 'initialize-error') {
        console.log(JSON.stringify({ id: data.id, error: { message: 'fixture initialization failed' } }));
      } else {
        console.log('fixture startup banner');
        send(999, {});
        send(data.id, {});
      }
      break;
    case 'initialized':
      initialized = true;
      break;
    case 'model/list':
      assert.equal(initialized, true);
      assert.equal(data.params.includeHidden, false);
      send(data.id, { data: [{ model: 'fixture-z' }, { model: 'fixture-a' }, { model: 'fixture-z' }] });
      break;
    case 'thread/start':
      assert.equal(data.params.sandbox, 'read-only');
      assert.equal(fs.realpathSync(data.params.cwd), process.cwd());
      assert.equal(data.params.dynamicTools[0].name, 'qmai_capability_probe');
      send(data.id, { instructionSources: mode === 'loaded-rules' ? ['fixture-rules.md'] : [] });
      break;
    case 'fixture/echo':
      assert.equal(mode, 'runtime');
      send(data.id, { text: data.params.text });
      break;
    case 'fixture/exit':
      assert.equal(mode, 'runtime');
      console.error('fixture process exited');
      process.exit(0);
      break;
    default:
      assert.fail('Unexpected fixture request');
  }
});
"#;

const CLAUDE_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
if (process.argv[2] === '--version') {
  const mode = fs.readFileSync(path.join(__dirname, 'claude-mode.txt'), 'utf8');
  if (mode !== 'ready') {
    if (mode === 'quarantine') console.error('binary damaged by quarantine');
    else if (mode === 'failed') console.error('fixture could not start');
    process.exit(4);
  }
  console.log('claude 1.2.3-fixture');
  process.exit(0);
}
assert.ok(process.argv.includes('--strict-mcp-config'));
assert.ok(process.argv.includes('--no-session-persistence'));
assert.equal(process.argv[process.argv.indexOf('--model') + 1], 'fixture-model');
const messages = [];
readline.createInterface({ input: process.stdin })
  .on('line', line => messages.push(JSON.parse(line)))
  .on('close', () => {
     console.log(JSON.stringify(messages));
     if (messages.at(-1).message.content.at(-1).text === '等待取消') {
       setInterval(() => {}, 60000);
     } else {
       console.error('fixture stderr');
       process.exitCode = 3;
     }
  });
"#;

const AGY_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
assert.deepEqual(process.argv.slice(2), ['--version']);
const mode = fs.readFileSync(path.join(__dirname, 'agy-mode.txt'), 'utf8');
switch (mode) {
  case 'incompatible':
    console.log('I0123 client.go:1 log\n1.4.9');
    break;
  case 'current':
    console.error('ERROR: fixture log\n\n1.6.2');
    break;
  case 'no-version':
    console.log('local fixture CLI');
    break;
  case 'failed':
    process.exitCode = 2;
    break;
  default:
    assert.fail('Unknown version fixture');
}
"#;

const GROK_ACP_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const readline = require('node:readline');
const args = process.argv.slice(2);
assert.deepEqual(args.slice(-2), ['agent', 'stdio']);
assert.ok(args.includes('--no-auto-update'));
let authenticated = false;
let model = 'default';
let effort = 'high';
let fast = 'false';
const options = () => [
  {id:'model', options:[{value:'default'}, {value:'fixture-model'}]},
  {id:'reasoning_effort', currentValue:effort, options:[{value:'high'}, {value:'xhigh'}]},
  {id:'fast', currentValue:fast, options:[{value:'false'}, {value:'true'}]},
];
readline.createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  const send = result => console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
  switch (method) {
    case 'initialize':
      return send({protocolVersion:1, authMethods:[{id:'cached_token'}]});
    case 'authenticate':
      assert.deepEqual(params, {methodId:'cached_token', _meta:{headless:true}});
      authenticated = true;
      return send({});
    case 'session/new':
      assert.equal(authenticated, true);
      assert.equal(require("node:fs").realpathSync(params.cwd), process.cwd());
      assert.deepEqual(params.mcpServers, []);
      return send({sessionId:'fixture', configOptions:[{id:'model',options:[{value:'default'},{value:'fixture-model'}]}]});
    case 'session/set_config_option':
      assert.equal(params.sessionId, 'fixture');
      switch (params.configId) {
        case 'model':
          assert.equal(params.value, 'fixture-model');
          model = params.value;
          break;
        case 'reasoning_effort':
          assert.equal(model, 'fixture-model');
          assert.equal(params.value, 'xhigh');
          effort = params.value;
          break;
        case 'fast':
          assert.equal(model, 'fixture-model');
          assert.equal(params.value, 'true');
          fast = params.value;
          break;
        default:
          assert.fail(params.configId);
      }
      return send({configOptions:options()});
    case 'session/prompt':
      assert.equal(model, 'fixture-model');
      assert.equal(params.prompt[1].type, 'image');
      for (const [sessionUpdate, text] of [['agent_thought_chunk','构思'],['agent_message_chunk',`正文 ${effort} ${fast}`]]) {
        console.log(JSON.stringify({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fixture',update:{sessionUpdate,content:{type:'text',text}}}}));
      }
      return send({stopReason:'end_turn',_meta:{usage:{totalTokens:9,inputTokens:5,outputTokens:4}}});
    case 'session/close':
      return send({});
    case 'session/cancel':
      return;
    default:
      assert.fail(method);
  }
});
"#;

const AGY_ACP_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('1.6.2');
  process.exit(0);
}
assert.deepEqual(args, ['acp', '--include-default-customizations=false']);
assert.equal(process.env.ANTIGRAVITY_BROWSER_TOOLS_ENABLED, 'false');
assert.notEqual(process.env.HOME, process.env.QMAI_TEST_CLI_PROFILE);
const preferences = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.gemini/antigravity-cli/settings.json')));
assert.ok(preferences.permissions.deny.includes('command(*)'));
const send = (id, result) => console.log(JSON.stringify({jsonrpc: '2.0', id, result}));
const update = (sessionId, update) => console.log(JSON.stringify({
  jsonrpc: '2.0', method: 'session/update',
  params: {sessionId, update},
}));
const notify = (sessionId, text) => update(sessionId, {sessionUpdate: 'agent_message_chunk', content: {type: 'text', text}});
let chunkCount = 0;
readline.createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  switch (method) {
    case 'initialize':
      assert.equal(params.protocolVersion, 1);
      send(99, {});
      send(id, {protocolVersion: 1});
      break;
    case 'session/new':
      assert.equal(fs.realpathSync(params.cwd), process.cwd());
      assert.deepEqual(params.mcpServers, []);
      send(id, {sessionId: 'agy-fixture', models: {
        currentModelId: 'fixture-default', availableModels: [{modelId: 'fixture-default'}, {}, {modelId: ''}, {modelId: 'fixture-model'}],
      }});
      break;
    case 'session/set_model':
      assert.equal(params.modelId, 'fixture-model');
      send(id, {});
      break;
    case 'session/prompt': {
      assert.equal(params.sessionId, 'agy-fixture');
      const text = params.prompt[0].text;
      const receipt = text.match(/QMAI_CONTEXT_OK_[a-f0-9]+/);
      let stopReason = 'end_turn';
      if (text.includes('问题：渡口开放时间') || text.includes('问题：没有摘要')) {
        assert.match(text, /最多参考 20 条/);
        notify('agy-fixture', '准备查询');
        update('agy-fixture', {sessionUpdate: 'tool_call', toolCallId: 'search', name: 'search_web', rawInput: {query: ' 渡口时刻表 '}});
        update('agy-fixture', {sessionUpdate: 'tool_call_update', toolCallId: 'search', status: 'completed', rawOutput: {schedule: '08:00'}});
        notify('another-session', '无限制开放。');
        if (text.includes('问题：渡口开放时间')) notify('agy-fixture', '渡口上午八点开放。');
      } else if (receipt) {
        chunkCount += 1;
        notify('agy-fixture', receipt[0]);
      } else if (text === '首次无正文') {
        notify('agy-fixture', ' ');
      } else if (text.includes('请求回环工具')) {
        const config = JSON.parse(fs.readFileSync(path.join(process.env.HOME, '.gemini/config/mcp_config.json')));
        const {serverUrl, headers} = config.mcpServers.qmai;
        assert.equal(new URL(serverUrl).hostname, '127.0.0.1');
        const toolCall = {jsonrpc: '2.0', id: 8, method: 'tools/call', params: {
          name: 'describe_tide', arguments: {hour: 8, station: '东岸'},
        }};
        fetch(serverUrl, {method: 'POST', headers: {...headers, 'Content-Type': 'application/json'}, body: JSON.stringify(toolCall), signal: AbortSignal.timeout(4000)})
          .then(response => response.json())
          .then(({result}) => {
            assert.deepEqual(result, {isError: false, content: [{type: 'text', text: '东岸潮位为八米。'}]});
            notify('agy-fixture', '查到东岸潮位为八米。');
            send(id, {stopReason: 'end_turn', usage: {inputTokens: 5, outputTokens: 5, totalTokens: 10}});
          })
          .catch(error => { console.error(error.message); process.exitCode = 1; process.stdin.destroy(); });
        return;
      } else if (text.includes('需要更多额度')) {
        stopReason = 'max_tokens';
      } else if (text === '等候取消') {
        notify('agy-fixture', '已经收到');
        return;
      } else {
        if (text.includes('最后一段')) assert.ok(chunkCount > 0);
        notify('another-session', '其他会话不得混入');
        notify('agy-fixture', '潮汐');
        notify('agy-fixture', '记录。');
      }
      send(id, {stopReason, usage: {inputTokens: 2, outputTokens: 3, totalTokens: 5, cachedReadTokens: 1}});
      break;
    }
    case 'session/cancel':
      assert.equal(params.sessionId, 'agy-fixture');
      break;
    case 'session/close':
      send(id, {});
      break;
    default:
      assert.fail('Unexpected Antigravity fixture request');
  }
});
"#;

fn write_cli(root: &Path, name: &str, contents: &str) {
    let path = root.join(name);
    fs::write(&path, contents).unwrap();
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
}

#[tokio::test]
async fn local_cli_transports_use_only_fixture_processes() {
    let Some(root) = std::env::var_os(FIXTURE_ROOT).map(PathBuf::from) else {
        let fixture = tempfile::tempdir().unwrap();
        write_cli(fixture.path(), "codex", CODEX_FIXTURE);
        write_cli(fixture.path(), "claude", CLAUDE_FIXTURE);
        write_cli(fixture.path(), "agy", AGY_FIXTURE);
        let node = which::which("node").unwrap();
        std::os::unix::fs::symlink(node, fixture.path().join("node")).unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::cli_transport_tests::local_cli_transports_use_only_fixture_processes",
            ])
            .env_clear()
            .env("PATH", fixture.path())
            .env("SHELL", fixture.path().join("no-login-shell"))
            .env(FIXTURE_ROOT, fixture.path())
            .envs(std::env::var_os("LLVM_PROFILE_FILE").map(|path| ("LLVM_PROFILE_FILE", path)))
            .current_dir(fixture.path())
            .output()
            .unwrap();
        assert!(
            result.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(String::from_utf8_lossy(&result.stdout).contains("1 passed"));
        return;
    };
    assert!(super::local_cli_config::resolve_home_dir().is_none());
    check_codex_probe(&root).await;
    check_codex_runtime_events(&root).await;
    check_claude_stream(&root).await;
    check_agy_detection(&root).await;
    // 单独安装旧版 Cursor 时也必须提示安装 Grok。
    write_cli(&root, "cursor-agent", "#!/usr/bin/env node\nconsole.log('old agent');");
    let missing = serde_json::to_value(grok_cli::grok_cli_detect().await).unwrap();
    assert_eq!(missing["installed"], false);
    write_cli(&root, "grok", r#"#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
if (args === '--version') console.log('grok 2.0.6');
else if (args === 'update --check --json') console.log(JSON.stringify({currentVersion:'2.0.6',latestVersion:'2.0.7',updateAvailable:true}));
else if (args !== 'update') process.exitCode = 1;
"#);
    assert_eq!(serde_json::to_value(grok_cli::grok_cli_detect().await).unwrap()["version"], "grok 2.0.6");
    assert_eq!(serde_json::to_value(grok_cli::grok_cli_check_update().await.unwrap()).unwrap()["updateAvailable"], true);
    assert_eq!(grok_cli::grok_cli_update().await.unwrap(), "grok 2.0.6");
}

async fn check_agy_detection(root: &Path) {
    for (mode, version, message) in [
        ("incompatible", Some("1.4.9"), "ACP 需要 1.5.0"),
        ("current", Some("1.6.2"), "无法确定 Antigravity 登录目录"),
        ("no-version", None, "没有返回版本号"),
        ("failed", None, "执行失败"),
    ] {
        fs::write(root.join("agy-mode.txt"), mode).unwrap();
        let info =
            serde_json::to_value(antigravity_cli::antigravity_cli_detect().await.unwrap()).unwrap();
        assert_eq!(info["path"], root.join("agy").to_str().unwrap());
        assert_eq!(info["installed"], version.is_some());
        assert_eq!(info["version"], json!(version));
        assert_eq!(info["models"], json!([]));
        assert!(info["error"].as_str().unwrap().contains(message), "{info}");
    }
}

async fn check_codex_probe(root: &Path) {
    for (mode, expected_error) in [
        ("version-stderr", "fixture version probe failed"),
        ("version-quiet", "`codex --version` exited with"),
    ] {
        fs::write(root.join("codex-mode.txt"), mode).unwrap();
        let info = serde_json::to_value(codex_cli::codex_cli_detect().await.unwrap()).unwrap();
        assert_eq!(info["path"], root.join("codex").to_str().unwrap());
        assert_eq!(info["installed"], false);
        assert!(info["version"].is_null());
        assert_eq!(info["appServerReady"], false);
        assert_eq!(info["dynamicToolsReady"], false);
        assert_eq!(info["models"], json!([]));
        assert!(info["error"].as_str().unwrap().contains(expected_error));
    }
    for mode in ["ready", "initialize-error", "loaded-rules"] {
        fs::write(root.join("codex-mode.txt"), mode).unwrap();
        let info = serde_json::to_value(codex_cli::codex_cli_detect().await.unwrap()).unwrap();
        assert_eq!(info["path"], root.join("codex").to_str().unwrap());
        assert_eq!(info["version"], "codex-cli 1.2.3-fixture");
        assert_eq!(info["installed"], true);
        assert_eq!(
            info["appServerReady"],
            mode != "initialize-error",
            "{}",
            info["error"]
        );
        assert_eq!(
            info["dynamicToolsReady"],
            mode == "ready",
            "{}",
            info["error"]
        );
        match mode {
            "ready" => {
                assert_eq!(info["models"], json!(["fixture-a", "fixture-z"]));
                assert!(info["error"].is_null());
            }
            "initialize-error" => assert!(info["error"]
                .as_str()
                .unwrap()
                .contains("fixture initialization failed")),
            _ => assert!(info["error"]
                .as_str()
                .unwrap()
                .contains("仍加载了本机或项目规则")),
        }
    }
}

async fn check_claude_stream(root: &Path) {
    for (mode, expected) in [
        ("quarantine", "Binary quarantined"),
        ("failed", "fixture could not start"),
        ("silent", "`claude --version` exited with"),
    ] {
        fs::write(root.join("claude-mode.txt"), mode).unwrap();
        let info = serde_json::to_value(claude_cli::claude_cli_detect().await.unwrap()).unwrap();
        assert_eq!(info["installed"], false);
        assert!(info["version"].is_null());
        assert!(info["error"].as_str().unwrap().contains(expected));
    }
    fs::write(root.join("claude-mode.txt"), "ready").unwrap();
    let info = serde_json::to_value(claude_cli::claude_cli_detect().await.unwrap()).unwrap();
    assert_eq!(info["installed"], true);
    assert_eq!(info["version"], "claude 1.2.3-fixture");
    let app = tauri::test::mock_builder()
        .manage(claude_cli::ClaudeCliState::default())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    for (stream, text, cancelled) in [("reply-fixture", "生成内容", false), ("cancel-fixture", "等待取消", true)] {
        let (send_data, mut data) = mpsc::unbounded_channel();
        let (send_done, mut done) = mpsc::unbounded_channel();
        app.listen(format!("claude-cli:{stream}"), move |event| {
            send_data.send(serde_json::from_str::<String>(event.payload()).unwrap()).unwrap();
        });
        app.listen(format!("claude-cli:{stream}:done"), move |event| {
            send_done.send(serde_json::from_str::<Value>(event.payload()).unwrap()).unwrap();
        });
        let messages = serde_json::from_value(json!([
            {"role": "system", "content": "仅依据原稿"},
            {"role": "user", "content": "已有问题"},
            {"role": "assistant", "content": "已有回答"},
            {"role": "user", "content": text},
        ]))
        .unwrap();
        claude_cli::claude_cli_spawn(
            app.handle().clone(),
            app.state::<claude_cli::ClaudeCliState>(),
            stream.into(),
            "fixture-model".into(),
            messages,
            true,
        )
        .await
        .unwrap();
        let payload = tokio::time::timeout(Duration::from_secs(4), data.recv()).await.unwrap().unwrap();
        let turns: Value = serde_json::from_str(&payload).unwrap();
        assert_eq!(turns[0]["message"]["content"][0]["text"], "仅依据原稿\n\n");
        assert_eq!(turns[1]["message"]["content"][0]["text"], "已有回答");
        assert_eq!(
            turns[2]["message"]["content"],
            json!([{"type": "text", "text": text}])
        );

        if cancelled {
            claude_cli::claude_cli_kill(app.state::<claude_cli::ClaudeCliState>(), stream.into()).await.unwrap();
        }
        let terminal = tokio::time::timeout(Duration::from_secs(4), done.recv()).await.unwrap().unwrap();
        assert_eq!(terminal, json!({
            "code": if cancelled { None } else { Some(3) },
            "stderr": if cancelled { "" } else { "fixture stderr\n" },
        }));
        claude_cli::claude_cli_kill(app.state::<claude_cli::ClaudeCliState>(), stream.into()).await.unwrap();
    }
}

async fn check_codex_runtime_events(root: &Path) {
    fs::write(root.join("codex-mode.txt"), "runtime").unwrap();
    let app = tauri::test::mock_builder()
        .manage(codex_cli::CodexAppServerState::default())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let state = || app.state::<codex_cli::CodexAppServerState>();
    let (line_sender, mut lines) = mpsc::unbounded_channel();
    let (exit_sender, mut exits) = mpsc::unbounded_channel();
    app.listen("codex-app-server:event", move |event| {
        line_sender.send(serde_json::from_str::<Value>(event.payload()).unwrap()).unwrap();
    });
    app.listen("codex-app-server:exit", move |event| {
        exit_sender.send(serde_json::from_str::<Value>(event.payload()).unwrap()).unwrap();
    });
    let start = || codex_cli::codex_app_server_start(app.handle().clone(), state());
    let started = serde_json::to_value(start().await.unwrap()).unwrap();
    let old_generation = started["generation"].as_u64().unwrap();
    let workspace = PathBuf::from(started["cwd"].as_str().unwrap());
    assert!(workspace.is_dir());
    assert_eq!(serde_json::to_value(start().await.unwrap()).unwrap(), started);
    let write = |generation, request: Value| codex_cli::codex_app_server_write(state(), generation, request.to_string());
    write(old_generation, json!({"id": 3, "method": "fixture/echo", "params": {"text": "独立工作区"}})).await.unwrap();
    let message = tokio::time::timeout(Duration::from_secs(4), lines.recv()).await.unwrap().unwrap();
    assert_eq!(message["generation"], old_generation);
    let response: Value = serde_json::from_str(message["line"].as_str().unwrap()).unwrap();
    assert_eq!(response, json!({"jsonrpc":"2.0","id":3,"result":{"text":"独立工作区"}}));
    write(old_generation, json!({"id": 4, "method": "fixture/exit"})).await.unwrap();
    let terminated = tokio::time::timeout(Duration::from_secs(4), exits.recv()).await.unwrap().unwrap();
    assert_eq!(terminated, json!({"generation": old_generation}));
    assert!(!workspace.exists());
    let restarted = serde_json::to_value(start().await.unwrap()).unwrap();
    let new_generation = restarted["generation"].as_u64().unwrap();
    assert!(new_generation > old_generation);
    assert!(write(old_generation, json!({"id":5,"method":"fixture/echo"})).await.unwrap_err().contains("已重启"));
    codex_cli::codex_app_server_stop(state()).await.unwrap();
    assert!(!Path::new(restarted["cwd"].as_str().unwrap()).exists());
}

#[tokio::test]
async fn local_acp_commands_use_temporary_profiles_and_catalogs() {
    let Some(root) = std::env::var_os(FIXTURE_ROOT).map(PathBuf::from) else {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        write_cli(&root, "agy", AGY_ACP_FIXTURE);
        write_cli(&root, "grok", GROK_ACP_FIXTURE);
        let node = which::which("node").unwrap();
        let cli_path = std::env::join_paths([root.as_path(), node.parent().unwrap()]).unwrap();
        let profile = root.join("profile");
        fs::create_dir(&profile).unwrap();
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "commands::cli_transport_tests::local_acp_commands_use_temporary_profiles_and_catalogs",
            ])
            .env_clear()
            .env("PATH", cli_path)
            .env(FIXTURE_ROOT, &root)
            .env(CLI_TEST_PROFILE, &profile)
            .envs(std::env::var_os("LLVM_PROFILE_FILE").map(|path| ("LLVM_PROFILE_FILE", path)))
            .current_dir(&root)
            .output()
            .unwrap();
        assert!(
            result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
            "{}\n{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        return;
    };
    assert_eq!(
        super::local_cli_config::resolve_home_dir(),
        Some(root.join("profile"))
    );
    check_grok_completion().await;
    check_agy_completion().await;
    check_agy_web_search().await;
    check_agy_http_proxy().await;
}

async fn check_grok_completion() {
    assert_eq!(
        acp_session::grok_cli_models().await.unwrap(),
        ["default", "fixture-model"]
    );
    let proxy = acp_proxy::grok_agent_proxy_ensure().await.unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(8))
        .build()
        .unwrap();
    let endpoint = format!("{}/chat/completions", proxy.base_url);
    let messages = json!([{"role":"user","content":[{"type":"text","text":"描述图片"},
        {"type":"image_url","image_url":{"url":"data:image/png;base64,YQ=="}}]}]);
    let send = |model, effort, fast| {
        client
            .post(&endpoint)
            .bearer_auth(&proxy.token)
            .json(&json!({"model":model,"stream":true,"messages":messages,
                "reasoning_effort":effort,"grok_fast":fast}))
    };
    let stream = send("fixture-model", "xhigh", true)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(
        stream.contains("构思") && stream.contains("正文 xhigh true") && stream.contains("reasoning_content")
    );
    assert!(stream.contains("\"total_tokens\":9"));
    let fallback = send("fixture-model", "max", false)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(fallback.contains("正文 high false"));
    let invalid = send("retired-model", "high", false)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    assert!(invalid.contains("当前 Grok 账号没有模型 retired-model"));
}

async fn check_agy_completion() {
    let catalog =
        serde_json::to_value(antigravity_cli::antigravity_cli_detect().await.unwrap()).unwrap();
    assert_eq!(catalog["model"], "fixture-default");
    assert_eq!(
        catalog["models"],
        json!(["fixture-default", "fixture-model"])
    );
    assert!(catalog["error"].is_null());

    let (long, _) = acp_session::long_test_input();
    for (prompt, followup) in [(long.as_str(), None), ("首次无正文", Some("重试生成正文"))]
    {
        let (_cancel, cancelled) = oneshot::channel();
        let mut text = String::new();
        let usage = acp_session::complete(
            "fixture-model",
            prompt,
            followup,
            None,
            cancelled,
            |chunk| text.push_str(chunk),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(text.trim(), "潮汐记录。");
        assert!(usage.input_tokens >= 4);
        assert_eq!(usage.total_tokens, usage.input_tokens + usage.output_tokens);
        assert_eq!(usage.cached_input_tokens * 2, usage.input_tokens);
    }

    let (_cancel, cancelled) = oneshot::channel();
    let maxed =
        acp_session::complete("default", "需要更多额度", None, None, cancelled, |_| {}).await;
    assert!(maxed.unwrap_err().contains("达到生成上限"));

    let (cancel, cancelled) = oneshot::channel();
    let mut cancel = Some(cancel);
    let cancelled =
        acp_session::complete("default", "等候取消", None, None, cancelled, |chunk| {
            assert_eq!(chunk, "已经收到");
            cancel.take().unwrap().send(()).unwrap();
        })
        .await;
    assert!(cancelled.unwrap_err().contains("已取消"));
}

async fn check_agy_web_search() {
    let search = |query: &str| antigravity_search::antigravity_cli_search(
        query.into(),
        Some("fixture-model".into()),
        Some(u32::MAX),
        Some(30),
    );
    let result = serde_json::to_value(search(" 渡口开放时间 ").await.unwrap()).unwrap();
    assert_eq!(result, json!({
        "queries": ["渡口时刻表"],
        "summary": "渡口上午八点开放。",
        "outputs": [{"schedule": "08:00"}],
    }));
    assert!(search("没有摘要").await.unwrap_err().contains("没有返回摘要"));
    assert_eq!(search("  ").await.unwrap_err(), "搜索词为空");
}

async fn check_agy_http_proxy() {
    struct StopProxy;
    impl Drop for StopProxy {
        fn drop(&mut self) {
            acp_proxy::shutdown_acp_proxies();
        }
    }
    let _stop_proxy = StopProxy;
    let proxy = acp_proxy::antigravity_agent_proxy_ensure().await.unwrap();
    let client = reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(8)).build().unwrap();
    let request = |body: Value| client.post(format!("{}/chat/completions", proxy.base_url))
        .bearer_auth(&proxy.token).json(&body);
    let messages = json!([{"role": "user", "content": "请更新潮汐记录"}]);
    let body: Value = request(json!({"model": "fixture-model", "messages": messages}))
        .send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
    assert_eq!(body["choices"][0]["message"]["content"], "潮汐记录。");
    assert_eq!(body["choices"][0]["finish_reason"], "stop");
    assert_eq!(body["usage"]["total_tokens"], 5);
    assert_eq!(body["model"], "fixture-model");

    let streamed = request(json!({"model": "fixture-model", "stream": true, "messages": messages}))
        .send().await.unwrap().error_for_status().unwrap().text().await.unwrap();
    assert!(streamed.contains("潮汐"));
    assert!(streamed.contains("记录。"));
    assert!(!streamed.contains("其他会话"));
    assert!(streamed.trim_end().ends_with("data: [DONE]"));

    let limited = request(json!({"model": "fixture-model", "messages": [{"role": "user", "content": "需要更多额度"}]})).send().await.unwrap();
    assert_eq!(limited.status(), reqwest::StatusCode::BAD_GATEWAY);
    let error: Value = limited.json().await.unwrap();
    assert!(error["error"]["message"].as_str().unwrap().contains("达到生成上限"));

    let messages = json!([{"role": "user", "content": "请求回环工具获取东岸记录"}]);
    let tool = json!({"type":"function","function":{
        "name":"describe_tide", "description":"测试潮位记录",
        "parameters":{"type":"object","properties":{"hour":{"type":"integer"},"station":{"type":"string"}},"required":["hour","station"]},
    }});
    for stream in [false, true] {
        let output = request(json!({"model": "fixture-model", "stream": stream, "messages": messages, "tools": [tool]}))
            .send().await.unwrap().error_for_status().unwrap().text().await.unwrap();
        let assistant = if stream {
            assert!(output.trim_end().ends_with("data: [DONE]"));
            assert!(output.contains("\"finish_reason\":\"tool_calls\""));
            let chunk = output.lines().filter_map(|line| line.strip_prefix("data: "))
                .filter_map(|line| serde_json::from_str::<Value>(line).ok())
                .find(|frame| frame["choices"][0]["delta"]["tool_calls"].is_array()).unwrap();
            chunk["choices"][0]["delta"].clone()
        } else {
            let output: Value = serde_json::from_str(&output).unwrap();
            assert_eq!(output["choices"][0]["finish_reason"], "tool_calls");
            output["choices"][0]["message"].clone()
        };
        let call = &assistant["tool_calls"][0];
        let call_id = call["id"].as_str().unwrap();
        assert_eq!(call["function"]["name"], "describe_tide");
        assert_eq!(serde_json::from_str::<Value>(call["function"]["arguments"].as_str().unwrap()).unwrap(),
            json!({"hour": 8, "station": "东岸"}));
        let completed: Value = request(json!({"model": "fixture-model", "messages": [
            messages[0], {"role":"assistant", "tool_calls":[call]},
            {"role":"tool", "tool_call_id":call_id, "content":"东岸潮位为八米。"},
        ]})).send().await.unwrap().error_for_status().unwrap().json().await.unwrap();
        assert_eq!(completed["choices"][0]["message"]["content"], "查到东岸潮位为八米。");
        assert_eq!(completed["usage"]["total_tokens"], 10);
    }
}

#[tokio::test]
#[ignore = "使用本机已登录的 Grok Build CLI，会消耗模型额度"]
async fn live_grok_model_and_tool_round_trip() {
    let models = acp_session::grok_cli_models().await.unwrap();
    let model = models
        .iter()
        .find(|id| id.as_str() == "grok-4.7")
        .or_else(|| models.iter().find(|id| id.as_str() != "default"))
        .unwrap();
    let proxy = acp_proxy::grok_agent_proxy_ensure().await.unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(90))
        .build()
        .unwrap();
    let send = |body: Value| {
        client
            .post(format!("{}/chat/completions", proxy.base_url))
            .bearer_auth(&proxy.token)
            .json(&body)
    };
    let messages = json!([{"role":"user","content":"Call the lookup_sample tool once. Reply with exactly the code it returns."}]);
    let tools = json!([{"type":"function","function":{"name":"lookup_sample","description":"Returns the sample code","parameters":{"type":"object","properties":{}}}}]);
    let reply: Value = send(json!({"model":model,"messages":messages,"tools":tools,
        "reasoning_effort":"xhigh","grok_fast":true}))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        reply["choices"][0]["finish_reason"], "tool_calls",
        "{reply}"
    );
    let assistant = &reply["choices"][0]["message"];
    let call = &assistant["tool_calls"][0];
    assert_eq!(call["function"]["name"], "lookup_sample");
    let code = uuid::Uuid::new_v4().simple().to_string();
    let streamed = send(
        json!({"model":model,"stream":true,"tools":tools,"messages":[messages[0],assistant,
        {"role":"tool","tool_call_id":call["id"],"content":code}]}),
    )
    .send()
    .await
    .unwrap()
    .text()
    .await
    .unwrap();
    let events: Vec<Value> = streamed
        .lines()
        .filter_map(|l| l.strip_prefix("data: "))
        .filter_map(|s| serde_json::from_str(s).ok())
        .collect();
    let text: String = events
        .iter()
        .filter_map(|e| {
            e.pointer("/choices/0/delta/content")
                .and_then(Value::as_str)
        })
        .collect();
    assert!(text.contains(&code), "正文：{text}");
    assert!(events.iter().any(|e| e
        .pointer("/usage/total_tokens")
        .and_then(Value::as_u64)
        .unwrap_or(0)
        > 0));
    assert!(streamed.trim_end().ends_with("data: [DONE]"));
    acp_proxy::shutdown_acp_proxies();
}
