//! Native library access: the folder/file picker, folder scans, file checks and ranged reads.
//!
//! The library stores file *paths*: files are read from disk when they are scanned or played,
//! never copied into the app's own storage. VELIQ is not sandboxed, so paths stay readable
//! across launches (macOS asks once per protected folder such as Downloads).

use serde::Serialize;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tauri::AppHandle;
use tauri_plugin_dialog::DialogExt;

/// One file found by a scan.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScanEntry {
    /// Absolute path.
    pub path: String,
    /// Path relative to the parent of the scanned root ("Album/Disc 1/01 Track.flac"), the same
    /// form a browser folder picker reports, so libraries imported either way match.
    pub rel: String,
    pub size: u64,
    pub modified_ms: f64,
}

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub size: u64,
    pub modified_ms: f64,
}

const MAX_DEPTH: usize = 32;

fn modified_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |d| d.as_secs_f64() * 1000.0)
}

fn wanted(name: &str, exts: &[String]) -> bool {
    if name.starts_with('.') {
        return false; // dotfiles, macOS "._" resource forks
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase()).unwrap_or_default();
    ext == "cue" || exts.iter().any(|e| e.eq_ignore_ascii_case(&ext))
}

fn walk(dir: &Path, rel: &str, depth: usize, exts: &[String], out: &mut Vec<ScanEntry>) {
    if depth > MAX_DEPTH {
        return;
    }
    let Ok(read) = fs::read_dir(dir) else { return };
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        // symlink_metadata: never follow links into loops
        let Ok(meta) = entry.path().symlink_metadata() else { continue };
        let child_rel = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
        if meta.is_dir() {
            if !name.starts_with('.') {
                walk(&entry.path(), &child_rel, depth + 1, exts, out);
            }
        } else if meta.is_file() && wanted(&name, exts) {
            out.push(ScanEntry {
                path: entry.path().to_string_lossy().into_owned(),
                rel: child_rel,
                size: meta.len(),
                modified_ms: modified_ms(&meta),
            });
        }
    }
}

/// Every audio file (with one of `exts`) and CUE sheet in `paths`: folders are walked
/// recursively, files are taken as they are.
pub fn scan(paths: &[String], exts: &[String]) -> Vec<ScanEntry> {
    let mut out = Vec::new();
    for p in paths {
        let path = PathBuf::from(p);
        let Ok(meta) = fs::metadata(&path) else { continue };
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        if meta.is_dir() {
            walk(&path, &name, 0, exts, &mut out);
        } else if meta.is_file() && wanted(&name, exts) {
            out.push(ScanEntry { path: p.clone(), rel: name, size: meta.len(), modified_ms: modified_ms(&meta) });
        }
    }
    out
}

pub fn stat(paths: &[String]) -> Vec<Option<FileStat>> {
    paths
        .iter()
        .map(|p| {
            fs::metadata(p)
                .ok()
                .filter(|m| m.is_file())
                .map(|m| FileStat { size: m.len(), modified_ms: modified_ms(&m) })
        })
        .collect()
}

/// Up to `len` bytes from `start` (fewer at the end of the file).
pub fn read_range_bytes(path: &str, start: u64, len: u64) -> Result<Vec<u8>, String> {
    let mut f = fs::File::open(path).map_err(|e| format!("cannot open “{path}”: {e}"))?;
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = Vec::with_capacity(len.min(64 << 20) as usize);
    f.take(len).read_to_end(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
}

/// Native picker: one folder (`folder`) or several files. Empty when cancelled.
#[tauri::command]
pub async fn pick_library(app: AppHandle, folder: bool, exts: Vec<String>) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let dialog = app.dialog().file();
        let picked = if folder {
            dialog.blocking_pick_folder().map(|p| vec![p])
        } else {
            let mut all: Vec<&str> = exts.iter().map(String::as_str).collect();
            all.push("cue");
            dialog.add_filter("Audio", &all).blocking_pick_files()
        };
        picked
            .unwrap_or_default()
            .into_iter()
            .filter_map(|p| p.into_path().ok())
            .map(|p| p.to_string_lossy().into_owned())
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn scan_paths(paths: Vec<String>, exts: Vec<String>) -> Result<Vec<ScanEntry>, String> {
    tauri::async_runtime::spawn_blocking(move || scan(&paths, &exts))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn stat_paths(paths: Vec<String>) -> Result<Vec<Option<FileStat>>, String> {
    tauri::async_runtime::spawn_blocking(move || stat(&paths))
        .await
        .map_err(|e| e.to_string())
}

/// Raw bytes (an ArrayBuffer in the webview): headers, tags and CUE sheets.
#[tauri::command]
pub async fn read_range(path: String, start: u64, len: u64) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || read_range_bytes(&path, start, len))
        .await
        .map_err(|e| e.to_string())??;
    Ok(tauri::ipc::Response::new(bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("veliq-scan-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn scans_folders_recursively_with_browser_style_relative_paths() {
        let root = tempdir("walk").join("Album");
        fs::create_dir_all(root.join("Disc 2")).unwrap();
        fs::create_dir_all(root.join(".hidden")).unwrap();
        fs::write(root.join("01 One.flac"), b"abc").unwrap();
        fs::write(root.join("Disc 2/01 Two.FLAC"), b"abcd").unwrap();
        fs::write(root.join("album.cue"), b"FILE").unwrap();
        fs::write(root.join("cover.jpg"), b"x").unwrap();
        fs::write(root.join("._01 One.flac"), b"x").unwrap();
        fs::write(root.join(".hidden/x.flac"), b"x").unwrap();
        let exts = vec!["flac".to_string(), "wav".to_string()];
        let mut found = scan(&[root.to_string_lossy().into_owned()], &exts);
        found.sort_by(|a, b| a.rel.cmp(&b.rel));
        let rels: Vec<&str> = found.iter().map(|e| e.rel.as_str()).collect();
        assert_eq!(rels, ["Album/01 One.flac", "Album/Disc 2/01 Two.FLAC", "Album/album.cue"]);
        assert_eq!(found[1].size, 4);
        assert!(found[0].path.ends_with("01 One.flac"));
        // a single file is taken as it is
        let one = scan(&[found[0].path.clone()], &exts);
        assert_eq!(one[0].rel, "01 One.flac");
        // stat and ranged reads
        let st = stat(&[found[1].path.clone(), root.join("gone.flac").to_string_lossy().into_owned()]);
        assert_eq!(st[0].as_ref().map(|s| s.size), Some(4));
        assert!(st[1].is_none());
        assert_eq!(read_range_bytes(&found[1].path, 1, 2).unwrap(), b"bc");
        assert_eq!(read_range_bytes(&found[1].path, 2, 100).unwrap(), b"cd");
    }
}
