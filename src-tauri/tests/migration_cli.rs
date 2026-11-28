use serde_json::Value;
use std::fs;
use std::path::Path;
use std::process::{Command, Output};

fn cli(args: &[&str]) -> Output {
    let mut command = Command::new(
        std::env::var_os("QMAI_TEST_MIGRATION_CLI")
            .unwrap_or_else(|| env!("CARGO_BIN_EXE_qmai-migrate").into()),
    );
    command.args(args).output().unwrap()
}

fn write_fixture(root: &Path, relative: &str, text: &str) {
    let path = root.join(relative);
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn report(output: Output) -> Value {
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[test]
fn previews_by_default_then_converts_an_isolated_legacy_book() {
    let fixture = tempfile::tempdir().unwrap();
    let project = fixture.path().join("迁移 CLI 样本");
    let chapter = "---\ntype: chapter\nchapter_number: 1\n---\n# 第一章\n\n渡船停航。\n";
    write_fixture(&project, "wiki/chapters/第1章.md", chapter);
    write_fixture(&project, ".qm/breakpoint.json", r#"{"task":"旧任务"}"#);
    let path = project.to_str().unwrap();
    let preview = report(cli(&[path]));
    assert!(preview["changes"]
        .as_array()
        .unwrap()
        .contains(&Value::from("wiki")));
    assert!(preview["warnings"].as_array().unwrap().is_empty());
    assert!(preview["before"].is_object());
    assert!(preview["after"].is_object());
    assert_eq!(preview, report(cli(&["--dry-run", path])));
    assert_eq!(
        fs::read_to_string(project.join("wiki/chapters/第1章.md")).unwrap(),
        chapter
    );
    assert!(!project.join("QM").exists());

    let apply = cli(&["--apply", path]);
    assert!(String::from_utf8_lossy(&apply.stderr).contains("正在按新版规则重建记忆和检索"));
    assert_eq!(report(apply)["changes"], preview["changes"]);
    assert_eq!(
        fs::read_to_string(project.join("QM/chapters/第1章.md")).unwrap(),
        chapter
    );
    assert!(!project.join("wiki").exists());
    assert!(!project.join(".qm").exists());
    assert!(report(cli(&[path]))["changes"]
        .as_array()
        .unwrap()
        .is_empty());

    let missing_backup = cli(&["--rollback", path]);
    assert_eq!(missing_backup.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&missing_backup.stderr).contains("没有找到项目的迁移备份"));
    assert_eq!(
        fs::read_to_string(project.join("QM/chapters/第1章.md")).unwrap(),
        chapter
    );
}

#[test]
fn rejects_invalid_arguments_without_writing_stdout() {
    for (args, message) in [
        (&[][..], "用法"),
        (&["--unsupported"][..], "未知选项"),
        (&["--apply"][..], "请指定小说项目目录"),
        (
            &["--dry-run", "fixture-book", "another-book"][..],
            "每次迁移只接受一个项目目录",
        ),
    ] {
        let output = cli(args);
        assert_eq!(output.status.code(), Some(1));
        assert!(output.stdout.is_empty());
        assert!(String::from_utf8_lossy(&output.stderr).contains(message));
    }
}
