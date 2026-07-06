use serde::{Deserialize, Serialize};
use similar::{Algorithm, DiffOp, TextDiff};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum MergeChangeType {
    Stable,
    Conflict,
    LeftOnly,
    RightOnly,
    BaseModified,
    BothModified,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergeLine {
    pub left_number: Option<usize>,
    pub base_number: Option<usize>,
    pub right_number: Option<usize>,
    pub left_content: Option<String>,
    pub base_content: Option<String>,
    pub right_content: Option<String>,
    pub output: String,
    pub change_type: MergeChangeType,
    pub resolved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergeResult {
    pub lines: Vec<MergeLine>,
    pub conflict_count: usize,
    pub resolved_count: usize,
    pub total_lines: usize,
}

#[tauri::command]
pub fn merge_files(
    left_path: String,
    right_path: String,
    base_path: Option<String>,
) -> Result<MergeResult, String> {
    let left = std::fs::read_to_string(&left_path)
        .map_err(|e| format!("Failed to read left: {}", e))?;
    let right = std::fs::read_to_string(&right_path)
        .map_err(|e| format!("Failed to read right: {}", e))?;
    let base = match base_path {
        Some(p) => std::fs::read_to_string(&p)
            .map_err(|e| format!("Failed to read base: {}", e))?,
        None => String::new(),
    };
    merge_three_way(left, right, base)
}

#[tauri::command]
pub fn merge_three_way(
    left: String,
    right: String,
    base: String,
) -> Result<MergeResult, String> {
    let left_lines: Vec<&str> = left.lines().collect();
    let right_lines: Vec<&str> = right.lines().collect();
    let base_lines: Vec<&str> = base.lines().collect();

    let base_refs: Vec<&str> = base_lines.iter().copied().collect();
    let left_refs: Vec<&str> = left_lines.iter().copied().collect();
    let right_refs: Vec<&str> = right_lines.iter().copied().collect();

    let diff_left = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .diff_slices(&base_refs, &left_refs);
    let diff_right = TextDiff::configure()
        .algorithm(Algorithm::Myers)
        .diff_slices(&base_refs, &right_refs);

    #[derive(Debug, Clone)]
    struct LeftChange {
        left_number: Option<usize>,
        content: String,
        change_type: MergeChangeType,
    }

    let mut left_changes: std::collections::HashMap<usize, LeftChange> =
        std::collections::HashMap::new();
    let mut lno = 0usize;
    for op in diff_left.ops() {
        match op {
            DiffOp::Equal { old_index, len, .. } => {
                let mut oi = *old_index;
                for _ in 0..*len {
                    left_changes.insert(
                        oi,
                        LeftChange {
                            left_number: Some(lno + 1),
                            content: left_lines[lno].to_string(),
                            change_type: MergeChangeType::Stable,
                        },
                    );
                    lno += 1;
                    oi += 1;
                }
            }
            DiffOp::Insert { new_index, new_len, .. } => {
                let mut ni = *new_index;
                for _ in 0..*new_len {
                    left_changes.insert(
                        10_000_000 + ni,
                        LeftChange {
                            left_number: Some(lno + 1),
                            content: left_lines[lno].to_string(),
                            change_type: MergeChangeType::LeftOnly,
                        },
                    );
                    lno += 1;
                    ni += 1;
                }
            }
            DiffOp::Replace {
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
                        left_changes.insert(
                            oi,
                            LeftChange {
                                left_number: Some(lno + 1),
                                content: left_lines[lno].to_string(),
                                change_type: MergeChangeType::BaseModified,
                            },
                        );
                        lno += 1;
                        oi += 1;
                        ni += 1;
                    } else if i < ol {
                        oi += 1;
                    } else if i < nl {
                        left_changes.insert(
                            10_000_000 + ni,
                            LeftChange {
                                left_number: Some(lno + 1),
                                content: left_lines[lno].to_string(),
                                change_type: MergeChangeType::LeftOnly,
                            },
                        );
                        lno += 1;
                        ni += 1;
                    }
                }
            }
            DiffOp::Delete { old_index, old_len, .. } => {
                let mut oi = *old_index;
                for _ in 0..*old_len {
                    left_changes.insert(
                        oi,
                        LeftChange {
                            left_number: None,
                            content: String::new(),
                            change_type: MergeChangeType::Stable,
                        },
                    );
                    oi += 1;
                }
            }
            _ => {}
        }
    }

    let mut lines = Vec::new();
    let mut conflict_count = 0;
    let mut resolved_count = 0;

    let mut rno = 0usize;
    let max_base = base_lines.len();

    for op in diff_right.ops() {
        match op {
            DiffOp::Equal { old_index, len, .. } => {
                let mut oi = *old_index;
                for _ in 0..*len {
                    let lc = left_changes.get(&oi);
                    let base_content = if oi < max_base {
                        Some(base_lines[oi].to_string())
                    } else {
                        None
                    };
                    let output =
                        right_lines.get(rno).map(|s| s.to_string()).unwrap_or_default();
                    let change_type = match lc {
                        Some(c) if c.change_type == MergeChangeType::BaseModified => {
                            if c.content == output {
                                MergeChangeType::Stable
                            } else {
                                conflict_count += 1;
                                MergeChangeType::Conflict
                            }
                        }
                        _ => MergeChangeType::Stable,
                    };
                    let resolved = change_type != MergeChangeType::Conflict;
                    if resolved {
                        resolved_count += 1;
                    }
                    lines.push(MergeLine {
                        left_number: lc.and_then(|c| c.left_number),
                        base_number: Some(oi + 1),
                        right_number: Some(rno + 1),
                        left_content: lc.map(|c| c.content.clone()),
                        base_content,
                        right_content: Some(
                            right_lines.get(rno).map(|s| s.to_string()).unwrap_or_default(),
                        ),
                        output,
                        change_type,
                        resolved,
                    });
                    rno += 1;
                    oi += 1;
                }
            }
            DiffOp::Insert { new_len, .. } => {
                for _ in 0..*new_len {
                    let output =
                        right_lines.get(rno).map(|s| s.to_string()).unwrap_or_default();
                    lines.push(MergeLine {
                        left_number: None,
                        base_number: None,
                        right_number: Some(rno + 1),
                        left_content: None,
                        base_content: None,
                        right_content: Some(output.clone()),
                        output,
                        change_type: MergeChangeType::RightOnly,
                        resolved: true,
                    });
                    resolved_count += 1;
                    rno += 1;
                }
            }
            DiffOp::Replace {
                old_index,
                old_len,
                new_len,
                ..
            } => {
                let mut oi = *old_index;
                let ol = *old_len;
                let nl = *new_len;
                let max_len = ol.max(nl);
                for i in 0..max_len {
                    if i < nl {
                        let output =
                            right_lines.get(rno).map(|s| s.to_string()).unwrap_or_default();
                        let lc = left_changes.get(&oi);
                        let base_content = if oi < max_base {
                            Some(base_lines[oi].to_string())
                        } else {
                            None
                        };
                        let change_type = match lc {
                            Some(c)
                                if c.change_type == MergeChangeType::BaseModified
                                    || c.change_type == MergeChangeType::LeftOnly =>
                            {
                                if c.content == output {
                                    MergeChangeType::Stable
                                } else {
                                    conflict_count += 1;
                                    MergeChangeType::Conflict
                                }
                            }
                            _ => MergeChangeType::BaseModified,
                        };
                        let resolved = change_type != MergeChangeType::Conflict;
                        if resolved {
                            resolved_count += 1;
                        }
                        lines.push(MergeLine {
                            left_number: lc.and_then(|c| c.left_number),
                            base_number: if oi < max_base { Some(oi + 1) } else { None },
                            right_number: Some(rno + 1),
                            left_content: lc.map(|c| c.content.clone()),
                            base_content,
                            right_content: Some(output.clone()),
                            output,
                            change_type,
                            resolved,
                        });
                        rno += 1;
                    }
                    if i < ol {
                        oi += 1;
                    }
                }
            }
            DiffOp::Delete { old_index, old_len, .. } => {
                let mut oi = *old_index;
                for _ in 0..*old_len {
                    lines.push(MergeLine {
                        left_number: None,
                        base_number: Some(oi + 1),
                        right_number: None,
                        left_content: None,
                        base_content: Some(
                            base_lines.get(oi).map(|s| s.to_string()).unwrap_or_default(),
                        ),
                        right_content: None,
                        output: String::new(),
                        change_type: MergeChangeType::Stable,
                        resolved: true,
                    });
                    resolved_count += 1;
                    oi += 1;
                }
            }
            _ => {}
        }
    }

    let total_lines = lines.len();
    Ok(MergeResult {
        lines,
        conflict_count,
        resolved_count,
        total_lines,
    })
}
