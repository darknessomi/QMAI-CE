use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value};
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_store::StoreExt;

use crate::atomic_file::write_bytes_atomically;

pub const PRIMARY_FILE_NAME: &str = "app-state.json";
pub const BAK_FILE_NAME: &str = "app-state.json.bak";
pub(crate) const LEGACY_IMAGE_CAPTION_KEY: &str = "multimodalConfig";

const LEGACY_RETRIEVAL_KEYS: [&str; 3] = ["embeddingConfig", "rerankConfig", "projectRerankConfigs"];
// 同步桌面各窗口的延迟写盘、退出前保存和手动清理。
static LIVE_STATE_WRITE: Mutex<()> = Mutex::new(());

const SUBSTANTIVE_KEYS: &[&str] = &[
    "llmConfig",
    "providerConfigs",
    "recentProjects",
    "lastProject",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RecoverAction {
    Unchanged,
    RefreshedBak,
    RestoredFromBak,
    Quarantined,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecoverReport {
    pub action: RecoverAction,
    pub message: String,
}

enum Classified {
    Missing,
    Unusable,
    Object { value: Value, has_substance: bool },
}

pub(crate) fn value_has_substance(value: &Value) -> bool {
    let Some(object) = value.as_object() else {
        return false;
    };
    SUBSTANTIVE_KEYS.iter().any(|key| match object.get(*key) {
        None | Some(Value::Null) => false,
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Object(nested)) => !nested.is_empty(),
        Some(_) => true,
    })
}

fn classify(path: &Path) -> Classified {
    if !path.exists() {
        return Classified::Missing;
    }
    let Ok(bytes) = fs::read(path) else {
        return Classified::Unusable;
    };
    if bytes.iter().all(u8::is_ascii_whitespace) {
        return Classified::Unusable;
    }
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(value) if value.is_object() => {
            let has_substance = value_has_substance(&value);
            Classified::Object {
                value,
                has_substance,
            }
        }
        _ => Classified::Unusable,
    }
}

fn object_bytes(value: &Value) -> Result<Vec<u8>, String> {
    serde_json::to_vec_pretty(value).map_err(|error| format!("序列化 app-state 失败: {error}"))
}

fn quarantine_primary(path: &Path) -> Result<(), String> {
    if !path.exists() {
        return Ok(());
    }
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0);
    let dest = path.with_file_name(format!("app-state.json.corrupt-{stamp}"));
    fs::rename(path, &dest)
        .or_else(|_| {
            fs::copy(path, &dest)
                .and_then(|_| fs::remove_file(path))
                .map(|_| ())
        })
        .map_err(|error| {
            format!(
                "隔离损坏的 app-state 失败 '{}' -> '{}': {error}",
                path.display(),
                dest.display()
            )
        })
}

fn write_value(path: &Path, value: &Value) -> Result<(), String> {
    write_bytes_atomically(path, &object_bytes(value)?)
}

pub fn recover_app_state_file(dir: &Path) -> RecoverReport {
    let primary_path = dir.join(PRIMARY_FILE_NAME);
    let bak_path = dir.join(BAK_FILE_NAME);
    let primary = classify(&primary_path);
    let bak = classify(&bak_path);

    let primary_unusable = matches!(primary, Classified::Missing | Classified::Unusable);
    let primary_has_substance = matches!(
        primary,
        Classified::Object {
            has_substance: true,
            ..
        }
    );
    let bak_has_substance = matches!(
        bak,
        Classified::Object {
            has_substance: true,
            ..
        }
    );
    let bak_usable_value = match &bak {
        Classified::Object {
            has_substance: true,
            value,
        } => Some(value.clone()),
        _ => None,
    };

    if (!primary_has_substance && bak_has_substance) || (primary_unusable && bak_has_substance) {
        if let Some(value) = bak_usable_value {
            if let Err(error) = quarantine_primary(&primary_path) {
                return RecoverReport {
                    action: RecoverAction::Unchanged,
                    message: format!("无法隔离损坏的 app-state.json: {error}"),
                };
            }
            return match write_value(&primary_path, &value) {
                Ok(()) => RecoverReport {
                    action: RecoverAction::RestoredFromBak,
                    message: "已从 app-state.json.bak 恢复全局配置".to_string(),
                },
                Err(error) => RecoverReport {
                    action: RecoverAction::Unchanged,
                    message: format!("从 bak 恢复 app-state.json 失败: {error}"),
                },
            };
        }
    }

    if primary_has_substance {
        let bak_needs_refresh = !matches!(
            bak,
            Classified::Object {
                has_substance: true,
                ..
            }
        );
        if bak_needs_refresh {
            if let Classified::Object { value, .. } = primary {
                return match write_value(&bak_path, &value) {
                    Ok(()) => RecoverReport {
                        action: RecoverAction::RefreshedBak,
                        message: "已用当前配置刷新 app-state.json.bak".to_string(),
                    },
                    Err(error) => RecoverReport {
                        action: RecoverAction::Unchanged,
                        message: format!("刷新 app-state.json.bak 失败: {error}"),
                    },
                };
            }
        }
        return RecoverReport {
            action: RecoverAction::Unchanged,
            message: "app-state.json 完好".to_string(),
        };
    }

    if matches!(primary, Classified::Unusable) {
        return match quarantine_primary(&primary_path) {
            Ok(()) => RecoverReport {
                action: RecoverAction::Quarantined,
                message: "已隔离损坏的 app-state.json，未写入空配置".to_string(),
            },
            Err(error) => RecoverReport {
                action: RecoverAction::Unchanged,
                message: format!("隔离损坏的 app-state.json 失败: {error}"),
            },
        };
    }

    RecoverReport {
        action: RecoverAction::Unchanged,
        message: "app-state.json 不存在或尚无实质配置".to_string(),
    }
}

pub fn persist_app_state_object(dir: &Path, value: &Value) -> Result<(), String> {
    if !value.is_object() {
        return Err("app-state 必须是 JSON 对象".to_string());
    }
    let primary_path = dir.join(PRIMARY_FILE_NAME);
    let incoming_has_substance = value_has_substance(value);
    if let Classified::Object {
        has_substance: true,
        ..
    } = classify(&primary_path)
    {
        if !incoming_has_substance {
            eprintln!("[app-state] 拒绝用无实质配置的内容覆盖现有 app-state.json");
            return Err("拒绝用空配置覆盖现有应用配置".to_string());
        }
    }

    let bytes = object_bytes(value)?;
    write_bytes_atomically(&primary_path, &bytes)?;
    if incoming_has_substance {
        write_bytes_atomically(&dir.join(BAK_FILE_NAME), &bytes)?;
    }
    Ok(())
}

fn open_app_state_store<R: Runtime>(
    app: &AppHandle<R>,
) -> Result<std::sync::Arc<tauri_plugin_store::Store<R>>, String> {
    app.store_builder(PRIMARY_FILE_NAME)
        .disable_auto_save()
        .build()
        .map_err(|error| format!("无法打开应用状态存储: {error}"))
}

pub fn persist_plugin_store<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    let _write = LIVE_STATE_WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取 app_data_dir: {error}"))?;
    let path = dir.join(PRIMARY_FILE_NAME);
    let store = open_app_state_store(app)?;
    let mut map = Map::new();
    for (key, value) in store.entries() {
        map.insert(key, value);
    }
    persist_app_state_object(&dir, &Value::Object(map))?;
    Ok(path)
}

/// Flush plugin-store memory to disk before the process dies.
/// Debounced frontend writes can otherwise be lost on window destroy.
pub fn persist_app_state_before_exit<R: Runtime>(app: &AppHandle<R>) {
    if let Err(error) = persist_plugin_store(app) {
        eprintln!("[app-state] 退出前持久化失败: {error}");
    }
}

pub fn prepare_app_state_store<R: Runtime>(app: &AppHandle<R>) {
    let Ok(dir) = app.path().app_data_dir() else {
        eprintln!("[app-state] could not resolve app_data_dir");
        return;
    };
    let report = recover_app_state_file(&dir);
    eprintln!("[app-state] {}", report.message);
    for name in [BAK_FILE_NAME, PRIMARY_FILE_NAME] {
        if let Err(error) = scrub_legacy_file(&dir.join(name), &[LEGACY_IMAGE_CAPTION_KEY]) {
            eprintln!("[app-state] 清理 {name} 中的旧图片描述配置失败：{error}");
        }
    }
    if let Err(error) = open_app_state_store(app) {
        eprintln!("[app-state] 打开存储失败: {error}");
    }
}

#[tauri::command]
pub async fn write_app_state_atomic<R: Runtime>(
    app: AppHandle<R>,
    entries: Value,
) -> Result<(), String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("无法获取 app_data_dir: {error}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let _write = LIVE_STATE_WRITE.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = entries;
        if let Some(map) = entries.as_object_mut() {
            if LEGACY_RETRIEVAL_KEYS.iter().any(|key| map.contains_key(*key)) {
                let store = open_app_state_store(&app)?;
                // 延迟保存的快照可能在用户确认清理之前就已生成。
                map.retain(|key, _| !LEGACY_RETRIEVAL_KEYS.contains(&key.as_str()) || store.has(key));
            }
        }
        persist_app_state_object(&dir, &entries)
    })
        .await
        .map_err(|error| format!("write_app_state_atomic join error: {error}"))?
}

fn scrub_legacy_file(path: &Path, keys: &[&str]) -> Result<bool, String> {
    use std::io::Write;
    let meta = match fs::symlink_metadata(path) {
        Ok(value) => value,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(format!("无法检查应用配置：{e}")),
    };
    if !meta.is_file() {
        return Err("应用配置文件类型异常".into());
    }
    let bytes = fs::read(path).map_err(|e| format!("无法读取应用配置：{e}"))?;
    let mut entries: Map<String, Value> = serde_json::from_slice(&bytes)
        .map_err(|_| "应用配置格式异常，已保留原文件".to_string())?;
    let before = entries.len();
    for &key in keys {
        entries.remove(key);
    }
    if entries.len() == before {
        return Ok(false);
    }
    let parent = path.parent().ok_or("无法定位应用配置目录")?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)
        .map_err(|e| format!("无法创建临时配置文件：{e}"))?;
    temp.write_all(&object_bytes(&Value::Object(entries))?)
        .and_then(|_| temp.as_file().set_permissions(meta.permissions()))
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| format!("无法保存清理后的配置：{e}"))?;
    temp.persist(path).map_err(|e| format!("无法替换应用配置：{e}"))?;
    Ok(true)
}

#[tauri::command]
pub async fn clear_legacy_retrieval_credentials<R: Runtime>(
    app: AppHandle<R>,
) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let _write = LIVE_STATE_WRITE.lock().unwrap_or_else(|e| e.into_inner());
        let dir = app.path().app_data_dir().map_err(|_| "无法定位应用配置目录")?;
        let store = open_app_state_store(&app)?;
        let mut changed = false;
        // 先清恢复副本，再清主文件；重试时只处理剩余项。
        for name in [BAK_FILE_NAME, PRIMARY_FILE_NAME] {
            changed |= scrub_legacy_file(&dir.join(name), &LEGACY_RETRIEVAL_KEYS)
                .map_err(|e| format!("清理 {name} 失败：{e}。可重试。"))?;
        }
        for key in LEGACY_RETRIEVAL_KEYS {
            changed |= store.delete(key);
        }
        Ok(changed)
    })
    .await
    .map_err(|_| "清理旧模型凭据的任务异常终止".to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::atomic_file::write_bytes_atomically_with_replace;
    use serde_json::json;
    use tauri::test;
    use tauri::utils::config::AppDirectoriesOverride;

    #[tokio::test]
    async fn cleanup_keeps_primary_untouched_if_backup_cannot_be_opened_and_can_retry() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let mut context = test::mock_context(test::noop_assets());
        context.config_mut().app.app_directories_override =
            Some(AppDirectoriesOverride::Root(dir.to_path_buf()));
        let app = test::mock_builder()
            .plugin(tauri_plugin_store::Builder::new().build())
            .build(context).unwrap();
        let entries = json!({"embeddingConfig":{"model":"old"},"llmConfig":{"model":"active"}}).to_string();
        let primary = dir.join(PRIMARY_FILE_NAME);
        let backup = dir.join(BAK_FILE_NAME);
        fs::write(&primary, &entries).unwrap();
        fs::write(&backup, "malformed archive").unwrap();

        let error = clear_legacy_retrieval_credentials(app.handle().clone()).await.unwrap_err();
        assert!(error.contains(BAK_FILE_NAME) && error.contains("可重试"), "{error}");
        assert_eq!(fs::read_to_string(&primary).unwrap(), entries);
        assert_eq!(fs::read_to_string(&backup).unwrap(), "malformed archive");

        fs::write(&backup, &entries).unwrap();
        assert!(clear_legacy_retrieval_credentials(app.handle().clone()).await.unwrap());
        for path in [&primary, &backup] {
            let cleaned: Value = serde_json::from_slice(&fs::read(path).unwrap()).unwrap();
            assert_eq!(cleaned, json!({"llmConfig":{"model":"active"}}));
        }
        assert!(!clear_legacy_retrieval_credentials(app.handle().clone()).await.unwrap());
    }

    #[tokio::test]
    async fn desktop_state_cleanup_rejects_delayed_copies_of_retired_configuration() {
        let fixture = tempfile::tempdir().unwrap();
        let directory = fixture.path();
        let mut context = test::mock_context(test::noop_assets());
        context.config_mut().app.app_directories_override =
            Some(AppDirectoriesOverride::Root(directory.to_path_buf()));
        let app = test::mock_builder()
            .plugin(tauri_plugin_store::Builder::new().build())
            .build(context)
            .unwrap();
        let app = app.handle();
        assert_eq!(app.path().app_data_dir().unwrap(), directory);

        let captured = json!({
            "multimodalConfig": {"model": "obsolete-caption"},
            "rerankConfig": {"model": "obsolete-reranker"},
            "embeddingConfig": {"model": "obsolete-embedding"},
            "projectRerankConfigs": {"book": {"model": "obsolete-project-reranker"}},
            "llmConfig": {"model": "current-model"},
            "theme": "dark"
        });
        let primary = directory.join(PRIMARY_FILE_NAME);
        let backup = directory.join(BAK_FILE_NAME);
        write_value(&backup, &captured).unwrap();
        fs::write(&primary, "{").unwrap();
        prepare_app_state_store(app);
        let stored = open_app_state_store(app).unwrap();
        assert_eq!(stored.get("theme"), Some(json!("dark")));
        assert!(stored.has("rerankConfig"));
        assert!(!stored.has("multimodalConfig"));
        let read = |file: &Path| serde_json::from_slice::<Value>(&fs::read(file).unwrap()).unwrap();
        assert!(read(&primary).get("multimodalConfig").is_none());
        assert!(read(&backup).get("multimodalConfig").is_none());

        assert!(clear_legacy_retrieval_credentials(app.clone())
            .await
            .unwrap());
        assert!(!clear_legacy_retrieval_credentials(app.clone())
            .await
            .unwrap());
        for retired in LEGACY_RETRIEVAL_KEYS {
            assert!(!stored.has(retired));
        }
        let mut old_snapshot = captured.clone();
        old_snapshot
            .as_object_mut()
            .unwrap()
            .remove("multimodalConfig");
        old_snapshot["theme"] = json!("light");
        write_app_state_atomic(app.clone(), old_snapshot)
            .await
            .unwrap();
        let expected = json!({"llmConfig": {"model": "current-model"}, "theme": "light"});
        assert_eq!(read(&primary), expected);
        assert_eq!(read(&backup), expected);

        stored.set("theme", "green");
        persist_app_state_before_exit(app);
        let expected = json!({"llmConfig": {"model": "current-model"}, "theme": "green"});
        assert_eq!(read(&primary), expected);
        assert_eq!(read(&backup), expected);
    }

    #[test]
    fn scrub_image_caption_settings_preserves_other_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let keep = serde_json::json!({"llmConfig": {"__qmaiEnc": "active"}, "rerankConfig": {"model": "old"}});
        for (name, old_value) in [
            (PRIMARY_FILE_NAME, serde_json::json!({"apiKey": "old"})),
            (BAK_FILE_NAME, serde_json::json!({"__qmaiEnc": "old"})),
        ] {
            let path = dir.path().join(name);
            let mut old = keep.clone();
            old["multimodalConfig"] = old_value;
            write_value(&path, &old).unwrap();
            assert!(scrub_legacy_file(&path, &[LEGACY_IMAGE_CAPTION_KEY]).unwrap());
            assert_eq!(serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(), keep);
        }
    }

    #[test]
    fn scrub_only_retired_keys_without_decrypting_or_replacing_other_settings() {
        let dir = tempfile::tempdir().unwrap();
        for name in [PRIMARY_FILE_NAME, BAK_FILE_NAME] {
            let path = dir.path().join(name);
            let keep = serde_json::json!({"llmConfig":{"__qmaiEnc":"active"}, "other":name});
            let mut old = keep.clone();
            old["embeddingConfig"] = serde_json::json!({"apiKey":"legacy"});
            old["rerankConfig"] = Value::Null;
            old["projectRerankConfigs"] = serde_json::json!({"__qmaiEnc":"unreadable"});
            write_value(&path, &old).unwrap();
            assert!(scrub_legacy_file(&path, &LEGACY_RETRIEVAL_KEYS).unwrap());
            assert_eq!(serde_json::from_slice::<Value>(&fs::read(&path).unwrap()).unwrap(), keep);
            assert!(!scrub_legacy_file(&path, &LEGACY_RETRIEVAL_KEYS).unwrap());
            fs::write(&path, b"broken").unwrap();
            assert!(scrub_legacy_file(&path, &LEGACY_RETRIEVAL_KEYS).is_err());
            assert_eq!(fs::read(&path).unwrap(), b"broken");
        }
    }

    fn unique_test_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qmai_app_state_{name}_{}",
            uuid::Uuid::new_v4()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_raw(dir: &Path, name: &str, contents: &str) {
        fs::write(dir.join(name), contents).unwrap();
    }

    fn read(dir: &Path, name: &str) -> String {
        fs::read_to_string(dir.join(name)).unwrap()
    }

    fn corrupt_names(dir: &Path) -> Vec<String> {
        fs::read_dir(dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().into_owned())
            .filter(|name| name.starts_with("app-state.json.corrupt-"))
            .collect()
    }

    #[test]
    fn new_profiles_do_not_create_placeholder_backups() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        assert_eq!(recover_app_state_file(root).action, RecoverAction::Unchanged);
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        assert!(persist_app_state_object(root, &serde_json::json!(["not an object"])).is_err());
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);

        let defaults = serde_json::json!({"recentProjects": [], "providerConfigs": {}, "lastProject": null});
        persist_app_state_object(root, &defaults).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(root.join(PRIMARY_FILE_NAME)).unwrap()).unwrap(),
            defaults
        );
        assert!(!root.join(BAK_FILE_NAME).exists());
        assert_eq!(recover_app_state_file(root).action, RecoverAction::Unchanged);
    }

    #[test]
    fn recovers_a_missing_primary_without_quarantining_anything() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let backup = r#"{"recentProjects":[{"path":"/book","name":"正文"}]}"#;
        write_raw(root, BAK_FILE_NAME, backup);

        let result = recover_app_state_file(root);
        assert_eq!(result.action, RecoverAction::RestoredFromBak);
        assert_eq!(corrupt_names(root), Vec::<String>::new());
        assert_eq!(read(root, BAK_FILE_NAME), backup);
        let restored: Value = serde_json::from_str(&read(root, PRIMARY_FILE_NAME)).unwrap();
        assert_eq!(restored["recentProjects"][0]["name"], "正文");
    }

    #[test]
    fn recovery_keeps_legacy_nonempty_state_and_quarantines_unreadable_primary() {
        for saved in [json!("/book"), json!(true)] {
            let temp = tempfile::tempdir().unwrap();
            let dir = temp.path();
            let state = json!({"lastProject": saved});
            fs::create_dir(dir.join(PRIMARY_FILE_NAME)).unwrap();
            write_value(&dir.join(BAK_FILE_NAME), &state).unwrap();
            let report = recover_app_state_file(dir);
            assert_eq!(report.action, RecoverAction::RestoredFromBak);
            assert_eq!(serde_json::from_slice::<Value>(&fs::read(dir.join(PRIMARY_FILE_NAME)).unwrap()).unwrap(), state);
            let quarantined = corrupt_names(dir);
            assert_eq!(quarantined.len(), 1);
            assert!(dir.join(&quarantined[0]).is_dir());
        }
    }

    #[test]
    fn healthy_primary_and_backup_remain_untouched_after_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let primary = r#"{"llmConfig":{"model":"new"}}"#;
        let backup = r#"{"llmConfig":{"model":"old"}}"#;
        write_raw(root, PRIMARY_FILE_NAME, primary);
        write_raw(root, BAK_FILE_NAME, backup);

        assert_eq!(recover_app_state_file(root).action, RecoverAction::Unchanged);
        assert_eq!(read(root, PRIMARY_FILE_NAME), primary);
        assert_eq!(read(root, BAK_FILE_NAME), backup);
    }

    #[test]
    fn backup_refresh_failure_keeps_valid_primary_and_diagnoses_error() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let primary = r#"{"llmConfig":{"model":"kept"}}"#;
        write_raw(root, PRIMARY_FILE_NAME, primary);
        fs::create_dir(root.join(BAK_FILE_NAME)).unwrap();

        let report = recover_app_state_file(root);
        assert_eq!(report.action, RecoverAction::Unchanged);
        assert!(report.message.contains("刷新 app-state.json.bak 失败"));
        assert_eq!(read(root, PRIMARY_FILE_NAME), primary);
        assert!(root.join(BAK_FILE_NAME).is_dir());
    }

    #[test]
    fn restores_truncated_primary_from_bak() {
        let dir = unique_test_dir("truncated");
        write_raw(&dir, PRIMARY_FILE_NAME, r#"{"llmConfig":{"model":""#);
        write_raw(
            &dir,
            BAK_FILE_NAME,
            r#"{"llmConfig":{"model":"kept"},"recentProjects":[{"path":"/novel"}]}"#,
        );

        let report = recover_app_state_file(&dir);
        assert_eq!(report.action, RecoverAction::RestoredFromBak);
        let restored: Value = serde_json::from_str(&read(&dir, PRIMARY_FILE_NAME)).unwrap();
        assert_eq!(restored["llmConfig"]["model"], "kept");
        assert_eq!(corrupt_names(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restores_when_primary_lost_substantive_keys() {
        let dir = unique_test_dir("shrink");
        write_raw(
            &dir,
            PRIMARY_FILE_NAME,
            r#"{"analytics_device_uuid":"abc"}"#,
        );
        write_raw(
            &dir,
            BAK_FILE_NAME,
            r#"{"llmConfig":{"provider":"openai","model":"gpt"},"providerConfigs":{"openai":{}}}"#,
        );

        let report = recover_app_state_file(&dir);
        assert_eq!(report.action, RecoverAction::RestoredFromBak);
        let restored: Value = serde_json::from_str(&read(&dir, PRIMARY_FILE_NAME)).unwrap();
        assert!(restored.get("llmConfig").is_some());
        assert!(restored.get("analytics_device_uuid").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn quarantines_unusable_primary_without_writing_empty_json() {
        let dir = unique_test_dir("quarantine");
        write_raw(&dir, PRIMARY_FILE_NAME, "{not-json");

        let report = recover_app_state_file(&dir);
        assert_eq!(report.action, RecoverAction::Quarantined);
        assert!(!dir.join(PRIMARY_FILE_NAME).exists());
        assert_eq!(corrupt_names(&dir).len(), 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refreshes_missing_bak_from_healthy_primary() {
        let dir = unique_test_dir("bak");
        write_raw(
            &dir,
            PRIMARY_FILE_NAME,
            r#"{"lastProject":{"path":"/novel","name":"n"}}"#,
        );

        let report = recover_app_state_file(&dir);
        assert_eq!(report.action, RecoverAction::RefreshedBak);
        let bak: Value = serde_json::from_str(&read(&dir, BAK_FILE_NAME)).unwrap();
        assert_eq!(bak["lastProject"]["path"], "/novel");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn refuses_to_overwrite_substantive_state_with_empty_payload() {
        let dir = unique_test_dir("refuse");
        write_raw(
            &dir,
            PRIMARY_FILE_NAME,
            r#"{"llmConfig":{"model":"keep"},"recentProjects":[{"path":"/a"}]}"#,
        );

        let error = persist_app_state_object(
            &dir,
            &serde_json::json!({"analytics_device_uuid":"x"}),
        )
        .unwrap_err();
        assert!(error.contains("拒绝"));
        let kept: Value = serde_json::from_str(&read(&dir, PRIMARY_FILE_NAME)).unwrap();
        assert_eq!(kept["llmConfig"]["model"], "keep");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn persist_writes_primary_and_bak() {
        let dir = unique_test_dir("persist");
        persist_app_state_object(
            &dir,
            &serde_json::json!({"providerConfigs":{"openai":{"apiKey":"k"}}}),
        )
        .unwrap();
        let primary: Value = serde_json::from_str(&read(&dir, PRIMARY_FILE_NAME)).unwrap();
        let bak: Value = serde_json::from_str(&read(&dir, BAK_FILE_NAME)).unwrap();
        assert_eq!(primary, bak);
        assert_eq!(primary["providerConfigs"]["openai"]["apiKey"], "k");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failed_atomic_replace_keeps_original_app_state() {
        let dir = unique_test_dir("persist_fail");
        let path = dir.join(PRIMARY_FILE_NAME);
        fs::write(&path, r#"{"llmConfig":{"model":"keep"}}"#).unwrap();
        let result = write_bytes_atomically_with_replace(
            &path,
            br#"{"llmConfig":{"model":"new"}}"#,
            |_temp, _dest| Err("injected".to_string()),
        );
        assert!(result.is_err());
        assert_eq!(
            fs::read_to_string(&path).unwrap(),
            r#"{"llmConfig":{"model":"keep"}}"#
        );
        let _ = fs::remove_dir_all(&dir);
    }
}
