use super::{compute_word_diff, ChangeType, CompareResult, CompareStats, DiffLine, InlineDiff};
use encoding_rs::UTF_8;
use serde::{Deserialize, Serialize};
use similar::{Algorithm, TextDiff};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextCompareOptions {
    pub ignore_whitespace: bool,
    pub ignore_case: bool,
    pub ignore_blank_lines: bool,
    pub word_wrap: bool,
    pub tab_size: u32,
}

impl Default for TextCompareOptions {
    fn default() -> Self {
        Self {
            ignore_whitespace: false,
            ignore_case: false,
            ignore_blank_lines: false,
            word_wrap: false,
            tab_size: 4,
        }
    }
}

fn read_file_with_encoding(path: &str) -> Result<String, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("Failed to read {}: {}", path, e))?;
    if let Some(stripped) = bytes
        .strip_prefix(b"\xef\xbb\xbf")
        .or_else(|| bytes.strip_prefix(b"\xff\xfe"))
    {
        let (cow, _, _) = UTF_8.decode(stripped);
        return Ok(cow.into_owned());
    }
    let (cow, _, had_errors) = UTF_8.decode(&bytes);
    if had_errors {
        let (cow, _, _) = encoding_rs::WINDOWS_1252.decode(&bytes);
        Ok(cow.into_owned())
    } else {
        Ok(cow.into_owned())
    }
}

fn normalize_line(
    line: &str,
    ignore_whitespace: bool,
    ignore_case: bool,
    tab_size: u32,
) -> String {
    let mut s = if ignore_whitespace {
        line.chars()
            .map(|c| if c.is_whitespace() { ' ' } else { c })
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        line.to_string()
    };
    if tab_size > 0 && !ignore_whitespace {
        let spaces = " ".repeat(tab_size as usize);
        s = s.replace('\t', &spaces);
    }
    if ignore_case {
        s = s.to_lowercase();
    }
    s
}

#[tauri::command]
pub fn read_text_file(path: String) -> Result<String, String> {
    read_file_with_encoding(&path)
}

#[tauri::command]
pub fn write_text_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| format!("Failed to write {}: {}", path, e))
}

#[tauri::command]
pub fn compare_text_files(
    left_path: String,
    right_path: String,
    options: Option<TextCompareOptions>,
) -> Result<CompareResult, String> {
    let left = read_file_with_encoding(&left_path)?;
    let right = read_file_with_encoding(&right_path)?;
    compare_text(left, right, options)
}

#[tauri::command]
pub fn compare_text(
    left: String,
    right: String,
    options: Option<TextCompareOptions>,
) -> Result<CompareResult, String> {
    let opts = options.unwrap_or_default();

    let left_lines: Vec<&str> = left.lines().collect();
    let right_lines: Vec<&str> = right.lines().collect();

    let left_normalized: Vec<String> = left_lines
        .iter()
        .map(|l| normalize_line(l, opts.ignore_whitespace, opts.ignore_case, opts.tab_size))
        .collect();
    let right_normalized: Vec<String> = right_lines
        .iter()
        .map(|l| normalize_line(l, opts.ignore_whitespace, opts.ignore_case, opts.tab_size))
        .collect();

    let left_refs: Vec<&str> = left_normalized.iter().map(|s| s.as_str()).collect();
    let right_refs: Vec<&str> = right_normalized.iter().map(|s| s.as_str()).collect();

    let diff = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .diff_slices(&left_refs, &right_refs);

    let mut lines = Vec::new();
    let mut stats = CompareStats {
        total_left: left_lines.len(),
        total_right: right_lines.len(),
        ..Default::default()
    };

    let mut left_no = 0usize;
    let mut right_no = 0usize;

    for op in diff.ops() {
        match op {
            similar::DiffOp::Equal {
                old_index,
                new_index,
                len,
            } => {
                let mut oi = *old_index;
                let mut ni = *new_index;
                for _ in 0..*len {
                    lines.push(DiffLine {
                        line_number_left: Some(left_no + 1),
                        line_number_right: Some(right_no + 1),
                        content: left_lines[oi].to_string(),
                        change_type: ChangeType::Equal,
                        inline_diffs: Vec::new(),
                    });
                    stats.equal_lines += 1;
                    left_no += 1;
                    right_no += 1;
                    oi += 1;
                    ni += 1;
                }
            }
            similar::DiffOp::Insert {
                new_index,
                new_len,
                ..
            } => {
                let mut ni = *new_index;
                for _ in 0..*new_len {
                    lines.push(DiffLine {
                        line_number_left: None,
                        line_number_right: Some(right_no + 1),
                        content: right_lines[ni].to_string(),
                        change_type: ChangeType::Inserted,
                        inline_diffs: Vec::new(),
                    });
                    stats.inserted_lines += 1;
                    right_no += 1;
                    ni += 1;
                }
            }
            similar::DiffOp::Delete {
                old_index,
                old_len,
                ..
            } => {
                let mut oi = *old_index;
                for _ in 0..*old_len {
                    lines.push(DiffLine {
                        line_number_left: Some(left_no + 1),
                        line_number_right: None,
                        content: left_lines[oi].to_string(),
                        change_type: ChangeType::Deleted,
                        inline_diffs: Vec::new(),
                    });
                    stats.deleted_lines += 1;
                    left_no += 1;
                    oi += 1;
                }
            }
            similar::DiffOp::Replace {
                old_index,
                old_len,
                new_index,
                new_len,
            } => {
                let mut oi = *old_index;
                let mut ni = *new_index;
                let ol = *old_len;
                let nl = *new_len;
                let max_len = ol.max(nl);
                for i in 0..max_len {
                    if i < ol && i < nl {
                        let inline = compute_word_diff(left_lines[oi], right_lines[ni]);
                        lines.push(DiffLine {
                            line_number_left: Some(left_no + 1),
                            line_number_right: Some(right_no + 1),
                            content: right_lines[ni].to_string(),
                            change_type: ChangeType::Modified,
                            inline_diffs: inline,
                        });
                        stats.modified_lines += 1;
                        left_no += 1;
                        right_no += 1;
                        oi += 1;
                        ni += 1;
                    } else if i < ol {
                        lines.push(DiffLine {
                            line_number_left: Some(left_no + 1),
                            line_number_right: None,
                            content: left_lines[oi].to_string(),
                            change_type: ChangeType::Deleted,
                            inline_diffs: Vec::new(),
                        });
                        stats.deleted_lines += 1;
                        left_no += 1;
                        oi += 1;
                    } else if i < nl {
                        lines.push(DiffLine {
                            line_number_left: None,
                            line_number_right: Some(right_no + 1),
                            content: right_lines[ni].to_string(),
                            change_type: ChangeType::Inserted,
                            inline_diffs: Vec::new(),
                        });
                        stats.inserted_lines += 1;
                        right_no += 1;
                        ni += 1;
                    }
                }
            }
            _ => {}
        }
    }

    Ok(CompareResult { lines, stats })
}

#[allow(dead_code)]
pub fn compute_inline_diff(left: &str, right: &str) -> Vec<InlineDiff> {
    compute_word_diff(left, right)
}
