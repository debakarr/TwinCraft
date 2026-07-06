use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EntryStatus {
    Equal,
    Different,
    LeftOnly,
    RightOnly,
    LeftNewer,
    RightNewer,
    LeftOrphan,
    RightOrphan,
    FolderEqual,
    FolderDifferent,
    FolderLeftOnly,
    FolderRightOnly,
    Skipped,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderEntry {
    pub name: String,
    pub relative_path: String,
    pub is_directory: bool,
    pub status: EntryStatus,
    pub left_size: Option<u64>,
    pub right_size: Option<u64>,
    pub left_modified: Option<i64>,
    pub right_modified: Option<i64>,
    pub left_path: Option<String>,
    pub right_path: Option<String>,
    pub children: Vec<FolderEntry>,
    pub has_children: bool,
    pub left_crc: Option<u32>,
    pub right_crc: Option<u32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderCompareOptions {
    pub compare_contents: bool,
    pub include_hidden: bool,
    pub include_subfolders: bool,
    pub file_filter: Option<String>,
    pub exclude_filter: Option<String>,
    pub respect_case: bool,
}

impl Default for FolderCompareOptions {
    fn default() -> Self {
        Self {
            compare_contents: false,
            include_hidden: true,
            include_subfolders: true,
            file_filter: None,
            exclude_filter: None,
            respect_case: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FolderCompareResult {
    pub entries: Vec<FolderEntry>,
    pub stats: FolderStats,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct FolderStats {
    pub equal: usize,
    pub different: usize,
    pub left_only: usize,
    pub right_only: usize,
    pub left_newer: usize,
    pub right_newer: usize,
    pub folders_compared: usize,
}

fn matches_filter(name: &str, filter: &str) -> bool {
    if filter.is_empty() || filter == "*" {
        return true;
    }
    let patterns: Vec<&str> = filter.split(';').map(|s| s.trim()).collect();
    for pat in patterns {
        if glob_match(pat, name) {
            return true;
        }
    }
    false
}

fn glob_match(pattern: &str, text: &str) -> bool {
    let pat: Vec<char> = pattern.chars().collect();
    let txt: Vec<char> = text.chars().collect();
    glob_helper(&pat, 0, &txt, 0)
}

fn glob_helper(pat: &[char], pi: usize, txt: &[char], ti: usize) -> bool {
    if pi == pat.len() {
        return ti == txt.len();
    }
    match pat[pi] {
        '*' => {
            for i in ti..=txt.len() {
                if glob_helper(pat, pi + 1, txt, i) {
                    return true;
                }
            }
            false
        }
        '?' => ti < txt.len() && glob_helper(pat, pi + 1, txt, ti + 1),
        c => ti < txt.len() && txt[ti] == c && glob_helper(pat, pi + 1, txt, ti + 1),
    }
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.') && name != "." && name != ".."
}

fn should_skip(name: &str, opts: &FolderCompareOptions) -> bool {
    if !opts.include_hidden && is_hidden(name) {
        return true;
    }
    if let Some(ref exc) = opts.exclude_filter {
        if !exc.is_empty() && matches_filter(name, exc) {
            return true;
        }
    }
    if let Some(ref inc) = opts.file_filter {
        if !inc.is_empty() && !inc.starts_with('*') {
            if !matches_filter(name, inc) {
                return true;
            }
        }
    }
    false
}

fn file_mtime(path: &Path) -> Option<i64> {
    use std::time::SystemTime;
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(SystemTime::UNIX_EPOCH).ok())
        .map(|d| d.as_secs() as i64)
}

fn crc32_simple(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFFFFFF;
    for &byte in data {
        crc ^= byte as u32;
        for _ in 0..8 {
            if crc & 1 != 0 {
                crc = (crc >> 1) ^ 0xEDB88320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn compute_crc(path: &Path) -> Option<u32> {
    std::fs::read(path).ok().map(|data| crc32_simple(&data))
}

fn collect_files(
    root: &Path,
    opts: &FolderCompareOptions,
) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let mut walker = WalkDir::new(root).follow_links(false);
    if !opts.include_subfolders {
        walker = walker.max_depth(1);
    }

    for entry in walker.into_iter().filter_map(|e| e.ok()) {
        let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
        if rel.as_os_str().is_empty() {
            continue;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let depth = rel.components().count();

        if depth == 1 && should_skip(&name, opts) {
            continue;
        }
        if entry.file_type().is_dir() {
            continue;
        }

        let file_name = rel
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        if should_skip(&file_name, opts) {
            continue;
        }

        map.insert(rel_str, entry.path().to_path_buf());
    }
    map
}

fn collect_dirs(root: &Path, opts: &FolderCompareOptions) -> HashMap<String, PathBuf> {
    let mut map = HashMap::new();
    let mut walker = WalkDir::new(root).follow_links(false);
    if !opts.include_subfolders {
        walker = walker.max_depth(1);
    }

    for entry in walker.into_iter().filter_map(|e| e.ok()) {
        if !entry.file_type().is_dir() {
            continue;
        }
        let rel = entry.path().strip_prefix(root).unwrap_or(entry.path());
        if rel.as_os_str().is_empty() {
            continue;
        }
        let rel_str = rel.to_string_lossy().replace('\\', "/");
        let name = entry.file_name().to_string_lossy().to_string();
        if should_skip(&name, opts) {
            continue;
        }
        map.insert(rel_str, entry.path().to_path_buf());
    }
    map
}

#[tauri::command]
pub fn compare_folders(
    left_path: String,
    right_path: String,
    options: Option<FolderCompareOptions>,
) -> Result<FolderCompareResult, String> {
    let opts = options.unwrap_or_default();
    let left = PathBuf::from(&left_path);
    let right = PathBuf::from(&right_path);

    if !left.exists() {
        return Err(format!("Left folder does not exist: {}", left_path));
    }
    if !right.exists() {
        return Err(format!("Right folder does not exist: {}", right_path));
    }

    let left_files = collect_files(&left, &opts);
    let right_files = collect_files(&right, &opts);
    let left_dirs = collect_dirs(&left, &opts);
    let right_dirs = collect_dirs(&right, &opts);

    let mut all_paths: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    all_paths.extend(left_files.keys().cloned());
    all_paths.extend(right_files.keys().cloned());
    all_paths.extend(left_dirs.keys().cloned());
    all_paths.extend(right_dirs.keys().cloned());

    let mut stats = FolderStats::default();
    let mut tree: HashMap<String, Vec<FolderEntry>> = HashMap::new();

    let path_pairs: Vec<(String, Option<PathBuf>, Option<PathBuf>, bool)> = all_paths
        .iter()
        .map(|rel| {
            let is_dir = left_dirs.contains_key(rel) || right_dirs.contains_key(rel);
            let lp = left_files.get(rel).or(left_dirs.get(rel)).cloned();
            let rp = right_files.get(rel).or(right_dirs.get(rel)).cloned();
            (rel.clone(), lp, rp, is_dir)
        })
        .collect();

    let file_entries: Vec<FolderEntry> = path_pairs
        .par_iter()
        .map(|(rel, lp, rp, is_dir)| build_entry(rel, lp, rp, *is_dir, &opts))
        .collect();

    for entry in file_entries {
        match entry.status {
            EntryStatus::Equal | EntryStatus::FolderEqual => stats.equal += 1,
            EntryStatus::Different | EntryStatus::FolderDifferent => stats.different += 1,
            EntryStatus::LeftOnly | EntryStatus::FolderLeftOnly => stats.left_only += 1,
            EntryStatus::RightOnly | EntryStatus::FolderRightOnly => stats.right_only += 1,
            EntryStatus::LeftNewer => stats.left_newer += 1,
            EntryStatus::RightNewer => stats.right_newer += 1,
            _ => {}
        }
        if entry.is_directory {
            stats.folders_compared += 1;
        }

        let parent = entry
            .relative_path
            .rsplitn(2, '/')
            .nth(1)
            .unwrap_or("")
            .to_string();
        tree.entry(parent).or_default().push(entry);
    }

    let mut entries = tree.remove("").unwrap_or_default();
    entries.sort_by(|a, b| {
        b.is_directory
            .cmp(&a.is_directory)
            .then_with(|| a.name.cmp(&b.name))
    });

    build_tree(&mut entries, &mut tree);

    Ok(FolderCompareResult { entries, stats })
}

fn build_tree(entries: &mut Vec<FolderEntry>, tree: &mut HashMap<String, Vec<FolderEntry>>) {
    for entry in entries.iter_mut() {
        if entry.is_directory {
            let mut children = tree.remove(&entry.relative_path).unwrap_or_default();
            children.sort_by(|a, b| {
                b.is_directory
                    .cmp(&a.is_directory)
                    .then_with(|| a.name.cmp(&b.name))
            });
            build_tree(&mut children, tree);
            entry.children = children;
            entry.has_children = !entry.children.is_empty();
        }
    }
}

fn build_entry(
    rel: &str,
    left: &Option<PathBuf>,
    right: &Option<PathBuf>,
    is_dir: bool,
    opts: &FolderCompareOptions,
) -> FolderEntry {
    let name = rel
        .rsplit('/')
        .next()
        .unwrap_or(rel)
        .to_string();

    let mut entry = FolderEntry {
        name,
        relative_path: rel.to_string(),
        is_directory: is_dir,
        status: EntryStatus::Error,
        left_size: None,
        right_size: None,
        left_modified: None,
        right_modified: None,
        left_path: left.as_ref().map(|p| p.to_string_lossy().to_string()),
        right_path: right.as_ref().map(|p| p.to_string_lossy().to_string()),
        children: Vec::new(),
        has_children: false,
        left_crc: None,
        right_crc: None,
    };

    match (left, right, is_dir) {
        (Some(_lp), Some(_rp), true) => {
            entry.status = EntryStatus::FolderEqual;
        }
        (Some(_), None, true) => {
            entry.status = EntryStatus::FolderLeftOnly;
        }
        (None, Some(_), true) => {
            entry.status = EntryStatus::FolderRightOnly;
        }
        (Some(lp), Some(rp), false) => {
            let l_meta = std::fs::metadata(lp).ok();
            let r_meta = std::fs::metadata(rp).ok();
            let l_size = l_meta.as_ref().map(|m| m.len());
            let r_size = r_meta.as_ref().map(|m| m.len());
            let l_mtime = file_mtime(lp);
            let r_mtime = file_mtime(rp);
            entry.left_size = l_size;
            entry.right_size = r_size;
            entry.left_modified = l_mtime;
            entry.right_modified = r_mtime;

            if opts.compare_contents {
                let l_crc = compute_crc(lp);
                let r_crc = compute_crc(rp);
                entry.left_crc = l_crc;
                entry.right_crc = r_crc;
                if l_crc == r_crc && l_crc.is_some() {
                    entry.status = EntryStatus::Equal;
                } else {
                    entry.status = EntryStatus::Different;
                }
            } else if l_size == r_size && l_mtime == r_mtime {
                entry.status = EntryStatus::Equal;
            } else if l_size == r_size {
                match (l_mtime, r_mtime) {
                    (Some(lt), Some(rt)) => {
                        if lt > rt {
                            entry.status = EntryStatus::LeftNewer;
                        } else if lt < rt {
                            entry.status = EntryStatus::RightNewer;
                        } else {
                            entry.status = EntryStatus::Equal;
                        }
                    }
                    _ => entry.status = EntryStatus::Different,
                }
            } else {
                match (l_mtime, r_mtime) {
                    (Some(lt), Some(rt)) => {
                        if lt > rt {
                            entry.status = EntryStatus::LeftNewer;
                        } else if lt < rt {
                            entry.status = EntryStatus::RightNewer;
                        } else {
                            entry.status = EntryStatus::Different;
                        }
                    }
                    _ => entry.status = EntryStatus::Different,
                }
            }
        }
        (Some(_), None, false) => {
            entry.left_size = std::fs::metadata(left.as_ref().unwrap()).ok().map(|m| m.len());
            entry.left_modified = file_mtime(left.as_ref().unwrap());
            entry.status = EntryStatus::LeftOnly;
        }
        (None, Some(_), false) => {
            entry.right_size = std::fs::metadata(right.as_ref().unwrap()).ok().map(|m| m.len());
            entry.right_modified = file_mtime(right.as_ref().unwrap());
            entry.status = EntryStatus::RightOnly;
        }
        _ => {
            entry.status = EntryStatus::Error;
        }
    }

    entry
}

#[tauri::command]
pub fn compare_folder_contents(
    left_path: String,
    right_path: String,
) -> Result<FolderCompareResult, String> {
    compare_folders(left_path, right_path, Some(FolderCompareOptions {
        compare_contents: true,
        ..Default::default()
    }))
}

#[tauri::command]
pub fn copy_to_side(
    source_path: String,
    target_path: String,
    is_directory: bool,
    overwrite: bool,
) -> Result<(), String> {
    if is_directory {
        copy_dir_recursive(Path::new(&source_path), Path::new(&target_path), overwrite)
            .map_err(|e| format!("Copy failed: {}", e))?;
    } else {
        if !overwrite && Path::new(&target_path).exists() {
            return Err("Target file already exists and overwrite is false".to_string());
        }
        if let Some(parent) = Path::new(&target_path).parent() {
            std::fs::create_dir_all(parent).ok();
        }
        std::fs::copy(&source_path, &target_path)
            .map_err(|e| format!("Copy failed: {}", e))?;
    }
    Ok(())
}

fn copy_dir_recursive(src: &Path, dst: &Path, overwrite: bool) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        if from.is_dir() {
            copy_dir_recursive(&from, &to, overwrite)?;
        } else {
            if !overwrite && to.exists() {
                continue;
            }
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn delete_entry(path: String, is_directory: bool) -> Result<(), String> {
    if is_directory {
        std::fs::remove_dir_all(&path).map_err(|e| format!("Delete failed: {}", e))
    } else {
        std::fs::remove_file(&path).map_err(|e| format!("Delete failed: {}", e))
    }
}

#[tauri::command]
pub fn sync_folders(
    left_path: String,
    right_path: String,
    direction: String,
) -> Result<FolderStats, String> {
    let opts = FolderCompareOptions {
        compare_contents: false,
        ..Default::default()
    };
    let result = compare_folders(left_path.clone(), right_path.clone(), Some(opts))?;

    fn sync_entry(entry: &FolderEntry, direction: &str, left_root: &str, right_root: &str) -> Result<(), String> {
        let (src, dst) = match direction {
            "left-to-right" => (entry.left_path.as_ref(), entry.right_path.as_ref()),
            "right-to-left" => (entry.right_path.as_ref(), entry.left_path.as_ref()),
            "mirror" => {
                if entry.status == EntryStatus::RightOnly || entry.status == EntryStatus::FolderRightOnly {
                    if let Some(rp) = &entry.right_path {
                        delete_entry(rp.clone(), entry.is_directory)?;
                    }
                    return Ok(());
                }
                (entry.left_path.as_ref(), entry.right_path.as_ref())
            }
            _ => return Ok(()),
        };

        if entry.status == EntryStatus::LeftOnly && direction == "left-to-right" {
            if let (Some(s), Some(d)) = (src, dst) {
                copy_to_side(s.clone(), d.clone(), entry.is_directory, true)?;
            }
        } else if entry.status == EntryStatus::RightOnly && direction == "right-to-left" {
            if let (Some(s), Some(d)) = (src, dst) {
                copy_to_side(s.clone(), d.clone(), entry.is_directory, true)?;
            }
        } else if entry.status == EntryStatus::Different
            || entry.status == EntryStatus::LeftNewer
            || entry.status == EntryStatus::RightNewer
        {
            if let (Some(s), Some(d)) = (src, dst) {
                copy_to_side(s.clone(), d.clone(), entry.is_directory, true)?;
            }
        } else if entry.status == EntryStatus::FolderLeftOnly && direction == "left-to-right" {
            if let (Some(s), Some(d)) = (src, dst) {
                copy_to_side(s.clone(), d.clone(), entry.is_directory, true)?;
            }
        } else if entry.status == EntryStatus::FolderRightOnly && direction == "right-to-left" {
            if let (Some(s), Some(d)) = (src, dst) {
                copy_to_side(s.clone(), d.clone(), entry.is_directory, true)?;
            }
        }

        if entry.is_directory {
            for child in &entry.children {
                sync_entry(child, direction, left_root, right_root)?;
            }
        }
        Ok(())
    }

    let mut synced = FolderStats::default();
    for entry in &result.entries {
        if sync_entry(entry, &direction, &left_path, &right_path).is_ok() {
            synced.different += 1;
        }
    }

    Ok(synced)
}
