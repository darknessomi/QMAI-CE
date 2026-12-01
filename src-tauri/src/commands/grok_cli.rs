//! Grok Build CLI 命令。聊天和模型目录都使用同一个 ACP 会话入口。
use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use serde::Serialize;
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio::time::timeout;

use super::cli_resolver::{child_path_env, find_cli_command};
use super::local_cli_config::apply_local_cli_environment;

static UPDATE: Mutex<()> = Mutex::const_new(());

pub(super) async fn executable() -> Result<PathBuf, String> {
    find_cli_command("grok", &["grok.exe", "grok.cmd"])
        .await
        .map_err(|_| "未找到 Grok Build CLI，请安装后重新检查。".into())
}

pub(super) async fn command(path: &std::path::Path) -> Command {
    let mut cmd = Command::new(path);
    apply_local_cli_environment(&mut cmd);
    if let Some(path) = child_path_env().await {
        cmd.env("PATH", path);
    }
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    cmd.kill_on_drop(true);
    cmd
}

async fn output(path: &std::path::Path, args: &[&str], seconds: u64) -> Result<String, String> {
    let mut cmd = command(path).await;
    let out = timeout(
        Duration::from_secs(seconds),
        cmd.args(args).stdin(Stdio::null()).output(),
    )
    .await
    .map_err(|_| format!("grok {} 超时", args.join(" ")))?
    .map_err(|e| format!("无法运行 grok：{e}"))?;
    if !out.status.success() {
        return Err(format!(
            "grok {} 执行失败：{}",
            args.join(" "),
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

#[derive(Serialize)]
pub struct Detection {
    installed: bool,
    path: Option<PathBuf>,
    version: Option<String>,
    error: Option<String>,
}

#[tauri::command]
pub async fn grok_cli_detect() -> Detection {
    match executable().await {
        Ok(path) => {
            let version = output(&path, &["--version"], 10).await;
            Detection {
                installed: true,
                path: Some(path),
                version: version.as_ref().ok().cloned(),
                error: version.err(),
            }
        }
        Err(error) => Detection {
            installed: false,
            version: None,
            path: None,
            error: Some(error),
        },
    }
}

#[derive(serde::Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheck {
    current_version: String,
    latest_version: String,
    update_available: bool,
}

#[tauri::command]
pub async fn grok_cli_check_update() -> Result<UpdateCheck, String> {
    let json = output(&executable().await?, &["update", "--check", "--json"], 30).await?;
    serde_json::from_str(&json).map_err(|_| "Grok Build CLI 返回了无法识别的版本信息。".into())
}

#[tauri::command]
pub async fn grok_cli_update() -> Result<String, String> {
    let _guard = UPDATE.try_lock().map_err(|_| "已有更新在进行。")?;
    output(&executable().await?, &["update"], 600).await?;
    output(&executable().await?, &["--version"], 10).await
}
