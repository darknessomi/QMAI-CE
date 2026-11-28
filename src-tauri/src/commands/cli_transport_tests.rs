use super::local_cli_config::CLI_TEST_PROFILE;
use super::{antigravity_acp, antigravity_agent, antigravity_cli, antigravity_search, claude_cli, codex_cli, cursor_cli};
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

const CURSOR_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
assert.equal(process.env.CURSOR_API_KEY, undefined);
assert.equal(process.env.CURSOR_AUTH_TOKEN, undefined);
const mode = fs.readFileSync(path.join(__dirname, 'cursor-mode.txt'), 'utf8');
switch (process.argv[2]) {
  case '--version':
    if (mode === 'failed') {
      console.error('fixture is unavailable');
      process.exitCode = 4;
    } else if (mode === 'quiet-error') {
      process.exitCode = 4;
    } else if (mode !== 'silent') {
      console[mode === 'stderr' ? 'error' : 'log']('1.0.1-fixture');
    }
    break;
  case 'about':
    assert.deepEqual(process.argv.slice(2), ['about', '--format', 'json']);
    if (mode === 'failed') console.error('fixture catalog is unavailable');
    else if (mode === 'quiet-error') process.exitCode = 4;
    else console.log('fixture banner\n' + JSON.stringify({
      cliVersion: '1.0.1-fixture', latestStatus: 'update_available', latestVersion: '1.0.2-fixture'
    }));
    break;
  case 'update':
    if (mode === 'failed') {
      console.error('fixture update deferred');
      process.exitCode = 4;
    } else if (mode === 'quiet-error') {
      process.exitCode = 4;
    } else if (mode === 'wait') {
      fs.writeFileSync(path.join(__dirname, 'cursor-update-started'), '');
      const timeout = setTimeout(() => process.exit(4), 4000);
      const waiting = setInterval(() => {
        if (fs.existsSync(path.join(__dirname, 'cursor-update-release'))) {
          clearTimeout(timeout);
          clearInterval(waiting);
          console.log('fixture update finished');
        }
      }, 15);
    } else {
      console.log('fixture update complete');
      console.error('fixture update note');
    }
    break;
  default:
    assert.fail('Unexpected fixture command');
}
"#;

const CURSOR_ACP_FIXTURE: &str = r#"#!/usr/bin/env node
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const args = process.argv.slice(2);
const root = process.env.QMAI_TEST_CLI_PROFILE;
const config = path.join(root, '.cursor-api-proxy', 'qmai-agent');
assert.equal(process.env.CURSOR_CONFIG_DIR, config);
assert.equal(process.env.CURSOR_API_KEY, undefined);
assert.equal(process.env.CURSOR_AUTH_TOKEN, undefined);
assert.equal(JSON.parse(fs.readFileSync(path.join(config, 'cli-config.json'))).disableAutoUpdate, true);
if (args[0] === '--trust') {
  assert.ok(args.includes('--workspace'));
  console.log('trusted fixture workspace');
  process.exit(0);
}
assert.equal(fs.realpathSync(args[1]), process.cwd());
assert.deepEqual(args.slice(2), ['acp', '--mode', 'ask']);
const mode = fs.readFileSync(path.join(__dirname, 'catalog-mode.txt'), 'utf8');
let authenticated = false;
const send = (id, result) => console.log(JSON.stringify({jsonrpc: '2.0', id, result}));
const error = (id, message) => console.log(JSON.stringify({jsonrpc: '2.0', id, error: {message}}));
readline.createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  switch (method) {
    case 'initialize':
      assert.equal(params.protocolVersion, 1);
      console.log('fixture banner\n');
      send(99, {});
      send(String(id), {protocolVersion: 1});
      break;
    case 'authenticate':
      assert.equal(params.methodId, 'cursor_login');
      authenticated = true;
      send(id, {});
      break;
    case 'cursor/list_available_models':
      if (!authenticated) error(id, 'Authentication required');
      else if (mode === 'legacy') error(id, 'Method not found');
      else if (mode === 'unavailable') error(id, 'Fixture catalog unavailable');
      else if (mode === 'empty' || mode === 'invalid') send(id, {models: []});
      else send(id, {models: [
        {value: 'family', name: ' Family ', configOptions: [{id: 'effort', currentValue: 'low', options: [{value: 'low'}, {value: 'high'}]}]},
        {value: '', configOptions: []},
        {value: 'obsolete-shape', configOptions: {}},
      ]});
      break;
    case 'session/new':
      assert.ok(['legacy', 'empty', 'invalid'].includes(mode));
      assert.equal(authenticated, true);
      assert.deepEqual(params.mcpServers, []);
      send(id, {models: {availableModels: mode === 'invalid' ? [] : [{modelId: 'legacy-model'}, {modelId: '  '}, {}]}});
      break;
    default:
      assert.fail('Unexpected Cursor fixture request');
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

#[cfg(target_os = "macos")]
const CURSOR_PROXY_FIXTURE: &str = r#"
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const root = process.env.QMAI_TEST_CLI_PROFILE;
const workspace = path.join(root, '.cursor-api-proxy/qmai-workspace');
const config = path.join(root, '.cursor-api-proxy/qmai-agent');
assert.equal(process.env.CURSOR_BRIDGE_HOST, '127.0.0.1');
assert.equal(process.env.CURSOR_BRIDGE_WORKSPACE, workspace);
assert.equal(process.env.CURSOR_CONFIG_DIR, config);
assert.equal(process.env.CURSOR_BRIDGE_USE_ACP, 'true');
assert.equal(process.env.CURSOR_BRIDGE_MODE, 'ask');
assert.equal(process.env.CURSOR_API_KEY, undefined);
assert.ok(fs.statSync(process.env.CURSOR_AGENT_BIN).isFile());
const calls = path.join(__dirname, 'proxy-starts.txt');
http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/health') {
    response.end('fixture ready');
  } else {
    response.writeHead(404).end();
  }
}).listen(Number(process.env.CURSOR_BRIDGE_PORT), '127.0.0.1', () => {
  fs.appendFileSync(calls, process.pid + '\n');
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
    for response in [
        serde_json::to_value(cursor_cli::cursor_cli_detect().await.unwrap()).unwrap(),
        serde_json::to_value(cursor_cli::cursor_cli_about().await.unwrap()).unwrap(),
        serde_json::to_value(cursor_cli::cursor_cli_update().await.unwrap()).unwrap(),
    ] {
        assert!(response["version"].is_null());
        assert!(response["error"].as_str().unwrap().contains("not found"));
    }
    write_cli(&root, "cursor-agent", CURSOR_FIXTURE);
    check_cursor_update(&root).await;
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

async fn check_cursor_update(root: &Path) {
    for (mode, expected_version) in [
        ("ready", "1.0.1-fixture"),
        ("stderr", "1.0.1-fixture"),
        ("silent", "cursor-agent"),
        ("failed", ""),
        ("quiet-error", ""),
    ] {
        fs::write(root.join("cursor-mode.txt"), mode).unwrap();
        let detected =
            serde_json::to_value(cursor_cli::cursor_cli_detect().await.unwrap()).unwrap();
        assert_eq!(detected["installed"], true);
        assert_eq!(
            detected["path"],
            root.join("cursor-agent").to_str().unwrap()
        );
        let about = serde_json::to_value(cursor_cli::cursor_cli_about().await.unwrap()).unwrap();
        let update = serde_json::to_value(cursor_cli::cursor_cli_update().await.unwrap()).unwrap();
        if mode == "failed" {
            assert!(detected["version"].is_null());
            assert_eq!(detected["error"], "fixture is unavailable");
            assert!(about["version"].is_null());
            assert_eq!(about["error"], "fixture catalog is unavailable");
            assert_eq!(update["ok"], false);
            assert_eq!(update["error"], "fixture update deferred");
        } else if mode == "quiet-error" {
            assert!(detected["error"].as_str().unwrap().contains("exited with"));
            assert!(about["error"].as_str().unwrap().contains("returned no version"));
            assert_eq!(update["ok"], false);
            assert_eq!(update["error"], "`cursor-agent update` failed");
        } else {
            assert_eq!(detected["version"], expected_version);
            assert!(detected["error"].is_null());
            assert_eq!(about["latest_version"], "1.0.2-fixture");
            assert_eq!(about["latest_status"], "update_available");
            assert_eq!(update["ok"], true);
            assert_eq!(update["version"], expected_version);
            assert_eq!(
                update["output"],
                "fixture update complete\nfixture update note"
            );
        }
    }
    fs::write(root.join("cursor-mode.txt"), "wait").unwrap();
    let first = tokio::spawn(cursor_cli::cursor_cli_update());
    tokio::time::timeout(Duration::from_secs(3), async {
        while !root.join("cursor-update-started").exists() {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }).await.unwrap();
    let concurrent = serde_json::to_value(cursor_cli::cursor_cli_update().await.unwrap()).unwrap();
    assert_eq!(concurrent["ok"], false);
    assert_eq!(concurrent["error"], "cursor-agent update is already running");
    fs::write(root.join("cursor-update-release"), "").unwrap();
    let completed = serde_json::to_value(first.await.unwrap().unwrap()).unwrap();
    assert_eq!(completed["ok"], true);
    assert_eq!(completed["output"], "fixture update finished");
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
        write_cli(&root, "cursor-agent", CURSOR_ACP_FIXTURE);
        write_cli(&root, "agy", AGY_ACP_FIXTURE);
        let node = which::which("node").unwrap();
        #[cfg(target_os = "macos")]
        write_cli(
            &root,
            "cursor-api-proxy",
            &format!("#!{}\n{CURSOR_PROXY_FIXTURE}", node.display()),
        );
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
            .env("CURSOR_API_PROXY_BIN", root.join("cursor-api-proxy"))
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
    check_cursor_acp_catalog(&root).await;
    check_agy_completion().await;
    check_agy_web_search().await;
    check_agy_http_proxy().await;
    #[cfg(target_os = "macos")]
    check_cursor_proxy_lifecycle(&root).await;
}

#[cfg(target_os = "macos")]
async fn check_cursor_proxy_lifecycle(root: &Path) {
    let app = tauri::test::mock_builder()
        .manage(cursor_cli::CursorProxyState::default())
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let state = app.state::<cursor_cli::CursorProxyState>();
    let ensure = |force| {
        tokio::time::timeout(
            Duration::from_secs(10),
            cursor_cli::cursor_proxy_ensure(state.clone(), Some(force)),
        )
    };
    let initial = serde_json::to_value(ensure(false).await.unwrap().unwrap()).unwrap();
    assert_eq!(initial["healthy"], true);
    assert_eq!(initial["managed"], true);
    let starts = || fs::read_to_string(root.join("proxy-starts.txt")).unwrap();
    assert_eq!(starts().lines().count(), 1);
    assert_eq!(serde_json::to_value(ensure(false).await.unwrap().unwrap()).unwrap(), initial);
    assert_eq!(starts().lines().count(), 1);
    let restarted = serde_json::to_value(ensure(true).await.unwrap().unwrap()).unwrap();
    assert_eq!(restarted["healthy"], true);
    let launches = starts();
    let pids: Vec<_> = launches.lines().collect();
    assert_eq!(pids.len(), 2);
    assert_ne!(pids[0], pids[1]);
    cursor_cli::cursor_proxy_stop(state.clone()).await.unwrap();
    let status = serde_json::to_value(cursor_cli::cursor_proxy_status(state).await.unwrap()).unwrap();
    assert_eq!(status["managed"], false);
}

async fn check_cursor_acp_catalog(root: &Path) {
    let config = root.join("profile/.cursor-api-proxy/qmai-agent");
    fs::write(root.join("catalog-mode.txt"), "legacy").unwrap();
    let legacy = cursor_cli::cursor_cli_acp_models(Some(true)).await.unwrap();
    assert_eq!(legacy.len(), 1);
    assert_eq!(legacy[0].model_id, "legacy-model");
    assert!(legacy[0].config_options.is_none());
    assert!(config.join(".qmai-workspace-trusted").exists());
    assert!(config.join("qmai-acp-models.json").is_file());
    assert_eq!(
        cursor_cli::cursor_cli_acp_models(None).await.unwrap(),
        legacy
    );
    fs::write(root.join("catalog-mode.txt"), "empty").unwrap();
    assert_eq!(cursor_cli::cursor_cli_acp_models(Some(true)).await.unwrap(), legacy);
    for (mode, error) in [("invalid", "未返回 availableModels"), ("unavailable", "Fixture catalog unavailable")] {
        fs::write(root.join("catalog-mode.txt"), mode).unwrap();
        assert!(cursor_cli::cursor_cli_acp_models(Some(true)).await.unwrap_err().contains(error));
        assert_eq!(cursor_cli::cursor_cli_acp_models(None).await.unwrap(), legacy);
    }

    fs::write(root.join("catalog-mode.txt"), "parameterized").unwrap();
    fs::write(
        config.join("cli-config.json"),
        r#"{"authInfo":{"authId":"fixture"}}"#,
    )
    .unwrap();
    let models = cursor_cli::cursor_cli_acp_models(Some(true)).await.unwrap();
    assert_eq!(models.len(), 1);
    let model = &models[0];
    assert_eq!(model.model_id, "family");
    assert_eq!(model.name, "Family");
    assert_eq!(
        model.config_options.as_ref().unwrap()[0].options[1].value,
        "high"
    );
    assert_eq!(
        cursor_cli::cursor_cli_acp_models(None).await.unwrap(),
        models
    );

    cursor_cli::cursor_cli_apply_acp_model(
        model.model_id.clone(),
        Some(false),
        Some("high".into()),
        Some("family-high".into()),
    )
    .await
    .unwrap();
    let settings: Value =
        serde_json::from_slice(&fs::read(config.join("cli-config.json")).unwrap()).unwrap();
    assert_eq!(
        settings["selectedModel"],
        json!({
            "modelId": "family",
            "parameters": [{"id": "effort", "value": "high"}, {"id": "fast", "value": "false"}],
        })
    );
    assert_eq!(
        fs::read_to_string(config.join("qmai-acp-model")).unwrap(),
        "family-high"
    );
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

    let (long, _) = antigravity_acp::long_test_input();
    for (prompt, followup) in [(long.as_str(), None), ("首次无正文", Some("重试生成正文"))]
    {
        let (_cancel, cancelled) = oneshot::channel();
        let mut text = String::new();
        let usage = antigravity_acp::complete(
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
        antigravity_acp::complete("default", "需要更多额度", None, None, cancelled, |_| {}).await;
    assert!(maxed.unwrap_err().contains("达到生成上限"));

    let (cancel, cancelled) = oneshot::channel();
    let mut cancel = Some(cancel);
    let cancelled =
        antigravity_acp::complete("default", "等候取消", None, None, cancelled, |chunk| {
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
            antigravity_agent::shutdown_antigravity_agent_proxy();
        }
    }
    let _stop_proxy = StopProxy;
    let proxy = antigravity_agent::antigravity_agent_proxy_ensure().await.unwrap();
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
