use super::*;
use serde_json::{json, Value};
use std::fs;
use std::process::Command;
use tauri::{test, Manager};

const FIXTURE: &str = "QMAI_PLUGIN_COMMAND_TEST_FIXTURE";

#[tokio::test]
async fn declarative_plugin_commands_round_trip() {
    // The plugin root is process-wide. Give this test its own process so the
    // fixture cannot redirect other tests or reach the installed user plugins.
    let Some(root) = std::env::var_os(FIXTURE).map(PathBuf::from) else {
        let fixture = tempfile::tempdir().unwrap();
        let output = Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "plugins::commands_tests::declarative_plugin_commands_round_trip",
            ])
            .env_clear()
            .env(FIXTURE, fixture.path())
            .env(paths::HOME_ENV, fixture.path().join("plugins"))
            .envs(std::env::var_os("LLVM_PROFILE_FILE").map(|path| ("LLVM_PROFILE_FILE", path)))
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return;
    };
    let plugin_root = root.join("plugins");
    assert_eq!(paths::plugins_root(), plugin_root);
    let source = root.join("source");
    fs::create_dir_all(source.join("content")).unwrap();
    let id = "fixture-ideas";
    let mut manifest: Value = serde_json::from_str(include_str!(
        "../../../samples/plugins/idea-generator/plugin.json"
    ))
    .unwrap();
    manifest["id"] = json!(id);
    manifest["configSchema"]["properties"]["fixtureCredential"] = json!({
        "type": "string", "format": "password", "x-qmai-secret": true
    });
    manifest["contributes"]["hooks"] = json!([
        { "on": "afterLlmResponse", "impl": "prompt", "template": "原样保留末句", "priority": 10 },
        { "on": "afterLlmResponse", "impl": "prompt", "template": "先检查格式", "priority": 0 }
    ]);
    fs::write(
        source.join("plugin.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    fs::write(source.join("content/inspirations.json"), json!({
        "version": 1, "items": [{"id": "harbor", "title": "停航的渡船", "body": "查找新的过河路线。"}],
    }).to_string()).unwrap();

    let app = test::mock_builder()
        .manage(PluginsState::default())
        .build(test::mock_context(test::noop_assets()))
        .unwrap();
    let state = || app.state::<PluginsState>();
    plugins_set_project(state(), Some(source.to_string_lossy().into_owned())).await.unwrap();
    assert_eq!(state().project.get(), Some(source.canonicalize().unwrap()));
    assert!(plugins_set_project(state(), Some(source.join("missing").to_string_lossy().into_owned()))
        .await.unwrap_err().contains("项目路径不存在"));
    assert_eq!(state().project.get(), Some(source.canonicalize().unwrap()));
    plugins_set_project(state(), None).await.unwrap();
    assert_eq!(state().project.get(), None);
    let install = || plugins_install_local(state(), source.to_string_lossy().into_owned());
    let installed = install().await.unwrap();
    assert_eq!(installed.id, id);
    assert!(!installed.enabled);
    assert!(plugins_actions(state()).await.unwrap().is_empty());
    assert!(plugins_content_packs(state()).await.unwrap().is_empty());

    let missing = plugins_config_get(state(), "not-installed".into())
        .await
        .unwrap_err();
    assert!(missing.contains("not-installed"));
    assert_eq!(
        plugins_config_get(state(), id.into()).await.unwrap(),
        json!({})
    );
    assert!(
        plugins_config_set(state(), id.into(), json!({"defaultCount": 99}))
            .await
            .is_err()
    );
    plugins_config_set(
        state(),
        id.into(),
        json!({"defaultCount": 7, "titleStyle": "简洁"}),
    )
    .await
    .unwrap();
    assert!(
        !plugins_config_secret_has(state(), id.into(), "fixtureCredential".into())
            .await
            .unwrap()
    );
    let fixture_text = "temporary-input-for-redaction-test";
    plugins_config_secret_set(
        state(),
        id.into(),
        "fixtureCredential".into(),
        fixture_text.into(),
    )
    .await
    .unwrap();
    assert!(
        plugins_config_secret_has(state(), id.into(), "fixtureCredential".into())
            .await
            .unwrap()
    );
    let config = plugins_config_get(state(), id.into()).await.unwrap();
    assert_eq!(config["defaultCount"], 7);
    assert_eq!(config["titleStyle"], "简洁");
    assert_eq!(config["fixtureCredential"], "");

    plugins_enable(state(), id.into(), vec!["fs:project-read".into()])
        .await
        .unwrap();
    let actions = plugins_actions(state()).await.unwrap();
    assert_eq!(
        actions
            .iter()
            .map(|entry| entry.action["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["generate-protagonist", "generate-tags", "generate-titles"]
    );
    let hooks = plugins_hooks(state()).await.unwrap();
    assert_eq!(hooks.iter().map(|view| view.hook.priority).collect::<Vec<_>>(), [0, 10]);
    assert!(plugins_tools(state()).await.unwrap().is_empty());
    let packs = plugins_content_packs(state()).await.unwrap();
    assert_eq!(packs.len(), 1);
    assert_eq!(packs[0].pack_id, "fixture-ideas/webnovel-hooks");
    assert_eq!(packs[0].count, 1);
    let items = plugins_content_pack_items(state(), packs[0].pack_id.clone())
        .await
        .unwrap();
    let items: Value = serde_json::from_str(&items).unwrap();
    assert_eq!(items[0]["body"], "查找新的过河路线。");
    for missing in ["missing", "fixture-ideas/unknown"] {
        assert!(plugins_content_pack_items(state(), missing.into())
            .await
            .is_err());
    }
    let list = plugins_list(state()).await.unwrap();
    assert_eq!(list.len(), 1);
    assert!(list[0].enabled);
    assert_eq!(list[0].granted_permissions, ["fs:project-read"]);

    plugins_disable(state(), id.into()).await.unwrap();
    assert!(plugins_actions(state()).await.unwrap().is_empty());
    assert!(plugins_hooks(state()).await.unwrap().is_empty());
    assert!(plugins_content_packs(state()).await.unwrap().is_empty());

    let data = paths::plugin_data_dir(&plugin_root, id);
    fs::create_dir_all(&data).unwrap();
    fs::write(data.join("notes.txt"), "插件私有笔记").unwrap();
    plugins_uninstall(state(), id.into(), false).await.unwrap();
    assert!(plugins_list(state()).await.unwrap().is_empty());
    assert!(!paths::plugin_dir(&plugin_root, id).exists());
    assert_eq!(
        fs::read_to_string(data.join("notes.txt")).unwrap(),
        "插件私有笔记"
    );
    install().await.unwrap();
    plugins_uninstall(state(), id.into(), true).await.unwrap();
    assert!(!data.exists());
}
