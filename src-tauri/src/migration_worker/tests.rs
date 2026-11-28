use super::refresh_bundled;
use serde_json::json;
use std::{fs, path::Path};
use tempfile::TempDir;

fn install_test_runtime() -> TempDir {
    let resources = tempfile::tempdir().expect("创建迁移工具测试目录");
    let runtime = resources.path().join("migration/runtime");
    fs::create_dir_all(&runtime).expect("创建迁移运行时目录");
    let node = which::which("node").expect("迁移工作程序测试需要 Node.js");
    let node = node.canonicalize().expect("定位 Node.js 程序");
    let executable = runtime.join(if cfg!(windows) { "node.exe" } else { "node" });
    if fs::hard_link(&node, &executable).is_err() {
        fs::copy(node, executable).expect("安装测试用 Node.js");
    }
    resources
}

fn write_worker(resources: &Path, source: &str) {
    fs::write(resources.join("migration/runtime/run.mjs"), source).expect("写入测试工作程序");
}

#[test]
fn bundled_worker_replaces_generated_outputs_and_removes_retired_volume() {
    let resources = install_test_runtime();
    let project = tempfile::tempdir().expect("创建暂存项目");
    let retrieval = project.path().join(".qmai/retrieval");
    fs::create_dir_all(&retrieval).unwrap();
    let index = retrieval.join("index.md");
    let retired = retrieval.join("volume-001.md");
    let manuscript = project.path().join("chapter.md");
    fs::write(&index, "旧索引").unwrap();
    fs::write(&retired, "退役检索分卷").unwrap();
    fs::write(&manuscript, "原始正文").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&index, fs::Permissions::from_mode(0o640)).unwrap();
    }
    let projection = json!({"files": [
        {"path": ".qmai/retrieval/index.md", "contents": "新索引"},
        {"path": ".qmai/retrieval/volume-002.md", "contents": "新检索分卷"},
        {"path": ".qmai/retrieval/volume-001.md", "contents": null},
        {"path": ".qmai/novel/cognition-state.json", "contents": "{}"},
        {"path": "QM/memory/timeline.md", "contents": "# 新时间线"}
    ]});
    write_worker(
        resources.path(),
        &format!("process.stdout.write(JSON.stringify({projection}));"),
    );

    refresh_bundled(project.path(), resources.path()).unwrap();

    assert_eq!(fs::read_to_string(&index).unwrap(), "新索引");
    assert!(!retired.exists());
    assert_eq!(
        fs::read_to_string(retrieval.join("volume-002.md")).unwrap(),
        "新检索分卷"
    );
    assert_eq!(
        fs::read_to_string(project.path().join(".qmai/novel/cognition-state.json")).unwrap(),
        "{}"
    );
    assert_eq!(
        fs::read_to_string(project.path().join("QM/memory/timeline.md")).unwrap(),
        "# 新时间线"
    );
    assert_eq!(fs::read_to_string(manuscript).unwrap(), "原始正文");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(index).unwrap().permissions().mode() & 0o777,
            0o640
        );
    }
}

#[test]
fn bundled_worker_exposes_distinct_runtime_and_output_errors() {
    let project = tempfile::tempdir().unwrap();
    let missing = tempfile::tempdir().unwrap();
    assert!(refresh_bundled(project.path(), missing.path())
        .unwrap_err()
        .contains("无法定位迁移计算工具"));

    let resources = install_test_runtime();
    write_worker(
        resources.path(),
        "process.stderr.write('测试工作程序失败'); process.exitCode = 2;",
    );
    assert_eq!(
        refresh_bundled(project.path(), resources.path()).unwrap_err(),
        "重建记忆与检索失败：测试工作程序失败"
    );

    write_worker(resources.path(), "process.stdout.write('unreadable');");
    assert!(refresh_bundled(project.path(), resources.path())
        .unwrap_err()
        .contains("无法解析迁移计算结果"));
    assert_eq!(fs::read_dir(project.path()).unwrap().count(), 0);
}

#[test]
fn bundled_worker_rejects_removing_index_and_reports_missing_retired_volume() {
    let resources = install_test_runtime();
    let project = tempfile::tempdir().unwrap();
    for (path, diagnostic) in [
        (".qmai/retrieval/index.md", "迁移工具返回了意外的文件路径"),
        (".qmai/retrieval/volume-003.md", "移除旧检索分卷失败"),
    ] {
        let projection = json!({"files": [{"path": path, "contents": null}]});
        write_worker(
            resources.path(),
            &format!("process.stdout.write(JSON.stringify({projection}));"),
        );

        assert!(refresh_bundled(project.path(), resources.path())
            .unwrap_err()
            .contains(diagnostic));
    }
}

#[test]
fn bundled_worker_does_not_replace_a_file_with_a_generated_directory() {
    let resources = install_test_runtime();
    let project = tempfile::tempdir().unwrap();
    let occupied = project.path().join(".qmai");
    fs::write(&occupied, "现存文件").unwrap();
    write_worker(
        resources.path(),
        r#"process.stdout.write('{"files":[{"path":".qmai/novel/timeline.json","contents":"{}"}]}');"#,
    );

    assert!(refresh_bundled(project.path(), resources.path())
        .unwrap_err()
        .contains("迁移目标不是普通目录"));
    assert_eq!(fs::read_to_string(occupied).unwrap(), "现存文件");
}
