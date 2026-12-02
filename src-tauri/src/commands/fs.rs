use std::fs;
use std::io::{Read as IoRead, Write as IoWrite};
use std::path::Path;
use std::thread;
use std::time::Duration;

use crate::commands::file_sync;
use crate::panic_guard::run_guarded;
use crate::types::wiki::FileNode;

const IMAGE_EXTS: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "tiff", "tif", "avif", "heic", "heif", "svg",
];
const MEDIA_EXTS: &[&str] = &[
    "mp4", "webm", "mov", "avi", "mkv", "flv", "wmv", "m4v",
    "mp3", "wav", "ogg", "flac", "aac", "m4a", "wma",
];
const LEGACY_DOC_EXTS: &[&str] = &["pdf", "pages", "numbers", "key", "epub"];
const UNSUPPORTED_OFFICE_FILE: &str = "不支持读取 Office 文档。";
const KNOWLEDGE_DIR: &str = "QM";
const LEGACY_KNOWLEDGE_DIR: &str = "wiki";
const META_DIR: &str = ".qmai";
/// 旧版项目元数据目录名：仅用于历史项目的兼容迁移，任何情况下都不要修改此值。
const LEGACY_META_DIR: &str = ".llm-wiki";

/// Bundled resource directory, set by the Tauri setup() callback once the
/// AppHandle is available. Used by `get_resource_dir` so frontend skill
/// lookup can find `../skills` without re-implementing Tauri's platform
/// resource-dir logic.
static RESOURCE_DIR_HINT: std::sync::OnceLock<std::path::PathBuf> =
    std::sync::OnceLock::new();

/// Called from Tauri's setup() with the resolved resource directory.
/// No-op if already set.
pub fn set_resource_dir_hint(dir: std::path::PathBuf) {
    let _ = RESOURCE_DIR_HINT.set(dir);
}

/// Replace **all** path segments matching `from` with `to`.
/// Used when the path may contain multiple legacy directory names
/// (e.g. `wiki/outlines/1/wiki/chapters/xxx.md` → `QM/outlines/1/QM/chapters/xxx.md`).
fn replace_all_path_segments(path: &str, separator: &str, from: &str, to: &str) -> Option<String> {
    let mut changed = false;
    let replaced: Vec<&str> = path
        .split(separator)
        .map(|part| {
            if part == from {
                changed = true;
                to
            } else {
                part
            }
        })
        .collect();
    if changed {
        Some(replaced.join(separator))
    } else {
        None
    }
}

pub(crate) fn resolve_project_storage_path(path: &str) -> String {
    // UNC 和 \\?\ 扩展路径进入 Windows 文件系统前必须恢复原生分隔符。
    let windows_prefixed = cfg!(windows) && (path.starts_with("//") || path.starts_with(r"\\"));
    let (source_separator, separator) = if windows_prefixed { ('/', "\\") } else { ('\\', "/") };
    let normalized = path.replace(source_separator, separator);

    // 先尝试把旧版元数据目录名替换为 .qmai（可能有多个嵌套）
    if let Some(candidate) = replace_all_path_segments(&normalized, separator, LEGACY_META_DIR, META_DIR) {
        if Path::new(&candidate).exists() || !Path::new(&normalized).exists() {
            return candidate;
        }
    }

    // 再尝试替换所有 wiki → QM（可能有多个嵌套）
    if let Some(candidate) = replace_all_path_segments(&normalized, separator, LEGACY_KNOWLEDGE_DIR, KNOWLEDGE_DIR) {
        if Path::new(&candidate).exists() || !Path::new(&normalized).exists() {
            return candidate;
        }
    }

    normalized
}

fn virtualize_project_storage_path(path: &Path) -> String {
    let normalized = path.to_string_lossy().replace('\\', "/");
    if normalized.contains(&format!("/{KNOWLEDGE_DIR}/")) {
        return normalized.replace(
            &format!("/{KNOWLEDGE_DIR}/"),
            &format!("/{LEGACY_KNOWLEDGE_DIR}/"),
        );
    }
    if normalized.ends_with(&format!("/{KNOWLEDGE_DIR}")) {
        let prefix = normalized.trim_end_matches(&format!("/{KNOWLEDGE_DIR}"));
        return format!("{prefix}/{LEGACY_KNOWLEDGE_DIR}");
    }
    normalized
}

/// Core logic for `read_file`, callable from both Tauri commands and Axum handlers.
pub fn do_read_file(path: &str) -> Result<String, String> {
    run_guarded("read_file", || {
        let path = resolve_project_storage_path(path);
        let p = Path::new(&path);
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("")
            .to_lowercase();

        if is_unsupported_office_ext(&ext) {
            return Err(UNSUPPORTED_OFFICE_FILE.to_string());
        }

        if let Some(cached) = read_cache(p) {
            return Ok(cached);
        }

        match ext.as_str() {
            e if IMAGE_EXTS.contains(&e) => {
                let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                Ok(format!("[Image: {} ({:.1} KB)]", p.file_name().unwrap_or_default().to_string_lossy(), size as f64 / 1024.0))
            }
            e if MEDIA_EXTS.contains(&e) => {
                let size = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
                Ok(format!("[Media: {} ({:.1} MB)]", p.file_name().unwrap_or_default().to_string_lossy(), size as f64 / 1048576.0))
            }
            e if LEGACY_DOC_EXTS.contains(&e) => {
                Ok(format!("[Document: {} \u{2014} text extraction not supported for .{} format]",
                    p.file_name().unwrap_or_default().to_string_lossy(), e))
            }
            e if is_plain_text_ext(e) => read_plain_text_file(&path),
            _ => {
                match fs::read_to_string(&path) {
                    Ok(content) => Ok(content),
                    Err(e) => {
                        let exists = p.exists();
                        if !exists {
                            Err(format!("File does not exist: '{}'", path))
                        } else {
                            Err(format!(
                                "Failed to read file '{}' as text: {} (likely binary, locked, or non-UTF-8)",
                                path, e,
                            ))
                        }
                    }
                }
            }
        }
    })
}

#[tauri::command]
pub async fn read_file(path: String) -> Result<String, String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_read_file(&p))
        .await
        .map_err(|e| format!("read_file blocking task join error: {e}"))?
}

/// 写作检索一轮会读取上万页。每批只跨一次 WebView IPC，并保留单页读取的解码和旧目录映射。
#[tauri::command]
pub async fn read_markdown_batch(paths: Vec<String>) -> Result<Vec<Option<String>>, String> {
    if paths.len() > 128 || paths.iter().any(|path| !path.ends_with(".md")) {
        return Err("每批最多读取 128 个 Markdown 文件".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        run_guarded("read_markdown_batch", || {
            Ok(paths.iter().map(|path| {
                read_plain_text_file(&resolve_project_storage_path(path)).ok()
            }).collect())
        })
    })
    .await
    .map_err(|e| format!("批量读取 Markdown 失败：{e}"))?
}

fn is_plain_text_ext(ext: &str) -> bool {
    matches!(ext, "txt" | "md" | "mdx")
}

pub(super) fn is_unsupported_office_ext(ext: &str) -> bool {
    matches!(ext, "doc" | "docx" | "xls" | "xlsx" | "ppt" | "pptx" | "odt" | "ods" | "odp" | "rtf")
}

fn read_plain_text_file(path: &str) -> Result<String, String> {
    let bytes = fs::read(path)
        .map_err(|e| format!("Failed to read text file '{}': {}", path, e))?;
    Ok(decode_plain_text_bytes(&bytes))
}

fn decode_plain_text_bytes(bytes: &[u8]) -> String {
    if let Some(stripped) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(text) = String::from_utf8(stripped.to_vec()) {
            return text;
        }
    }

    if let Ok(text) = String::from_utf8(bytes.to_vec()) {
        return text;
    }

    let (gbk_text, _, _) = encoding_rs::GBK.decode(bytes);
    gbk_text.into_owned()
}

fn cache_path_for(original: &Path) -> std::path::PathBuf {
    let parent = original.parent().unwrap_or(Path::new("."));
    let cache_dir = parent.join(".cache");
    let file_name = original
        .file_name()
        .unwrap_or_default()
        .to_string_lossy();
    cache_dir.join(format!("{}.txt", file_name))
}

fn fallback_cache_path(original: &Path) -> std::path::PathBuf {
    let file_name = original
        .file_name()
        .unwrap_or_default()
        .to_string_lossy();
    std::env::temp_dir()
        .join("qmai-cache")
        .join(format!("{}.txt", file_name))
}

fn read_cache(original: &Path) -> Option<String> {
    let original_modified = fs::metadata(original).ok()?.modified().ok()?;
    let preferred_path = cache_path_for(original);
    let cache_path = if fs::metadata(&preferred_path).is_ok() {
        preferred_path
    } else {
        fallback_cache_path(original)
    };
    let cache_modified = fs::metadata(&cache_path).ok()?.modified().ok()?;
    if cache_modified >= original_modified {
        fs::read_to_string(&cache_path).ok()
    } else {
        None
    }
}

/// Core logic for `write_file`, callable from both Tauri commands and Axum handlers.
pub fn do_write_file(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("write_file", || {
        let path = resolve_project_storage_path(path);
        let p = Path::new(&path);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }
        file_sync::mark_app_write_path(p);
        fs::write(&path, contents)
            .map_err(|e| format!("Failed to write file '{}': {}", path, e))?;
        file_sync::mark_app_write_path(p);
        Ok(())
    })
}

#[tauri::command]
pub async fn write_file(path: String, contents: String) -> Result<(), String> {
    let p = path.clone();
    let c = contents.clone();
    tauri::async_runtime::spawn_blocking(move || do_write_file(&p, &c))
        .await
        .map_err(|e| format!("write_file blocking task join error: {e}"))?
}

/// Create a file only when the destination does not already exist.
pub fn do_write_file_if_absent(path: &str, contents: &str) -> Result<bool, String> {
    run_guarded("write_file_if_absent", || {
        let path = resolve_project_storage_path(path);
        let p = Path::new(&path);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }

        let mut file = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(p)
        {
            Ok(file) => file,
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => return Ok(false),
            Err(error) => return Err(format!("Failed to create file '{}': {}", path, error)),
        };
        file_sync::mark_app_write_path(p);
        file.write_all(contents.as_bytes())
            .map_err(|e| format!("Failed to write file '{}': {}", path, e))?;
        file.sync_all()
            .map_err(|e| format!("Failed to sync file '{}': {}", path, e))?;
        file_sync::mark_app_write_path(p);
        Ok(true)
    })
}

#[tauri::command]
pub async fn write_file_if_absent(path: String, contents: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || do_write_file_if_absent(&path, &contents))
        .await
        .map_err(|e| format!("write_file_if_absent blocking task join error: {e}"))?
}

/// Atomically replace the destination with a sibling temporary file.
#[cfg(windows)]
fn replace_export_file_atomically(temp: &Path, destination: &Path) -> Result<(), String> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "Kernel32")]
    extern "system" {
        fn MoveFileExW(existing: *const u16, new: *const u16, flags: u32) -> i32;
    }

    const MOVEFILE_REPLACE_EXISTING: u32 = 0x1;
    const MOVEFILE_WRITE_THROUGH: u32 = 0x8;
    let existing: Vec<u16> = temp.as_os_str().encode_wide().chain(Some(0)).collect();
    let new: Vec<u16> = destination.as_os_str().encode_wide().chain(Some(0)).collect();
    let result = unsafe {
        MoveFileExW(
            existing.as_ptr(),
            new.as_ptr(),
            MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH,
        )
    };
    if result == 0 {
        Err(format!("原子替换导出文件失败: {}", std::io::Error::last_os_error()))
    } else {
        Ok(())
    }
}

#[cfg(not(windows))]
fn replace_export_file_atomically(temp: &Path, destination: &Path) -> Result<(), String> {
    fs::rename(temp, destination).map_err(|e| format!("原子替换导出文件失败: {e}"))
}

fn do_write_export_file_with_replace<F>(path: &str, bytes: &[u8], replace: F) -> Result<(), String>
where
    F: FnOnce(&Path, &Path) -> Result<(), String>,
{
    run_guarded("write_export_file", || {
        // 保存窗口返回的是用户选定的外部路径，绝不能经过项目路径虚拟化。
        let destination = Path::new(path);
        let parent = destination
            .parent()
            .ok_or_else(|| "导出路径缺少父目录".to_string())?;
        fs::create_dir_all(parent)
            .map_err(|e| format!("创建导出目录失败 '{}': {e}", parent.display()))?;
        let file_name = destination
            .file_name()
            .map(|name| name.to_string_lossy().to_string())
            .unwrap_or_else(|| "qmai-export".to_string());
        let temp = parent.join(format!(
            ".{file_name}.{}.export.tmp",
            chrono::Utc::now()
                .timestamp_nanos_opt()
                .unwrap_or_else(|| chrono::Utc::now().timestamp_millis())
        ));

        file_sync::mark_app_write_path(&temp);
        file_sync::mark_app_write_path(destination);
        let write_result = (|| {
            let mut file = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&temp)
                .map_err(|e| format!("创建导出临时文件失败 '{}': {e}", temp.display()))?;
            file.write_all(bytes)
                .map_err(|e| format!("写入导出临时文件失败 '{}': {e}", temp.display()))?;
            file.sync_all()
                .map_err(|e| format!("同步导出临时文件失败 '{}': {e}", temp.display()))?;
            drop(file);
            replace(&temp, destination)
        })();
        if write_result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        write_result?;
        file_sync::mark_app_write_path(destination);
        Ok(())
    })
}

/// Write export payloads as exact bytes.
pub fn do_write_export_file(path: &str, bytes: &[u8]) -> Result<(), String> {
    do_write_export_file_with_replace(path, bytes, replace_export_file_atomically)
}

const MAX_EXPORT_BYTES: usize = 64 * 1024 * 1024;
const MAX_EXPORT_BASE64_LENGTH: usize = ((MAX_EXPORT_BYTES + 2) / 3) * 4;

fn validate_export_base64_length(length: usize) -> Result<(), String> {
    if length > MAX_EXPORT_BASE64_LENGTH {
        Err("导出文件超过 64 MiB 限制，请缩小导出范围。".to_string())
    } else {
        Ok(())
    }
}

pub fn do_write_export_file_base64(path: &str, contents_base64: &str) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
    validate_export_base64_length(contents_base64.len())?;
    let bytes = B64
        .decode(contents_base64)
        .map_err(|e| format!("导出文件数据解码失败: {e}"))?;
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err("导出文件超过 64 MiB 限制，请缩小导出范围。".to_string());
    }
    do_write_export_file(path, &bytes)
}

#[tauri::command]
pub async fn write_export_file(path: String, contents_base64: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        do_write_export_file_base64(&path, &contents_base64)
    })
    .await
    .map_err(|e| format!("write_export_file blocking task join error: {e}"))?
}
/// Core logic for `write_file_atomic`, callable from both Tauri commands and Axum handlers.
pub fn do_write_file_atomic(path: &str, contents: &str) -> Result<(), String> {
    run_guarded("write_file_atomic", || {
        let path = resolve_project_storage_path(path);
        let p = Path::new(&path);
        if let Some(parent) = p.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs for '{}': {}", path, e))?;
        }

        // A valid long chapter filename can already occupy the entire component budget.
        let tmp_path = p.with_file_name(format!(".qmai-{}.tmp", uuid::Uuid::new_v4()));
        file_sync::mark_app_write_path(&tmp_path);
        file_sync::mark_app_write_path(p);
        fs::write(&tmp_path, contents)
            .map_err(|e| format!("Failed to write temp file '{}': {}", tmp_path.display(), e))?;

        // fsync 确保数据持久化到磁盘，防止断电后 rename 的文件内容为空或部分写入
        if let Ok(tmp_file) = fs::File::open(&tmp_path) {
            let _ = tmp_file.sync_all();
        }

        fs::rename(&tmp_path, p).map_err(|e| {
            let _ = fs::remove_file(&tmp_path);
            format!(
                "Failed to move temp file '{}' to '{}': {}",
                tmp_path.display(),
                path,
                e
            )
        })?;
        file_sync::mark_app_write_path(p);
        Ok(())
    })
}

#[tauri::command]
pub async fn write_file_atomic(path: String, contents: String) -> Result<(), String> {
    let p = path.clone();
    let c = contents.clone();
    tauri::async_runtime::spawn_blocking(move || do_write_file_atomic(&p, &c))
        .await
        .map_err(|e| format!("write_file_atomic blocking task join error: {e}"))?
}

/// Whether a directory entry should appear in a listing.
///
/// Hidden (dot-prefixed) entries are shown only when `include_hidden`
/// is set. That flag is reserved for the `raw/sources` content area,
/// where dotfolders like `.claude` / `.codex` are legitimate sources
/// the user deliberately added. Every other caller keeps hiding dot
/// entries so internal state (`.qmai`, `.git`), caches, and secrets
/// (`.env`) never leak into trees or the ingest candidate set.
fn entry_is_visible(name: &str, include_hidden: bool) -> bool {
    include_hidden || !name.starts_with('.')
}

/// Core logic for `list_directory`, callable from both Tauri commands and Axum handlers.
pub fn do_list_directory(
    path: &str,
    include_hidden: bool,
    max_depth: usize,
) -> Result<Vec<FileNode>, String> {
    run_guarded("list_directory", || {
        let path = resolve_project_storage_path(path);
        let p = Path::new(&path);
        if !p.exists() {
            return Err(format!("Path does not exist: '{}'", path));
        }
        if !p.is_dir() {
            return Err(format!("Path is not a directory: '{}'", path));
        }
        let nodes = build_tree(p, 0, max_depth, include_hidden)?;
        Ok(nodes)
    })
}

#[tauri::command]
pub async fn list_directory(
    path: String,
    include_hidden: Option<bool>,
    max_depth: Option<usize>,
) -> Result<Vec<FileNode>, String> {
    let include_hidden = include_hidden.unwrap_or(false);
    let max_depth = max_depth.unwrap_or(30).clamp(1, 30);
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_list_directory(&p, include_hidden, max_depth))
        .await
        .map_err(|e| format!("list_directory blocking task join error: {e}"))?
}

fn build_tree(
    dir: &Path,
    depth: usize,
    max_depth: usize,
    include_hidden: bool,
) -> Result<Vec<FileNode>, String> {
    if depth >= max_depth {
        return Ok(vec![]);
    }

    let mut entries: Vec<_> = fs::read_dir(dir)
        .map_err(|e| format!("Failed to read directory '{}': {}", dir.display(), e))?
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            let file_name = entry.file_name();
            let name = file_name.to_string_lossy();
            entry_is_visible(&name, include_hidden)
        })
        .collect();

    // Sort: directories first, then alphabetical within each group
    entries.sort_by(|a, b| {
        let a_is_dir = a.path().is_dir();
        let b_is_dir = b.path().is_dir();
        match (a_is_dir, b_is_dir) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.file_name().cmp(&b.file_name()),
        }
    });

    let mut nodes = Vec::new();
    for entry in entries {
        let entry_path = entry.path();
        let name = entry
            .file_name()
            .to_string_lossy()
            .to_string();
        // Always return forward-slash paths so the TS layer can compare
        // and compose paths consistently across Windows and Unix. Windows
        // APIs accept forward slashes, so normalizing here is safe and
        // prevents a whole class of bugs where TS-constructed `/` paths
        // fail to match Rust-returned `\` paths.
        let path_str = virtualize_project_storage_path(&entry_path);
        let is_dir = entry_path.is_dir();
        let metadata = if is_dir { None } else { entry.metadata().ok() };
        let mtime_ms = metadata
            .as_ref()
            .and_then(|value| value.modified().ok())
            .and_then(|value| value.duration_since(std::time::UNIX_EPOCH).ok())
            .and_then(|value| u64::try_from(value.as_millis()).ok());
        let size = metadata.as_ref().map(std::fs::Metadata::len);

        let children = if is_dir {
            let kids = build_tree(&entry_path, depth + 1, max_depth, include_hidden)?;
            if kids.is_empty() {
                None
            } else {
                Some(kids)
            }
        } else {
            None
        };

        nodes.push(FileNode {
            name,
            path: path_str,
            is_dir,
            mtime_ms,
            size,
            children,
        });
    }

    Ok(nodes)
}

/// Core logic for `copy_file`, callable from both Tauri commands and Axum handlers.
pub fn do_copy_file(source: &str, destination: &str) -> Result<(), String> {
    run_guarded("copy_file", || {
        let source = resolve_project_storage_path(source);
        let destination = resolve_project_storage_path(destination);
        let dest = Path::new(&destination);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to create parent dirs: {}", e))?;
        }
        file_sync::mark_app_write_path(dest);
        fs::copy(&source, &destination)
            .map_err(|e| format!("Failed to copy '{}' to '{}': {}", source, destination, e))?;
        file_sync::mark_app_write_path(dest);
        Ok(())
    })
}

#[tauri::command]
pub async fn copy_file(source: String, destination: String) -> Result<(), String> {
    let s = source.clone();
    let d = destination.clone();
    tauri::async_runtime::spawn_blocking(move || do_copy_file(&s, &d))
        .await
        .map_err(|e| format!("copy_file blocking task join error: {e}"))?
}

/// Core logic for `copy_directory`, callable from both Tauri commands and Axum handlers.
/// Recursively copy a directory, preserving structure.
/// Returns list of copied file paths (destination paths).
pub fn do_copy_directory(source: &str, destination: &str) -> Result<Vec<String>, String> {
    run_guarded("copy_directory", || {
        let source = resolve_project_storage_path(source);
        let destination = resolve_project_storage_path(destination);
        let src = Path::new(&source);
        let dest = Path::new(&destination);
        file_sync::mark_app_write_path(dest);

        if !src.is_dir() {
            return Err(format!("'{}' is not a directory", source));
        }

        let mut copied_files = Vec::new();

        fn copy_recursive(
            src: &Path,
            dest: &Path,
            files: &mut Vec<String>,
        ) -> Result<(), String> {
            fs::create_dir_all(dest)
                .map_err(|e| format!("Failed to create dir '{}': {}", dest.display(), e))?;

            let entries = fs::read_dir(src)
                .map_err(|e| format!("Failed to read dir '{}': {}", src.display(), e))?;

            for entry in entries {
                let entry = entry.map_err(|e| format!("Dir entry error: {}", e))?;
                let path = entry.path();
                let name = entry.file_name();
                let dest_path = dest.join(&name);

                if name.to_string_lossy().starts_with('.') {
                    continue;
                }

                if path.is_dir() {
                    copy_recursive(&path, &dest_path, files)?;
                } else {
                    fs::copy(&path, &dest_path).map_err(|e| {
                        format!("Failed to copy '{}': {}", path.display(), e)
                    })?;
                    file_sync::mark_app_write_path(&dest_path);
                    files.push(virtualize_project_storage_path(&dest_path));
                }
            }
            Ok(())
        }

        copy_recursive(src, dest, &mut copied_files)?;
        Ok(copied_files)
    })
}

#[tauri::command]
pub async fn copy_directory(source: String, destination: String) -> Result<Vec<String>, String> {
    let s = source.clone();
    let d = destination.clone();
    tauri::async_runtime::spawn_blocking(move || do_copy_directory(&s, &d))
        .await
        .map_err(|e| format!("copy_directory blocking task join error: {e}"))?
}

#[tauri::command]
pub async fn move_path_if_absent(source: String, destination: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = std::path::PathBuf::from(resolve_project_storage_path(&source));
        // 解析已存在的父目录，保留旧书实际使用的 wiki 路径。
        let dest = Path::new(&destination);
        let parent = dest.parent().and_then(Path::to_str).ok_or("缺少目标目录")?;
        let name = dest.file_name().ok_or("缺少目标名称")?;
        let dest = Path::new(&resolve_project_storage_path(parent)).join(name);
        file_sync::mark_app_write_path(&source);
        file_sync::mark_app_write_path(&dest);
        crate::atomic_file::move_path_if_absent(&source, &dest)
    })
    .await
    .map_err(|e| format!("移动失败：{e}"))?
}

#[tauri::command]
pub async fn remove_empty_directory(path: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = resolve_project_storage_path(&path);
        file_sync::mark_app_write_path(Path::new(&path));
        match fs::remove_dir(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::DirectoryNotEmpty => Ok(false),
            Err(e) => Err(format!("移除空目录失败：{e}")),
        }
    })
    .await
    .map_err(|e| format!("移除空目录失败：{e}"))?
}

/// Core logic for `delete_file`, callable from both Tauri commands and Axum handlers.
pub fn do_delete_file(path: &str) -> Result<(), String> {
    run_guarded("delete_file", || {
        let path = resolve_project_storage_path(path);
        let p = Path::new(&path);
        file_sync::mark_app_write_path(p);
        if p.is_dir() {
            remove_path_with_retry(&path, true)
                .map_err(|e| format!("Failed to delete directory '{}': {}", path, e))?;
        } else {
            remove_path_with_retry(&path, false)
                .map_err(|e| format!("Failed to delete file '{}': {}", path, e))?;
        }
        file_sync::mark_app_write_path(p);
        Ok(())
    })
}

#[tauri::command]
pub async fn delete_file(path: String) -> Result<(), String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_delete_file(&p))
        .await
        .map_err(|e| format!("delete_file blocking task join error: {e}"))?
}

fn remove_path_with_retry(path: &str, is_dir: bool) -> Result<(), std::io::Error> {
    let mut last_err: Option<std::io::Error> = None;
    for attempt in 0..4 {
        let result = if is_dir {
            fs::remove_dir_all(path)
        } else {
            fs::remove_file(path)
        };
        match result {
            Ok(()) => return Ok(()),
            Err(err) if attempt < 3 && is_windows_transient_delete_error(&err) => {
                last_err = Some(err);
                thread::sleep(Duration::from_millis(250 * (1_u64 << attempt)));
            }
            Err(err) => return Err(err),
        }
    }
    Err(last_err.unwrap_or_else(|| std::io::Error::other("delete failed")))
}

fn is_windows_transient_delete_error(err: &std::io::Error) -> bool {
    #[cfg(windows)]
    {
        matches!(err.raw_os_error(), Some(32 | 33))
            || err.kind() == std::io::ErrorKind::PermissionDenied
    }
    #[cfg(not(windows))]
    {
        let _ = err;
        false
    }
}

/// Core logic for `find_related_wiki_pages`, callable from both Tauri commands and Axum handlers.
/// Find wiki pages that reference a given source file name.
/// Scans all .md files under wiki/ for the source filename in frontmatter or content.
pub fn do_find_related_wiki_pages(project_path: &str, source_name: &str) -> Result<Vec<String>, String> {
    run_guarded("find_related_wiki_pages", || {
        let wiki_dir = Path::new(project_path).join(KNOWLEDGE_DIR);
        let wiki_dir = if wiki_dir.is_dir() {
            wiki_dir
        } else {
            Path::new(project_path).join(LEGACY_KNOWLEDGE_DIR)
        };
        if !wiki_dir.is_dir() {
            return Ok(vec![]);
        }

        let mut related = Vec::new();
        collect_related_pages(&wiki_dir, source_name, &mut related)?;
        Ok(related)
    })
}

/// Find wiki pages that reference a given source file name.
/// Scans all .md files under wiki/ for the source filename in frontmatter or content.
#[tauri::command]
pub async fn find_related_wiki_pages(project_path: String, source_name: String) -> Result<Vec<String>, String> {
    let pp = project_path.clone();
    let sn = source_name.clone();
    tauri::async_runtime::spawn_blocking(move || do_find_related_wiki_pages(&pp, &sn))
        .await
        .map_err(|e| format!("find_related_wiki_pages blocking task join error: {e}"))?
}

fn collect_related_pages(dir: &Path, source_name: &str, results: &mut Vec<String>) -> Result<(), String> {
    let entries = fs::read_dir(dir).map_err(|e| e.to_string())?;

    // Get just the filename without path — use Path for cross-platform separator handling
    let source_path = std::path::Path::new(source_name);
    let file_name = source_path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(source_name);
    let file_name_lower = file_name.to_lowercase();

    // Derive stem (filename without extension) for source summary matching
    let file_stem = file_name
        .rsplit('.')
        .skip(1)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .collect::<Vec<_>>()
        .join(".");
    let file_stem_lower = if file_stem.is_empty() { file_name_lower.clone() } else { file_stem.to_lowercase() };

    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_related_pages(&path, source_name, results)?;
        } else if path.extension().map(|e| e == "md").unwrap_or(false) {
            let fname = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            // Skip index.md, log.md, overview.md — updated separately
            if fname == "index.md" || fname == "log.md" || fname == "overview.md" {
                continue;
            }

            if let Ok(content) = fs::read_to_string(&path) {
                let content_lower = content.to_lowercase();

                // Match 1: frontmatter sources field contains the exact filename
                // e.g., sources: ["2603.25723v1.pdf"]
                let sources_match = content_lower.contains(&format!("\"{}\"", file_name_lower))
                    || content_lower.contains(&format!("'{}'", file_name_lower));

                // Match 2: source summary page (wiki/sources/{stem}.md)
                // Use Path component iteration to avoid hardcoded separator assumptions
                let is_in_sources_dir = path
                    .components()
                    .any(|c| c.as_os_str() == "sources");
                let is_source_summary = is_in_sources_dir
                    && fname.to_lowercase().starts_with(&file_stem_lower);

                // Match 3: the page's *sources block* mentions the
                // filename. Covers the multi-line YAML list form
                //
                //   sources:
                //     - test.md         (unquoted, missed by Match 1)
                //     - "other.md"
                //
                // Previous version substring-matched against the ENTIRE
                // frontmatter, which false-positived whenever the
                // filename happened to appear in title / description /
                // any other field — those pages were then handed to
                // the TS delete flow and, because their actual sources
                // list didn't include the deleted file, silently
                // wiped. Tightened: scope the substring check to the
                // `sources:` block only (inline line + any indented
                // continuation lines of a YAML list).
                let frontmatter_match = if content.starts_with("---\n") {
                    if let Some(fm_end_rel) = content[4..].find("\n---") {
                        let frontmatter = &content[4..4 + fm_end_rel].to_lowercase();
                        let mut found = false;
                        let mut in_sources_block = false;
                        for line in frontmatter.split('\n') {
                            if line.starts_with("sources:") {
                                // Inline-form `sources: [...]` lives
                                // entirely on this one line; check it.
                                if line.contains(&file_name_lower) {
                                    found = true;
                                    break;
                                }
                                in_sources_block = true;
                                continue;
                            }
                            if in_sources_block {
                                // Continuation lines of a YAML list are
                                // indented; an un-indented line means
                                // we've left the sources block for
                                // another top-level field.
                                if line.is_empty() || line.starts_with(' ') || line.starts_with('\t') {
                                    if line.contains(&file_name_lower) {
                                        found = true;
                                        break;
                                    }
                                } else {
                                    in_sources_block = false;
                                }
                            }
                        }
                        found
                    } else {
                        false
                    }
                } else {
                    false
                };

                if sources_match || is_source_summary || frontmatter_match {
                    // Normalize to forward slashes — matches build_tree /
                    // copy_directory so TS-side comparisons work on Windows.
                    results.push(virtualize_project_storage_path(&path));
                }
            }
        }
    }
    Ok(())
}

/// Core logic for `create_directory`, callable from both Tauri commands and Axum handlers.
pub fn do_create_directory(path: &str) -> Result<(), String> {
    run_guarded("create_directory", || {
        let path = resolve_project_storage_path(path);
        fs::create_dir_all(&path)
            .map_err(|e| format!("Failed to create directory '{}': {}", path, e))
    })
}

#[tauri::command]
pub async fn create_directory(path: String) -> Result<(), String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_create_directory(&p))
        .await
        .map_err(|e| format!("create_directory blocking task join error: {e}"))?
}

/// Core logic for `file_exists`, callable from both Tauri commands and Axum handlers.
/// Cheap existence check without reading or classifying the file.
/// Returns true iff `path` refers to something on disk right now.
pub fn do_file_exists(path: &str) -> Result<bool, String> {
    run_guarded("file_exists", || {
        let path = resolve_project_storage_path(path);
        Ok(Path::new(&path).exists())
    })
}

#[tauri::command]
pub async fn file_exists(path: String) -> Result<bool, String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_file_exists(&p))
        .await
        .map_err(|e| format!("file_exists blocking task join error: {e}"))?
}

/// Core logic for `get_file_modified_time`, callable from both Tauri commands and Axum handlers.
/// Get the last modified timestamp of a file in milliseconds since Unix epoch.
pub fn do_get_file_modified_time(path: &str) -> Result<u64, String> {
    run_guarded("get_file_modified_time", || {
        let path = resolve_project_storage_path(path);
        let metadata = fs::metadata(&path)
            .map_err(|e| format!("Failed to get metadata for '{}': {}", path, e))?;
        let modified = metadata
            .modified()
            .map_err(|e| format!("Failed to get modified time for '{}': {}", path, e))?;
        let duration = modified
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| format!("Time error for '{}': {}", path, e))?;
        Ok(duration.as_millis() as u64)
    })
}

#[tauri::command]
pub async fn get_file_modified_time(path: String) -> Result<u64, String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_get_file_modified_time(&p))
        .await
        .map_err(|e| format!("get_file_modified_time blocking task join error: {e}"))?
}

/// Core logic for `get_file_size`, callable from both Tauri commands and Axum handlers.
pub fn do_get_file_size(path: &str) -> Result<u64, String> {
    run_guarded("get_file_size", || {
        let path = resolve_project_storage_path(path);
        let metadata = fs::metadata(&path)
            .map_err(|e| format!("Failed to get metadata for '{}': {}", path, e))?;
        Ok(metadata.len())
    })
}

#[tauri::command]
pub async fn get_file_size(path: String) -> Result<u64, String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_get_file_size(&p))
        .await
        .map_err(|e| format!("get_file_size blocking task join error: {e}"))?
}

/// Core logic for `get_file_md5`, callable from both Tauri commands and Axum handlers.
/// Compute MD5 hash of a file. Returns the hex-encoded hash string.
pub fn do_get_file_md5(path: &str) -> Result<String, String> {
    use md5::{Digest, Md5};
    run_guarded("get_file_md5", || {
        let path = resolve_project_storage_path(path);
        let mut file = fs::File::open(&path)
            .map_err(|e| format!("Failed to open file '{}': {}", path, e))?;
        let mut hasher = Md5::new();
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let read = file
                .read(&mut buffer)
                .map_err(|e| format!("Failed to read file '{}': {}", path, e))?;
            if read == 0 {
                break;
            }
            hasher.update(&buffer[..read]);
        }
        let result = hasher.finalize();
        Ok(format!("{:x}", result))
    })
}

#[tauri::command]
pub async fn get_file_md5(path: String) -> Result<String, String> {
    let p = path.clone();
    tauri::async_runtime::spawn_blocking(move || do_get_file_md5(&p))
        .await
        .map_err(|e| format!("get_file_md5 blocking task join error: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    #[cfg(windows)]
    #[test]
    fn file_commands_read_and_copy_windows_extended_paths() {
        let fixture = tempfile::tempdir().unwrap();
        let root = fixture.path().canonicalize().unwrap();
        let source = root.join("QMaiWrite CE");
        let target = root.join("Skill 导出");
        fs::create_dir(&source).unwrap();
        fs::write(source.join("SKILL.md"), "随包 Skill").unwrap();

        let skill_file = source.join("SKILL.md").to_string_lossy().replace('\\', "/");
        assert!(skill_file.starts_with("//?/"));
        assert!(do_file_exists(&skill_file).unwrap());
        assert_eq!(do_read_file(&skill_file).unwrap(), "随包 Skill");

        let target_path = target.to_string_lossy().replace('\\', "/");
        do_copy_directory(&source.to_string_lossy(), &target_path).unwrap();
        assert_eq!(fs::read_to_string(target.join("SKILL.md")).unwrap(), "随包 Skill");
        assert_eq!(resolve_project_storage_path("//server/share/SKILL.md"), r"\\server\share\SKILL.md");
        assert_eq!(resolve_project_storage_path("//?/UNC/server/share/SKILL.md"), r"\\?\UNC\server\share\SKILL.md");
    }

    #[test]
    fn resource_and_executable_directories_keep_the_first_application_path() {
        let fixture = tempfile::tempdir().unwrap();
        assert_eq!(get_resource_dir().unwrap_err(), "Resource directory not set");
        set_resource_dir_hint(fixture.path().join("bundled resources"));
        set_resource_dir_hint(fixture.path().join("duplicate initialization"));
        assert_eq!(
            Path::new(&get_resource_dir().unwrap()),
            fixture.path().join("bundled resources")
        );
        let executable = std::env::current_exe().unwrap();
        assert_eq!(Path::new(&get_executable_dir().unwrap()), executable.parent().unwrap());
    }

    #[tokio::test]
    async fn file_commands_keep_existing_data_when_a_path_component_is_a_file() {
        let fixture = tempfile::tempdir().unwrap();
        let path = |name: &str| fixture.path().join(name).to_string_lossy().into_owned();
        let source = path("source");
        let blocked = path("blocked");
        let nested = path("blocked/chapter.md");
        fs::write(&source, "原稿").unwrap();
        fs::write(&blocked, "原有数据").unwrap();
        fs::create_dir(fixture.path().join("directory")).unwrap();
        fs::write(fixture.path().join("directory/稿件.md"), "目录原稿").unwrap();

        assert!(write_file(nested.clone(), "应失败".into()).await.unwrap_err().contains("parent"));
        assert!(write_file_if_absent(nested.clone(), "应失败".into()).await.unwrap_err().contains("parent"));
        assert!(write_file_atomic(nested.clone(), "应失败".into()).await.unwrap_err().contains("parent"));
        assert!(copy_file(source.clone(), nested.clone()).await.unwrap_err().contains("parent"));
        assert!(copy_file(path("missing"), path("copy")).await.unwrap_err().contains("Failed to copy"));
        assert!(copy_directory(path("directory"), blocked.clone()).await.unwrap_err().contains("Failed to create dir"));
        assert!(create_directory(nested.clone()).await.is_err());
        assert!(list_directory(blocked.clone(), None, None).await.is_err());
        assert!(remove_empty_directory(blocked.clone()).await.is_err());
        assert!(delete_file(path("missing")).await.is_err());
        assert!(move_path_if_absent(source.clone(), fixture.path().to_string_lossy().into_owned()).await.is_err());
        assert_eq!(read_file(source).await.unwrap(), "原稿");
        assert_eq!(read_file(blocked).await.unwrap(), "原有数据");
        assert_eq!(read_file(path("directory/稿件.md")).await.unwrap(), "目录原稿");
        assert!(!file_exists(nested).await.unwrap());
        assert!(!file_exists(path("copy")).await.unwrap());
    }

    #[tokio::test]
    async fn file_commands_report_binary_previews_and_read_failures() {
        let fixture = tempfile::tempdir().unwrap();
        let path = |name: &str| fixture.path().join(name).to_string_lossy().into_owned();
        fs::write(path("cover.png"), vec![0; 1024]).unwrap();
        fs::write(path("arrival.mp3"), vec![0; 1024 * 1024]).unwrap();
        fs::write(path("journal.doc"), [0, 12]).unwrap();
        fs::write(path("journal.epub"), [0, 12]).unwrap();
        fs::write(path("unsupported.dat"), [0xff, 0xff]).unwrap();
        fs::write(path("text.custom"), "船期变更").unwrap();
        assert_eq!(
            read_file(path("cover.png")).await.unwrap(),
            "[Image: cover.png (1.0 KB)]"
        );
        assert_eq!(
            read_file(path("arrival.mp3")).await.unwrap(),
            "[Media: arrival.mp3 (1.0 MB)]"
        );
        assert_eq!(
            read_file(path("journal.doc")).await.unwrap_err(),
            UNSUPPORTED_OFFICE_FILE
        );
        assert!(read_file(path("journal.epub"))
            .await
            .unwrap()
            .contains("text extraction not supported"));
        assert_eq!(read_file(path("text.custom")).await.unwrap(), "船期变更");
        assert!(read_file(path("unsupported.dat"))
            .await
            .unwrap_err()
            .contains("non-UTF-8"));
        assert!(read_file(path("missing.custom"))
            .await
            .unwrap_err()
            .contains("does not exist"));
    }

    #[tokio::test]
    async fn atomic_write_and_metadata_use_the_same_project_storage_path() {
        let fixture = tempfile::tempdir().unwrap();
        let qm = fixture.path().join("QM");
        fs::create_dir(&qm).unwrap();
        let virtual_path = fixture.path().join("wiki/chapters/hello.md");
        let path = virtual_path.to_string_lossy().into_owned();
        write_file_atomic(path.clone(), "hello".into())
            .await
            .unwrap();
        assert_eq!(fs::read(qm.join("chapters/hello.md")).unwrap(), b"hello");
        assert_eq!(read_file(path.clone()).await.unwrap(), "hello");
        assert_eq!(get_file_size(path.clone()).await.unwrap(), 5);
        assert_eq!(
            get_file_md5(path.clone()).await.unwrap(),
            "5d41402abc4b2a76b9719d911017c592"
        );
        assert!(get_file_modified_time(path.clone()).await.unwrap() > 0);
        assert!(file_exists(path.clone()).await.unwrap());

        let existing_folder = qm.join("chapters/preexisting.md");
        fs::create_dir(&existing_folder).unwrap();
        fs::write(existing_folder.join("retained"), b"stable").unwrap();
        let conflict = fixture
            .path()
            .join("wiki/chapters/preexisting.md")
            .to_string_lossy()
            .into_owned();
        assert!(write_file_atomic(conflict, "should fail".into())
            .await
            .unwrap_err()
            .contains("Failed to move temp file"));
        assert_eq!(
            fs::read(existing_folder.join("retained")).unwrap(),
            b"stable"
        );
        assert!(fs::read_dir(qm.join("chapters")).unwrap().all(|entry| {
            !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .ends_with(".tmp")
        }));
        let missing = fixture
            .path()
            .join("wiki/chapters/missing.md")
            .to_string_lossy()
            .into_owned();
        assert!(get_file_size(missing.clone()).await.is_err());
        assert!(get_file_md5(missing.clone()).await.is_err());
        assert!(get_file_modified_time(missing).await.is_err());
    }

    #[tokio::test]
    async fn related_pages_use_source_fields_and_skip_control_pages_for_both_layouts() {
        for directory in ["wiki", "QM"] {
            let fixture = tempfile::tempdir().unwrap();
            let root = fixture.path().join(directory);
            let project = fixture.path().to_string_lossy().into_owned();
            assert!(
                find_related_wiki_pages(project.clone(), "port.2026.md".into())
                    .await
                    .unwrap()
                    .is_empty()
            );
            fs::create_dir_all(root.join("references")).unwrap();
            fs::create_dir(root.join("sources")).unwrap();
            for (path, content) in [
                (
                    "references/quoted.md",
                    "---\nsources: ['PORT.2026.MD']\n---\n# Quoted",
                ),
                (
                    "references/multiline.md",
                    "---\nsources:\n  - other.md\n  - port.2026.md\n---\n# Multiline",
                ),
                (
                    "references/title.md",
                    "---\ntitle: port.2026.md\nsources:\n  - other.md\n---\n# Unrelated",
                ),
                (
                    "references/description.md",
                    "---\nsources:\n  - other.md\ndescription: port.2026.md\n---\n# Unrelated",
                ),
                ("sources/port.2026-notes.md", "# Source notes"),
                ("index.md", "---\nsources: ['port.2026.md']\n---"),
                ("log.md", "---\nsources: ['port.2026.md']\n---"),
                ("overview.md", "---\nsources: ['port.2026.md']\n---"),
                (
                    "references/notes.txt",
                    "---\nsources: ['port.2026.md']\n---",
                ),
            ] {
                fs::write(root.join(path), content).unwrap();
            }
            let mut actual = find_related_wiki_pages(project, "raw/sources/port.2026.md".into())
                .await
                .unwrap();
            let mut expected = [
                "references/quoted.md",
                "references/multiline.md",
                "sources/port.2026-notes.md",
            ]
            .map(|name| {
                fixture
                    .path()
                    .join("wiki")
                    .join(name)
                    .to_string_lossy()
                    .replace('\\', "/")
            });
            for path in &mut actual {
                *path = path.replace('\\', "/");
            }
            expected.sort();
            actual.sort();
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn markdown_batch_keeps_order_missing_files_and_legacy_encoding() {
        tauri::async_runtime::block_on(async {
            let root = tempfile::tempdir().unwrap();
            let qm = root.path().join("QM");
            fs::create_dir(&qm).unwrap();
            fs::write(qm.join("页.md"), [0xD6, 0xD0]).unwrap();
            fs::write(qm.join("空.md"), "").unwrap();
            let paths = ["页.md", "缺.md", "空.md"].map(|name| {
                root.path().join("wiki").join(name).to_string_lossy().into_owned()
            });
            assert_eq!(read_markdown_batch(paths.to_vec()).await.unwrap(),
                vec![Some("中".into()), None, Some(String::new())]);
            assert!(read_markdown_batch(vec!["页.md".into(); 129]).await.is_err());
        });
    }

    #[tokio::test]
    async fn metadata_alias_prefers_migrated_files_and_preserves_legacy_only_data() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path();
        let legacy = root.join(".llm-wiki");
        let current = root.join(".qmai");
        fs::create_dir(&legacy).unwrap();
        fs::create_dir(&current).unwrap();
        fs::write(legacy.join("settings.json"), "旧配置").unwrap();
        fs::write(current.join("settings.json"), "迁移后配置").unwrap();
        fs::write(legacy.join("notes.md"), b"\xEF\xBB\xBF# Legacy notes\n").unwrap();
        let path = |name: &str| legacy.join(name).to_string_lossy().into_owned();

        assert_eq!(read_file(path("settings.json")).await.unwrap(), "迁移后配置");
        assert_eq!(read_file(path("notes.md")).await.unwrap(), "# Legacy notes\n");
        assert!(write_file_if_absent(path("new.json"), "新建配置".into()).await.unwrap());
        assert_eq!(fs::read_to_string(current.join("new.json")).unwrap(), "新建配置");
        assert!(!legacy.join("new.json").exists());
        assert_eq!(fs::read_to_string(legacy.join("settings.json")).unwrap(), "旧配置");
        assert_eq!(read_markdown_batch(vec![path("notes.md")]).await.unwrap(), vec![Some("# Legacy notes\n".into())]);
    }

    #[tokio::test]
    async fn directory_copy_conflict_reports_the_source_and_preserves_destination_entries() {
        let temp = tempfile::tempdir().unwrap();
        let input = temp.path().join("input");
        let output = temp.path().join("QM");
        fs::create_dir(&input).unwrap();
        fs::create_dir_all(output.join("记录.md")).unwrap();
        fs::write(input.join("记录.md"), "原作者记录").unwrap();
        fs::write(output.join("记录.md/保留"), "目标仍有文件").unwrap();
        fs::write(output.join("note.txt"), "其他备注").unwrap();
        let virtual_output = temp.path().join("wiki").to_string_lossy().into_owned();
        let result = copy_directory(input.to_string_lossy().into_owned(), virtual_output).await;
        let error = result.unwrap_err();
        assert!(error.contains("Failed to copy") && error.contains("记录.md"));
        assert_eq!(fs::read_to_string(input.join("记录.md")).unwrap(), "原作者记录");
        assert_eq!(fs::read_to_string(output.join("记录.md/保留")).unwrap(), "目标仍有文件");
        let entries = list_directory(temp.path().to_string_lossy().into_owned(), None, None).await.unwrap();
        assert_eq!(entries[0].name, "QM");
        assert!(entries[0].path.ends_with("/wiki"));
        let nodes = entries[0].children.as_ref().unwrap();
        assert_eq!(nodes.iter().map(|item| item.name.as_str()).collect::<Vec<_>>(), ["记录.md", "note.txt"]);
        assert_eq!(fs::read_to_string(output.join("note.txt")).unwrap(), "其他备注");
    }

    #[test]
    fn folder_commands_preserve_legacy_and_virtual_projects() {
        tauri::async_runtime::block_on(async {
            for layout in ["wiki", "QM"] {
                let tmp = tempfile::tempdir().unwrap();
                let real_root = tmp.path().join(layout).join("outlines");
                let virtual_root = tmp.path().join("wiki").join("outlines");
                fs::create_dir_all(real_root.join("旧")).unwrap();
                fs::write(real_root.join("旧/.hidden"), [0, 255]).unwrap();
                let new = virtual_root.join("新").to_str().unwrap().to_owned();
                move_path_if_absent(virtual_root.join("旧").to_str().unwrap().to_owned(), new.clone())
                    .await.unwrap();
                assert_eq!(fs::read(real_root.join("新/.hidden")).unwrap(), [0, 255]);
                assert!(!remove_empty_directory(new.clone()).await.unwrap());
                fs::remove_file(real_root.join("新/.hidden")).unwrap();
                assert!(remove_empty_directory(new).await.unwrap());
                assert!(!real_root.join("新").exists());
            }
        });
    }

    #[test]
    fn atomic_save_accepts_long_chinese_chapter_names() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join(format!("第444章-{}.md", "甲".repeat(80)));
        do_write_file_atomic(&path.to_string_lossy(), "章末").unwrap();
        assert_eq!(fs::read_to_string(path).unwrap(), "章末");
    }

    #[test]
    fn missing_file_read_does_not_create_parent_cache_directory() {
        let root = std::env::temp_dir().join(format!(
            "qmai-missing-read-cache-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let missing_file = root.join("章纲").join("不存在.md");

        assert!(do_read_file(&missing_file.to_string_lossy()).is_err());
        assert!(!root.exists(), "读取不存在的文件不应创建缓存目录");
    }

    #[test]
    fn directory_tree_includes_file_version_metadata() {
        let root = std::env::temp_dir().join(format!(
            "qmai-tree-metadata-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        fs::write(root.join("chapter.md"), b"chapter body").unwrap();

        let nodes = build_tree(&root, 0, 2, false).unwrap();
        let chapter = nodes.iter().find(|node| node.name == "chapter.md").unwrap();

        assert_eq!(chapter.size, Some(12));
        assert!(chapter.mtime_ms.is_some());

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn write_file_if_absent_never_overwrites_an_existing_file() {
        let root = std::env::temp_dir().join(format!(
            "qmai-write-if-absent-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("draft.md");

        assert!(do_write_file_if_absent(&path.to_string_lossy(), "first").unwrap());
        assert!(
            !do_write_file_if_absent(&path.to_string_lossy(), "second").unwrap()
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "first");

        let _ = fs::remove_dir_all(root);
    }

    fn tmp_text_with_bytes(ext: &str, bytes: &[u8]) -> String {
        let dir = std::env::temp_dir();
        let path = dir.join(format!(
            "qmai-text-{}.{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
            ext
        ));
        let mut f = fs::File::create(&path).unwrap();
        f.write_all(bytes).unwrap();
        path.to_string_lossy().to_string()
    }

    #[test]
    fn write_export_file_uses_dialog_path_without_project_path_rewrite() {
        let root = std::env::temp_dir().join(format!(
            "qmai-export-exact-path-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let path = root.join("wiki").join(LEGACY_META_DIR).join("export.txt");
        fs::create_dir_all(path.parent().unwrap()).unwrap();

        do_write_export_file(&path.to_string_lossy(), b"exact-path").unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"exact-path");
        assert!(!root.join("QM").join(".qmai").join("export.txt").exists());
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn write_export_file_atomically_replaces_existing_file() {
        let root = std::env::temp_dir().join(format!(
            "qmai-export-atomic-success-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("export.txt");
        fs::write(&path, b"old-content").unwrap();

        do_write_export_file(&path.to_string_lossy(), b"new-content").unwrap();

        assert_eq!(fs::read(&path).unwrap(), b"new-content");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.path() != path)
            .collect();
        assert!(leftovers.is_empty(), "临时文件未清理: {leftovers:?}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn write_export_file_replace_failure_keeps_old_file_and_removes_temp_file() {
        let root = std::env::temp_dir().join(format!(
            "qmai-export-atomic-failure-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let path = root.join("export.txt");
        fs::write(&path, b"old-content").unwrap();

        let result = do_write_export_file_with_replace(
            &path.to_string_lossy(),
            b"new-content",
            |_temp, _destination| Err("模拟原子替换失败".to_string()),
        );

        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), b"old-content");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.path() != path)
            .collect();
        assert!(leftovers.is_empty(), "临时文件未清理: {leftovers:?}");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn write_export_file_preserves_binary_bytes() {
        let path = std::env::temp_dir().join(format!(
            "qmai-export-center-{}.bin",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let expected = vec![0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x80];

        do_write_export_file(&path.to_string_lossy(), &expected).unwrap();

        assert_eq!(fs::read(&path).unwrap(), expected);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn write_export_file_enforces_64_mib_boundary() {
        assert!(validate_export_base64_length(MAX_EXPORT_BASE64_LENGTH).is_ok());
        let error = validate_export_base64_length(MAX_EXPORT_BASE64_LENGTH + 4).unwrap_err();
        assert!(error.contains("64 MiB"));
    }

    #[tokio::test]
    async fn write_export_file_decodes_base64_before_writing() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("export.bin");
        let destination = path.to_string_lossy().into_owned();
        let expected = vec![0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x80];

        write_export_file(destination.clone(), "UEsDBP8AgA==".into()).await.unwrap();

        assert_eq!(fs::read(&path).unwrap(), expected);
        assert!(write_export_file(destination, "%invalid input%".into())
            .await.unwrap_err().contains("解码失败"));
        assert_eq!(fs::read(&path).unwrap(), expected);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 1);
    }

    #[test]
    fn decode_plain_text_bytes_supports_gbk_chinese_novel_text() {
        let (bytes, _, _) = encoding_rs::GBK.encode("第1章 税银案\n许七安醒来。");
        let decoded = decode_plain_text_bytes(bytes.as_ref());

        assert!(decoded.contains("第1章 税银案"));
        assert!(decoded.contains("许七安醒来"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_file_returns_unsupported_placeholder_for_pdf() {
        let path = tmp_text_with_bytes("pdf", b"%PDF-1.4\n");
        let result = read_file(path.clone()).await.unwrap();
        let _ = fs::remove_file(&path);
        assert!(result.contains("text extraction not supported"));
        assert!(result.contains(".pdf"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn read_file_returns_err_on_missing_file_instead_of_panicking() {
        let result = read_file("/nonexistent/path/that/does/not/exist.txt".to_string()).await;
        assert!(result.is_err());
    }

    // ── collect_related_pages: regression coverage for the three match ─────
    // strategies used by findRelatedWikiPages.
    //
    // Strategy 1: quoted filename anywhere in content
    //               (e.g. `sources: ["test.md"]` inline form)
    // Strategy 2: page lives under wiki/sources/ and starts with file stem
    //               (the source summary page)
    // Strategy 3: filename appears inside the frontmatter's sources BLOCK
    //               (tightened: no longer false-positives on `title:`
    //                `description:` or any other field that happens to
    //                include the filename as a substring)
    //
    // These tests are the regression guard for the Strategy 3 fix — before
    // the tightening, a page whose title included the deleted filename
    // would be surfaced here and then wrongly deleted downstream.

    fn make_wiki(files: &[(&str, &str)]) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("wiki-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        for (rel, body) in files {
            let p = dir.join(rel);
            if let Some(parent) = p.parent() { fs::create_dir_all(parent).unwrap(); }
            fs::write(&p, body).unwrap();
        }
        dir
    }

    fn collect(wiki: &std::path::Path, source: &str) -> Vec<String> {
        let mut out = Vec::new();
        collect_related_pages(wiki, source, &mut out).unwrap();
        // Normalize to the wiki-relative suffix so assertions are
        // independent of the temp prefix.
        let prefix = wiki.to_string_lossy().replace('\\', "/");
        out.into_iter()
            .map(|p| {
                let p = p.replace('\\', "/");
                p.strip_prefix(&format!("{}/", prefix))
                    .map(str::to_string)
                    .unwrap_or(p)
            })
            .collect()
    }

    #[test]
    fn collect_related_strategy1_inline_quoted_sources() {
        let wiki = make_wiki(&[
            (
                "concepts/rope.md",
                "---\ntitle: RoPE\nsources: [\"test.md\"]\n---\nbody\n",
            ),
            (
                "concepts/unrelated.md",
                "---\ntitle: Unrelated\nsources: [\"other.md\"]\n---\nbody\n",
            ),
        ]);
        let mut got = collect(&wiki, "test.md");
        got.sort();
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy1_single_quoted_sources() {
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources: ['test.md']\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy2_source_summary_page() {
        // A page inside wiki/sources/ whose filename starts with the
        // deleted source's stem counts as the source-summary page —
        // kept linked even if its sources field happens to be missing.
        let wiki = make_wiki(&[
            (
                "sources/test.md",
                "---\ntitle: Test Summary\n---\nbody\n",
            ),
            (
                "concepts/unrelated.md",
                "---\ntitle: Unrelated\nsources: [\"other.md\"]\n---\nbody\n",
            ),
        ]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["sources/test.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy3_multi_line_yaml_list() {
        // Multi-line YAML sources block with an unquoted entry — Strategy
        // 1 can't see this (no quotes), Strategy 3 has to walk the
        // sources block line by line.
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources:\n  - test.md\n  - \"other.md\"\ntags: []\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy3_does_not_false_positive_on_title_substring() {
        // Regression guard for the bug we just fixed: a page whose
        // title / description contains the deleted filename MUST NOT
        // be surfaced when its actual sources list is unrelated.
        // Before the fix, the whole frontmatter was substring-scanned
        // and this page would have been returned → downstream delete
        // flow → silent data loss on an innocent page.
        let wiki = make_wiki(&[
            (
                "concepts/rope.md",
                "---\ntitle: Analysis of test.md\ndescription: Discusses test.md in depth\nsources: [\"other.md\"]\n---\nbody\n",
            ),
            (
                "concepts/real-match.md",
                "---\ntitle: Real\nsources: [\"test.md\"]\n---\nbody\n",
            ),
        ]);
        let got = collect(&wiki, "test.md");
        // Only the real-match page is surfaced. The title-substring
        // page is correctly ignored now.
        assert_eq!(got, vec!["concepts/real-match.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_strategy3_stops_at_next_top_level_field() {
        // Scan must stop at the next top-level YAML key so that a
        // filename appearing in a later field (e.g. `notes:`) doesn't
        // get pulled into the sources block.
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources:\n  - other.md\nnotes: See test.md for context\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        // sources block has only other.md; test.md appears in `notes:`
        // which is outside the block — must not match.
        assert!(got.is_empty(), "expected empty, got {got:?}");
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_returns_empty_when_nothing_matches() {
        let wiki = make_wiki(&[(
            "concepts/unrelated.md",
            "---\ntitle: X\nsources: [\"other.md\"]\n---\nbody\n",
        )]);
        let got = collect(&wiki, "nonexistent.md");
        assert!(got.is_empty());
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_skips_index_log_overview() {
        // Listing pages (index.md, log.md, overview.md) reference the
        // filename heavily but should never be returned here — they're
        // cleaned separately via the TS cleanup helpers.
        let wiki = make_wiki(&[
            (
                "index.md",
                "---\ntitle: Index\n---\n- [[Test]]\nsources: [\"test.md\"]\n",
            ),
            (
                "log.md",
                "---\ntitle: Log\n---\nIngested test.md on 2026-01-01\n",
            ),
            (
                "overview.md",
                "---\ntitle: Overview\n---\nCovers test.md and other.md\n",
            ),
            (
                "concepts/real.md",
                "---\ntitle: Real\nsources: [\"test.md\"]\n---\nbody\n",
            ),
        ]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/real.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    #[test]
    fn collect_related_case_insensitive_filename_match() {
        let wiki = make_wiki(&[(
            "concepts/rope.md",
            "---\ntitle: RoPE\nsources: [\"Test.md\"]\n---\nbody\n",
        )]);
        let got = collect(&wiki, "test.md");
        assert_eq!(got, vec!["concepts/rope.md"]);
        let _ = fs::remove_dir_all(&wiki);
    }

    // ── copy_directory: folder import recursion + filtering ──────────
    //
    // The folder-import flow on the JS side calls this command and
    // expects:
    //   1. Recursion goes ALL the way down (no depth cap) — users
    //      drop trees with arbitrary nesting and every file inside
    //      should reach the wiki.
    //   2. Dotfiles / dot-directories are skipped (`.git`, `.cache`,
    //      `.DS_Store`) — otherwise a folder with a `.git/` would
    //      import megabytes of git plumbing as "source files."
    //   3. Returned paths are FLAT (one entry per file, regardless
    //      of depth) and use forward slashes (the JS layer normalizes
    //      everything to `/` before doing path comparisons).
    //
    // These are exactly the invariants `handleImportFolder` in
    // sources-view.tsx assumes — pinning them here keeps a future
    // refactor of the recursive copier from silently breaking the
    // folder import button.

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "llmwiki-copydir-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn copy_fixture_directory(src: &Path, dest: &Path) -> Vec<String> {
        do_copy_directory(src.to_str().unwrap(), dest.to_str().unwrap()).unwrap()
    }

    #[tokio::test]
    async fn file_commands_round_trip_content_and_metadata() {
        let root = tempfile::tempdir().unwrap();
        let nested = root.path().join("records/subdir");
        let original = nested.join("draft.txt").to_str().unwrap().to_owned();
        let backup = root.path().join("backup.txt").to_str().unwrap().to_owned();

        create_directory(nested.to_str().unwrap().to_owned()).await.unwrap();
        assert!(!file_exists(original.clone()).await.unwrap());
        assert!(write_file_if_absent(original.clone(), "hello".into()).await.unwrap());
        assert!(!write_file_if_absent(original.clone(), "overwrite".into()).await.unwrap());
        copy_file(original.clone(), backup.clone()).await.unwrap();
        assert_eq!(read_file(backup.clone()).await.unwrap(), "hello");
        assert_eq!(get_file_size(backup.clone()).await.unwrap(), 5);
        assert_eq!(
            get_file_md5(backup.clone()).await.unwrap(),
            "5d41402abc4b2a76b9719d911017c592"
        );
        assert!(get_file_modified_time(backup.clone()).await.unwrap() > 0);

        write_file_atomic(original.clone(), "已保存".into()).await.unwrap();
        assert_eq!(read_file(original.clone()).await.unwrap(), "已保存");
        assert_eq!(read_file(backup.clone()).await.unwrap(), "hello");
        delete_file(backup.clone()).await.unwrap();
        assert!(!file_exists(backup).await.unwrap());
    }

    #[tokio::test]
    async fn directory_commands_report_hidden_entries_and_respect_depth() {
        let root = tempfile::tempdir().unwrap();
        let source = root.path().join("materials");
        fs::create_dir_all(source.join("nested")).unwrap();
        fs::write(source.join("nested/leaf.txt"), "资料").unwrap();
        fs::write(source.join(".hidden"), "标记").unwrap();
        let path = source.to_str().unwrap().to_owned();

        let shallow = list_directory(path.clone(), None, Some(1)).await.unwrap();
        assert_eq!(shallow.len(), 1);
        assert_eq!(shallow[0].name, "nested");
        assert!(shallow[0].children.is_none());
        let full = list_directory(path.clone(), Some(true), None).await.unwrap();
        assert_eq!(full[0].children.as_ref().unwrap()[0].name, "leaf.txt");
        assert_eq!(full[1].name, ".hidden");

        let destination = root.path().join("copy");
        let copied = copy_directory(path, destination.to_str().unwrap().to_owned()).await.unwrap();
        assert_eq!(copied.len(), 1);
        assert!(copied[0].ends_with("/copy/nested/leaf.txt"));
        assert_eq!(fs::read_to_string(destination.join("nested/leaf.txt")).unwrap(), "资料");
        assert!(!destination.join(".hidden").exists());
        assert!(do_copy_directory(copied[0].as_str(), source.to_str().unwrap())
            .unwrap_err()
            .contains("is not a directory"));
    }

    #[tokio::test]
    async fn moving_a_file_and_removing_empty_directories_preserves_other_content() {
        let root = tempfile::tempdir().unwrap();
        let folder = root.path().join("drafts");
        fs::create_dir(&folder).unwrap();
        let folder_path = folder.to_str().unwrap().to_owned();
        let original = folder.join("original.md").to_str().unwrap().to_owned();
        let destination = root.path().join("new.md").to_str().unwrap().to_owned();
        write_file(original.clone(), "内容".into()).await.unwrap();

        assert!(!remove_empty_directory(folder_path.clone()).await.unwrap());
        write_file(destination.clone(), "已有文件".into()).await.unwrap();
        assert!(move_path_if_absent(original.clone(), destination.clone()).await.is_err());
        assert_eq!(read_file(original.clone()).await.unwrap(), "内容");
        assert_eq!(read_file(destination.clone()).await.unwrap(), "已有文件");
        delete_file(destination.clone()).await.unwrap();

        move_path_if_absent(original.clone(), destination.clone()).await.unwrap();
        assert!(!file_exists(original).await.unwrap());
        assert_eq!(read_file(destination).await.unwrap(), "内容");
        assert!(remove_empty_directory(folder_path.clone()).await.unwrap());
        assert!(remove_empty_directory(folder_path.clone()).await.unwrap());
        assert!(!file_exists(folder_path).await.unwrap());
    }

    #[test]
    fn copy_directory_recurses_arbitrary_depth() {
        let src = make_temp_dir("src-deep");
        // Build /src/a/b/c/d/e/leaf.txt — five levels under root.
        let leaf_dir = src.join("a/b/c/d/e");
        std::fs::create_dir_all(&leaf_dir).unwrap();
        std::fs::write(leaf_dir.join("leaf.txt"), b"deep content").unwrap();
        // Plus a top-level file to ensure root files come along too.
        std::fs::write(src.join("top.md"), b"# top").unwrap();

        let dest = make_temp_dir("dest-deep");
        let copied = copy_fixture_directory(&src, &dest);

        assert_eq!(copied.len(), 2, "expected two files, got: {:?}", copied);
        // Deep file made it across with full nesting preserved.
        let leaf_dest = dest.join("a/b/c/d/e/leaf.txt");
        assert!(leaf_dest.exists(), "deep leaf.txt missing at {:?}", leaf_dest);
        assert_eq!(std::fs::read(&leaf_dest).unwrap(), b"deep content");
        // Top-level file too.
        assert!(dest.join("top.md").exists());
        // Returned paths are forward-slashed and absolute.
        for p in &copied {
            assert!(!p.contains('\\'), "path should be /-normalized: {p}");
            assert!(Path::new(p).is_absolute(), "path should be absolute: {p}");
        }

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn copy_directory_skips_dotfiles_and_dot_directories() {
        let src = make_temp_dir("src-dots");
        // Visible content:
        std::fs::write(src.join("keep.md"), b"keep me").unwrap();
        std::fs::create_dir_all(src.join("subdir")).unwrap();
        std::fs::write(src.join("subdir/keep2.md"), b"keep me too").unwrap();
        // Things that must be skipped:
        std::fs::write(src.join(".DS_Store"), b"junk").unwrap();
        std::fs::create_dir_all(src.join(".git/objects")).unwrap();
        std::fs::write(src.join(".git/HEAD"), b"ref: refs/heads/main").unwrap();
        std::fs::write(src.join(".git/objects/abc"), b"\x78\x9c").unwrap();
        std::fs::write(src.join(".env"), b"SECRET=foo").unwrap();
        // Sneaky one: a dot-prefixed dir nested inside a normal dir
        // should ALSO be skipped (the dotfile rule applies at every
        // recursion level, not just the top).
        std::fs::create_dir_all(src.join("subdir/.cache")).unwrap();
        std::fs::write(src.join("subdir/.cache/blob"), b"cache").unwrap();

        let dest = make_temp_dir("dest-dots");
        let copied = copy_fixture_directory(&src, &dest);

        assert_eq!(
            copied.len(),
            2,
            "should copy only the 2 visible files, got: {:?}",
            copied,
        );
        assert!(dest.join("keep.md").exists());
        assert!(dest.join("subdir/keep2.md").exists());
        // Dot-stuff must NOT be on disk in the destination.
        assert!(!dest.join(".DS_Store").exists());
        assert!(!dest.join(".git").exists());
        assert!(!dest.join(".env").exists());
        assert!(!dest.join("subdir/.cache").exists());

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn copy_directory_returns_flat_list_with_forward_slashes() {
        let src = make_temp_dir("src-flat");
        std::fs::create_dir_all(src.join("year/2024/q3")).unwrap();
        std::fs::write(src.join("year/2024/q3/report.pdf"), b"%PDF-fake").unwrap();
        std::fs::write(src.join("year/2024/notes.md"), b"# notes").unwrap();

        let dest = make_temp_dir("dest-flat");
        let copied = copy_fixture_directory(&src, &dest);

        // Both files in the flat list, ordered by file-system traversal
        // (we don't care about exact order, but every entry must be
        // forward-slashed and end with the expected filename).
        let names: Vec<String> = copied
            .iter()
            .map(|p| Path::new(p).file_name().unwrap().to_string_lossy().to_string())
            .collect();
        assert!(names.contains(&"report.pdf".to_string()));
        assert!(names.contains(&"notes.md".to_string()));
        assert_eq!(copied.len(), 2);
        for p in &copied {
            assert!(p.contains('/'), "should contain at least one /: {p}");
            assert!(!p.contains('\\'), "should NOT contain \\: {p}");
        }

        let _ = std::fs::remove_dir_all(&src);
        let _ = std::fs::remove_dir_all(&dest);
    }

    #[test]
    fn read_file_uses_fresh_legacy_text_cache_and_ignores_stale_cache() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::Builder::new().suffix(".txt").tempfile_in(root.path()).unwrap();
        let path = source.path();
        let (gbk, _, _) = encoding_rs::GBK.encode("原文");
        fs::write(path, gbk).unwrap();
        let read = || do_read_file(path.to_str().unwrap()).unwrap();
        assert_eq!(read(), "原文");

        let cache_dir = root.path().join(".cache");
        assert!(!cache_dir.exists());
        fs::create_dir(&cache_dir).unwrap();
        let cache = cache_dir.join(format!("{}.txt", path.file_name().unwrap().to_str().unwrap()));
        fs::write(&cache, "历史缓存").unwrap();
        assert_eq!(read(), "历史缓存");

        fs::File::options().write(true).open(&cache).unwrap()
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(86_400)).unwrap();
        assert_eq!(read(), "原文");
    }

    #[test]
    fn office_files_are_rejected_even_with_previously_cached_text() {
        let root = tempfile::tempdir().unwrap();
        let cache_dir = root.path().join(".cache");
        fs::create_dir(&cache_dir).unwrap();
        for filename in [
            "chapter.DOC", "chapter.docx", "sheet.xls", "sheet.xlsx", "slides.ppt",
            "slides.pptx", "outline.odt", "sheet.ods", "slides.odp", "outline.rtf",
        ] {
            let path = root.path().join(filename);
            fs::write(&path, b"old document").unwrap();
            fs::write(cache_dir.join(format!("{filename}.txt")), "旧版提取的正文").unwrap();
            assert_eq!(read_cache(&path).as_deref(), Some("旧版提取的正文"));

            let path = path.to_str().unwrap();
            assert_eq!(do_read_file(path).unwrap_err(), UNSUPPORTED_OFFICE_FILE);
        }
    }
}

/// Core logic for `get_executable_dir`, callable from both Tauri commands and Axum handlers.
pub fn do_get_executable_dir() -> Result<String, String> {
    run_guarded("get_executable_dir", || {
        let exe = std::env::current_exe()
            .map_err(|e| format!("Failed to get executable path: {}", e))?;
        let dir = exe.parent()
            .ok_or_else(|| "Failed to get executable directory".to_string())?;
        Ok(dir.to_string_lossy().into_owned())
    })
}

#[tauri::command]
pub fn get_executable_dir() -> Result<String, String> {
    do_get_executable_dir()
}

/// Core logic for `get_resource_dir`, callable from both Tauri commands and Axum handlers.
pub fn do_get_resource_dir() -> Result<String, String> {
    run_guarded("get_resource_dir", || {
        if let Some(dir) = RESOURCE_DIR_HINT.get() {
            Ok(dir.to_string_lossy().into_owned())
        } else {
            Err("Resource directory not set".to_string())
        }
    })
}

#[tauri::command]
pub fn get_resource_dir() -> Result<String, String> {
    do_get_resource_dir()
}
