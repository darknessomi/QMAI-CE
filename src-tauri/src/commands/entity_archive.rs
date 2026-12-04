//! 仅操作两个历史布局下固定的实体目录。备份按批次保存在作品内。
use anyhow::{anyhow, ensure, Context, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{self, BufReader, BufWriter},
    path::{Component, Path, PathBuf},
};
use walkdir::WalkDir;
use zip::{write::SimpleFileOptions, CompressionMethod, ZipArchive, ZipWriter};

const ROOTS: [&str; 2] = ["QM/entities", "wiki/entities"];
const STORAGE: &str = ".qmai/entity-cleanup";
const ZIP: &str = "entities.zip";
type Manifest = BTreeMap<PathBuf, Option<[u8; 32]>>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    directories: Vec<String>,
    archive_path: Option<PathBuf>,
}

fn dir_exists(path: &Path) -> Result<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            ensure!(m.is_dir(), "路径不是普通目录：{}", path.display());
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

fn roots(base: &Path) -> Result<Vec<String>> {
    let mut result = vec![];
    for rel in ROOTS {
        let path = base.join(rel);
        if dir_exists(path.parent().unwrap())? && dir_exists(&path)? {
            result.push(rel.to_owned());
        }
    }
    Ok(result)
}

fn storage(project: &Path, create: bool) -> Result<PathBuf> {
    let mut dir = project.to_owned();
    for part in STORAGE.split('/') {
        dir.push(part);
        if !dir_exists(&dir)? && create {
            fs::create_dir(&dir)?;
        }
    }
    Ok(dir)
}

fn latest(dir: &Path) -> Result<Option<PathBuf>> {
    if !dir_exists(dir)? {
        return Ok(None);
    }
    let mut batches = vec![];
    for item in fs::read_dir(dir)? {
        let entry = item?;
        if !entry.file_name().to_string_lossy().starts_with("zip-") || !entry.file_type()?.is_dir()
        {
            continue;
        }
        let path = entry.path().join(ZIP);
        match fs::symlink_metadata(&path) {
            Ok(m) => {
                ensure!(m.is_file(), "实体备份不是普通文件");
                batches.push(path);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e.into()),
        }
    }
    Ok(batches.into_iter().max())
}

fn status(project: &Path) -> Result<Status> {
    Ok(Status {
        directories: roots(project)?,
        archive_path: latest(&storage(project, false)?)?,
    })
}

fn move_dir(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to.parent().unwrap())?;
    crate::atomic_file::move_path_if_absent(from, to).map_err(anyhow::Error::msg)
}

fn visit(
    base: &Path,
    dirs: &[String],
    mut entry: impl FnMut(&Path, &Path, bool) -> Result<()>,
) -> Result<()> {
    for rel in dirs {
        for item in WalkDir::new(base.join(rel)).follow_links(false) {
            let item = item?;
            let path = item.path();
            ensure!(
                item.file_type().is_file() || item.file_type().is_dir(),
                "目录内含链接或特殊文件，已停止：{}",
                path.display()
            );
            entry(path, path.strip_prefix(base)?, item.file_type().is_dir())?;
        }
    }
    Ok(())
}

fn manifest(base: &Path, dirs: &[String]) -> Result<Manifest> {
    let mut items = Manifest::new();
    visit(base, dirs, |path, rel, dir| {
        let digest = if dir {
            None
        } else {
            let mut hash = Sha256::new();
            io::copy(&mut File::open(path)?, &mut hash)?;
            Some(hash.finalize().into())
        };
        items.insert(rel.to_owned(), digest);
        Ok(())
    })?;
    Ok(items)
}

fn zip_name(rel: &Path) -> Result<String> {
    let name = rel
        .iter()
        .map(|part| {
            part.to_str()
                .filter(|s| !s.contains('\\'))
                .context("文件名无法原样写入跨平台 ZIP")
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(name.join("/"))
}

fn write_zip(project: &Path, dirs: &[String], target: &Path) -> Result<()> {
    let file = tempfile::NamedTempFile::new_in(target.parent().unwrap())?;
    let options = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    let mut zip = ZipWriter::new(BufWriter::new(file.as_file()));
    visit(project, dirs, |path, rel, dir| {
        let name = zip_name(rel)?;
        if dir {
            zip.add_directory(name, options)?;
        } else {
            let mut input = File::open(path)?;
            zip.start_file(
                name,
                options.large_file(input.metadata()?.len() >= u32::MAX as u64),
            )?;
            io::copy(&mut input, &mut zip)?;
        }
        Ok(())
    })?;
    use io::Write;
    zip.finish()?.flush()?;
    file.as_file().sync_all()?;
    let expected = read_zip(file.path(), None)?;
    ensure!(
        expected == manifest(project, dirs)?,
        "压缩期间实体目录发生了变化，请重试"
    );
    file.persist_noclobber(target)?;
    #[cfg(unix)]
    for parent in target
        .ancestors()
        .skip(1)
        .take_while(|p| p.starts_with(project))
    {
        File::open(parent)?.sync_all()?;
    }
    Ok(())
}

fn read_zip(path: &Path, extract: Option<&Path>) -> Result<Manifest> {
    let mut zip = ZipArchive::new(BufReader::new(File::open(path)?))?;
    let mut items = Manifest::new();
    for i in 0..zip.len() {
        let mut file = zip.by_index(i)?;
        let rel = file.enclosed_name().context("ZIP 路径不安全")?.to_owned();
        ensure!(
            rel.components().all(|c| matches!(c, Component::Normal(_)))
                && ROOTS.iter().any(|r| rel.starts_with(r))
                && !file.is_symlink()
                && !items.contains_key(&rel),
            "ZIP 含有异常条目"
        );
        let dest = extract.map(|dir| dir.join(&rel));
        let value = if file.is_dir() {
            if let Some(dest) = dest {
                fs::create_dir_all(dest)?;
            }
            None
        } else {
            ensure!(!ROOTS.iter().any(|r| Path::new(r) == rel), "ZIP 根目录异常");
            let hash = if let Some(dest) = dest {
                fs::create_dir_all(dest.parent().unwrap())?;
                let mut output = File::create_new(&dest)?;
                io::copy(&mut file, &mut output)?;
                output.sync_all()?;
                // ZIP 读取校验 CRC，摘要用于与已有目录逐项比较。
                let mut hash = Sha256::new();
                io::copy(&mut File::open(dest)?, &mut hash)?;
                hash
            } else {
                let mut hash = Sha256::new();
                io::copy(&mut file, &mut hash)?;
                hash
            };
            Some(hash.finalize().into())
        };
        items.insert(rel, value);
    }
    ensure!(
        !items.is_empty()
            && items.keys().all(|p| ROOTS
                .iter()
                .any(|r| p.starts_with(r) && items.get(Path::new(r)) == Some(&None))),
        "ZIP 缺少实体根目录"
    );
    Ok(items)
}

fn archive(project: &Path) -> Result<Status> {
    let dirs = roots(project)?;
    ensure!(!dirs.is_empty(), "当前作品没有实体目录");
    let store = storage(project, true)?;
    if let Some(zip) = latest(&store)? {
        ensure!(
            !dir_exists(&zip.parent().unwrap().join("pending"))?,
            "上次清理中断，请先恢复上次备份"
        );
    }
    let batch = store.join(format!(
        "zip-{}-{}",
        chrono::Utc::now().format("%Y%m%dT%H%M%S%.9fZ"),
        uuid::Uuid::new_v4()
    ));
    fs::create_dir(&batch)?;
    let zip = batch.join(ZIP);
    let pending = batch.join("pending");
    fs::create_dir(&pending)?;
    if let Err(error) = write_zip(project, &dirs, &zip) {
        // 仅清除本次尚未接收原件的空工作目录。
        let _ = fs::remove_dir(&pending);
        let _ = fs::remove_dir(&batch);
        return Err(error);
    }
    let verified = batch.join("verified");
    let finish = || -> Result<()> {
        for rel in &dirs {
            move_dir(&project.join(rel), &pending.join(rel))?;
        }
        ensure!(
            manifest(&pending, &dirs)? == read_zip(&zip, None)?,
            "归档时实体内容发生变化"
        );
        move_dir(&pending, &verified)?;
        Ok(())
    };
    if let Err(e) = finish() {
        for rel in roots(&pending)? {
            move_dir(&pending.join(&rel), &project.join(rel))
                .with_context(|| format!("归档中断，请从 {} 恢复原件", pending.display()))?;
        }
        fs::rename(&zip, batch.join("cancelled.zip"))?;
        return Err(e);
    }
    fs::remove_dir_all(&verified).context("ZIP 已校验，清除临时原件失败")?;
    status(project)
}

fn restore(project: &Path) -> Result<Status> {
    let zip = latest(&storage(project, false)?)?.context("没有可恢复的实体 ZIP")?;
    let batch = zip.parent().unwrap();
    let scratch = tempfile::tempdir_in(batch)?;
    let items = read_zip(&zip, Some(scratch.path()))?;
    let pending = batch.join("pending");
    let interrupted = dir_exists(&pending)?;
    let dirs = roots(scratch.path())?;
    let existing = roots(project)?;
    for rel in &dirs {
        if existing.contains(rel) {
            // 正常撤销拒绝覆盖后来建的目录。中断恢复允许原件仍在原位。
            ensure!(
                interrupted && !dir_exists(&pending.join(rel))?,
                "实体目录已存在，请先移开再恢复：{rel}"
            );
            let original: Manifest = items
                .iter()
                .filter(|(p, _)| p.starts_with(rel))
                .map(|(p, h)| (p.clone(), *h))
                .collect();
            ensure!(
                manifest(project, std::slice::from_ref(rel))? == original,
                "现有实体目录有修改，已保留：{rel}"
            );
        }
    }
    // 用 pending 标记部分恢复，使中断后的同一批次仍可继续。
    fs::create_dir_all(&pending)?;
    for rel in dirs.iter().filter(|r| !existing.contains(r)) {
        let saved = pending.join(rel);
        let from = if dir_exists(&saved)? {
            saved
        } else {
            scratch.path().join(rel)
        };
        move_dir(&from, &project.join(rel))?;
    }
    fs::rename(&zip, batch.join("entities.restored.zip"))?;
    if dir_exists(&batch.join("verified"))? {
        fs::remove_dir_all(batch.join("verified"))?;
    }
    Ok(status(project)?)
}

async fn run(project_path: String, task: fn(&Path) -> Result<Status>) -> Result<Status, String> {
    tauri::async_runtime::spawn_blocking(move || -> Result<Status> {
        let _lease = crate::migration_gate::enter_io().map_err(anyhow::Error::msg)?;
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        let _guard = LOCK
            .lock()
            .map_err(|_| anyhow!("实体维护任务异常，请重启应用"))?;
        let project = Path::new(&project_path)
            .canonicalize()
            .context("无法打开作品目录")?;
        ensure!(project.is_dir(), "作品路径不是目录");
        task(&project)
    })
    .await
    .map_err(|_| "实体目录任务未完成".to_string())?
    .map_err(|e| format!("实体目录操作失败：{e:#}"))
}

#[tauri::command]
pub async fn entity_directory_status(project_path: String) -> Result<Status, String> {
    run(project_path, status).await
}
#[tauri::command]
pub async fn archive_entity_directory(project_path: String) -> Result<Status, String> {
    run(project_path, archive).await
}
#[tauri::command]
pub async fn restore_entity_directory(project_path: String) -> Result<Status, String> {
    run(project_path, restore).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_directory_round_trip_and_conflict() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        for rel in ROOTS {
            fs::create_dir_all(p.join(rel).join("空目录")).unwrap();
        }
        fs::write(p.join("QM/entities/手工笔记.md"), "我的资料".repeat(3000)).unwrap();
        fs::write(p.join("wiki/entities/.binary"), [0, 255, 230, 1, 3]).unwrap();
        fs::create_dir_all(p.join("QM/outlines/人物小传")).unwrap();
        let bio = p.join("QM/outlines/人物小传/赖莎.md");
        fs::write(&bio, "作者小传").unwrap();
        let dirs = roots(p).unwrap();
        let before = manifest(p, &dirs).unwrap();
        let status = archive(p).unwrap();
        assert!(status.directories.is_empty());
        let zip = status.archive_path.unwrap();
        assert!(fs::metadata(&zip).unwrap().len() < 6000);
        assert_eq!(read_zip(&zip, None).unwrap(), before);
        assert_eq!(fs::read_dir(zip.parent().unwrap()).unwrap().count(), 1);
        assert!(archive(p).is_err());
        fs::create_dir_all(p.join("QM/entities")).unwrap();
        fs::write(p.join("QM/entities/新文件"), "新内容").unwrap();
        assert!(restore(p).is_err());
        assert_eq!(
            fs::read_to_string(p.join("QM/entities/新文件")).unwrap(),
            "新内容"
        );
        assert!(!p.join("wiki/entities").exists());
        fs::rename(p.join("QM/entities"), p.join("其他")).unwrap();
        assert!(restore(p).unwrap().archive_path.is_none());
        assert_eq!(manifest(p, &dirs).unwrap(), before);
        assert_eq!(fs::read_to_string(bio).unwrap(), "作者小传");
    }

    #[cfg(unix)]
    #[test]
    fn unsupported_link_preserves_originals() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        fs::create_dir_all(p.join(ROOTS[0])).unwrap();
        std::os::unix::fs::symlink(p, p.join(ROOTS[0]).join("link")).unwrap();
        assert!(archive(p).is_err());
        assert!(status(p).unwrap().archive_path.is_none());
        assert!(p.join(ROOTS[0]).join("link").is_symlink());
    }

    #[test]
    fn damaged_archive_leaves_live_tree_absent_and_backup_available() {
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        fs::create_dir_all(p.join(ROOTS[0])).unwrap();
        let zip = archive(p).unwrap().archive_path.unwrap();
        fs::write(&zip, b"damaged").unwrap();
        assert!(restore(p).is_err());
        assert_eq!(status(p).unwrap().archive_path, Some(zip));
        assert!(!p.join(ROOTS[0]).exists());
    }

    #[test]
    #[ignore = "显式提供只读作品，所有清理与恢复均在临时副本中进行"]
    fn replay_real_book_copy() {
        let source = PathBuf::from(std::env::var_os("QMAI_ENTITY_REPLAY_BOOK").unwrap());
        let tmp = tempfile::tempdir().unwrap();
        let p = tmp.path();
        let dirs = roots(&source).unwrap();
        let mut size = 0;
        let mut count = 0;
        visit(&source, &dirs, |path, rel, dir| {
            if dir {
                fs::create_dir_all(p.join(rel))?;
            } else {
                size += fs::copy(path, p.join(rel))?;
                count += 1;
            }
            Ok(())
        })
        .unwrap();
        let before = manifest(p, &dirs).unwrap();
        let zip = archive(p).unwrap().archive_path.unwrap();
        assert!(roots(p).unwrap().is_empty());
        let compressed = fs::metadata(&zip).unwrap().len();
        restore(p).unwrap();
        assert_eq!(manifest(p, &dirs).unwrap(), before);
        println!("文件 {count}，原始 {size} 字节，ZIP {compressed} 字节，全部 SHA-256 及目录匹配");
    }
}
