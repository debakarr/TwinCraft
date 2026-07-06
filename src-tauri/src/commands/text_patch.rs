use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PatchLineType {
    Context,
    Added,
    Removed,
    Header,
    HunkHeader,
    NoNewline,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchLine {
    pub line_type: PatchLineType,
    pub content: String,
    pub left_number: Option<usize>,
    pub right_number: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchHunk {
    pub old_start: usize,
    pub old_count: usize,
    pub new_start: usize,
    pub new_count: usize,
    pub lines: Vec<PatchLine>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchFile {
    pub old_path: String,
    pub new_path: String,
    pub hunks: Vec<PatchHunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchResult {
    pub files: Vec<PatchFile>,
    pub total_additions: usize,
    pub total_deletions: usize,
}

#[tauri::command]
pub fn parse_patch(patch_content: String) -> Result<PatchResult, String> {
    let mut files = Vec::new();
    let mut current_file: Option<PatchFile> = None;
    let mut current_hunk: Option<PatchHunk> = None;
    let mut old_line = 0usize;
    let mut new_line = 0usize;
    let mut additions = 0usize;
    let mut deletions = 0usize;

    for line in patch_content.lines() {
        if line.starts_with("--- ") {
            if current_file.is_none() {
                current_file = Some(PatchFile {
                    old_path: line[4..].trim().split('\t').next().unwrap_or("").to_string(),
                    new_path: String::new(),
                    hunks: Vec::new(),
                });
            } else if let Some(ref mut f) = current_file {
                if f.new_path.is_empty() {
                    f.old_path = line[4..].trim().split('\t').next().unwrap_or("").to_string();
                }
            }
            continue;
        }
        if line.starts_with("+++ ") {
            if let Some(ref mut f) = current_file {
                f.new_path = line[4..].trim().split('\t').next().unwrap_or("").to_string();
            } else {
                current_file = Some(PatchFile {
                    old_path: String::new(),
                    new_path: line[4..].trim().split('\t').next().unwrap_or("").to_string(),
                    hunks: Vec::new(),
                });
            }
            continue;
        }
        if line.starts_with("@@ ") {
            if let Some(ref mut h) = current_hunk {
                if let Some(ref mut f) = current_file {
                    f.hunks.push(h.clone());
                }
            }
            let (os, oc, ns, nc) = parse_hunk_header(line);
            old_line = os;
            new_line = ns;
            current_hunk = Some(PatchHunk {
                old_start: os,
                old_count: oc,
                new_start: ns,
                new_count: nc,
                lines: Vec::new(),
            });
            continue;
        }
        if let Some(ref mut hunk) = current_hunk {
            if line.starts_with('+') {
                hunk.lines.push(PatchLine {
                    line_type: PatchLineType::Added,
                    content: line[1..].to_string(),
                    left_number: None,
                    right_number: Some(new_line),
                });
                new_line += 1;
                additions += 1;
            } else if line.starts_with('-') {
                hunk.lines.push(PatchLine {
                    line_type: PatchLineType::Removed,
                    content: line[1..].to_string(),
                    left_number: Some(old_line),
                    right_number: None,
                });
                old_line += 1;
                deletions += 1;
            } else if line.starts_with(' ') || line.is_empty() {
                hunk.lines.push(PatchLine {
                    line_type: PatchLineType::Context,
                    content: if line.is_empty() { String::new() } else { line[1..].to_string() },
                    left_number: Some(old_line),
                    right_number: Some(new_line),
                });
                old_line += 1;
                new_line += 1;
            } else if line.starts_with("\\ No newline") {
                hunk.lines.push(PatchLine {
                    line_type: PatchLineType::NoNewline,
                    content: line.to_string(),
                    left_number: None,
                    right_number: None,
                });
            }
        }
    }

    if let Some(h) = current_hunk {
        if let Some(ref mut f) = current_file {
            f.hunks.push(h);
        }
    }
    if let Some(f) = current_file {
        files.push(f);
    }

    Ok(PatchResult {
        files,
        total_additions: additions,
        total_deletions: deletions,
    })
}

fn parse_hunk_header(line: &str) -> (usize, usize, usize, usize) {
    let s = line.trim_start_matches("@@ ");
    let parts: Vec<&str> = s.splitn(2, '@').collect();
    if parts.is_empty() {
        return (0, 0, 0, 0);
    }
    let ranges = parts[0].trim();
    let range_parts: Vec<&str> = ranges.split_whitespace().collect();
    if range_parts.len() < 2 {
        return (0, 0, 0, 0);
    }
    let old = range_parts[0].trim_start_matches('-');
    let new = range_parts[1].trim_start_matches('+');
    let (os, oc) = parse_range(old);
    let (ns, nc) = parse_range(new);
    (os, oc, ns, nc)
}

fn parse_range(s: &str) -> (usize, usize) {
    let parts: Vec<&str> = s.split(',').collect();
    let start = parts[0].parse::<usize>().unwrap_or(0);
    let count = parts
        .get(1)
        .and_then(|c| c.parse::<usize>().ok())
        .unwrap_or(1);
    (start, count)
}

#[tauri::command]
pub fn apply_patch(
    original_content: String,
    patch_content: String,
) -> Result<String, String> {
    let patch = parse_patch(patch_content)?;
    let mut lines: Vec<String> = original_content.lines().map(|s| s.to_string()).collect();

    for file in &patch.files {
        for hunk in &file.hunks {
            let mut new_lines = Vec::new();
            let mut idx = hunk.old_start.saturating_sub(1);

            for line in &hunk.lines {
                match line.line_type {
                    PatchLineType::Context => {
                        if idx < lines.len() {
                            new_lines.push(lines[idx].clone());
                            idx += 1;
                        }
                    }
                    PatchLineType::Removed => {
                        idx += 1;
                    }
                    PatchLineType::Added => {
                        new_lines.push(line.content.clone());
                    }
                    _ => {}
                }
            }

            let end_idx = idx;
            if hunk.old_start > 0 && hunk.old_start - 1 <= lines.len() {
                lines.splice((hunk.old_start - 1)..end_idx, new_lines);
            }
        }
    }

    let result = lines.join("\n");
    if original_content.ends_with('\n') {
        Ok(result + "\n")
    } else {
        Ok(result)
    }
}
