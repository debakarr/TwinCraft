pub mod folder_compare;
pub mod hex_compare;
pub mod image_compare;
pub mod media_compare;
pub mod merge;
pub mod registry_compare;
pub mod table_compare;
pub mod text_compare;
pub mod text_patch;
pub mod version_compare;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DiffLine {
    pub line_number_left: Option<usize>,
    pub line_number_right: Option<usize>,
    pub content: String,
    pub change_type: ChangeType,
    pub inline_diffs: Vec<InlineDiff>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChangeType {
    Equal,
    Inserted,
    Deleted,
    Modified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InlineDiff {
    pub left_start: usize,
    pub left_end: usize,
    pub right_start: usize,
    pub right_end: usize,
    pub left_text: String,
    pub right_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CompareResult {
    pub lines: Vec<DiffLine>,
    pub stats: CompareStats,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct CompareStats {
    pub equal_lines: usize,
    pub inserted_lines: usize,
    pub deleted_lines: usize,
    pub modified_lines: usize,
    pub total_left: usize,
    pub total_right: usize,
}

pub fn compute_word_diff(left: &str, right: &str) -> Vec<InlineDiff> {
    use similar::{Algorithm, TextDiff};

    let diff = TextDiff::configure().algorithm(Algorithm::Myers).diff_chars(left, right);

    let mut result = Vec::new();
    let mut left_pos = 0usize;
    let mut right_pos = 0usize;
    let mut left_buf = String::new();
    let mut right_buf = String::new();
    let mut left_start: Option<usize> = None;
    let mut right_start: Option<usize> = None;
    let mut has_diff = false;

    for change in diff.iter_all_changes() {
        let c = change.value();
        match change.tag() {
            similar::ChangeTag::Equal => {
                if has_diff {
                    result.push(InlineDiff {
                        left_start: left_start.unwrap_or(0),
                        left_end: left_pos,
                        right_start: right_start.unwrap_or(0),
                        right_end: right_pos,
                        left_text: left_buf.clone(),
                        right_text: right_buf.clone(),
                    });
                    left_buf.clear();
                    right_buf.clear();
                    left_start = None;
                    right_start = None;
                    has_diff = false;
                }
                for ch in c.chars() {
                    let _ = ch;
                    left_pos += 1;
                    right_pos += 1;
                }
            }
            similar::ChangeTag::Delete => {
                if left_start.is_none() {
                    left_start = Some(left_pos);
                }
                has_diff = true;
                left_buf.push_str(c);
                left_pos += c.chars().count();
            }
            similar::ChangeTag::Insert => {
                if right_start.is_none() {
                    right_start = Some(right_pos);
                }
                has_diff = true;
                right_buf.push_str(c);
                right_pos += c.chars().count();
            }
        }
    }

    if has_diff {
        result.push(InlineDiff {
            left_start: left_start.unwrap_or(0),
            left_end: left_pos,
            right_start: right_start.unwrap_or(0),
            right_end: right_pos,
            left_text: left_buf,
            right_text: right_buf,
        });
    }

    result
}
