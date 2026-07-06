use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegistryEntry {
    pub key_path: String,
    pub value_name: String,
    pub left_value: Option<String>,
    pub right_value: Option<String>,
    pub different: bool,
    pub left_only: bool,
    pub right_only: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegistryCompareResult {
    pub entries: Vec<RegistryEntry>,
    pub diff_count: usize,
    pub left_only_count: usize,
    pub right_only_count: usize,
}

fn parse_reg_file(path: &str) -> BTreeMap<String, String> {
    let mut map = BTreeMap::new();
    let content = match std::fs::read_to_string(path) {
        Ok(c) => c,
        Err(_) => return map,
    };

    let mut current_key = String::new();
    for line in content.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        if line.starts_with(';') || line.starts_with('#') {
            continue;
        }
        if line.starts_with("Windows Registry Editor Version") || line.starts_with("REGEDIT4") {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            current_key = line[1..line.len() - 1].to_string();
            continue;
        }
        if line.starts_with('"') || line.starts_with('@') {
            let (name, value) = parse_reg_value_line(line);
            let full_key = if current_key.is_empty() {
                name
            } else {
                format!("{}\\{}", current_key, name)
            };
            map.insert(full_key, value);
        }
    }
    map
}

fn parse_reg_value_line(line: &str) -> (String, String) {
    if line.starts_with('@') {
        let rest = &line[1..];
        let value = rest.trim_start_matches('=').trim().to_string();
        return ("(Default)".to_string(), value);
    }
    let mut chars = line.chars().peekable();
    let mut name = String::new();
    if chars.next() != Some('"') {
        return (line.to_string(), String::new());
    }
    let mut escaped = false;
    for c in chars.by_ref() {
        if escaped {
            name.push(c);
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c == '"' {
            break;
        } else {
            name.push(c);
        }
    }
    let rest: String = chars.collect();
    let value = rest.trim_start_matches('=').trim().to_string();
    (name, value)
}

#[tauri::command]
pub fn compare_registry(
    left_path: String,
    right_path: String,
) -> Result<RegistryCompareResult, String> {
    let left = parse_reg_file(&left_path);
    let right = parse_reg_file(&right_path);

    let mut all_keys: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    all_keys.extend(left.keys().cloned());
    all_keys.extend(right.keys().cloned());

    let mut entries = Vec::new();
    let mut diff_count = 0;
    let mut left_only = 0;
    let mut right_only = 0;

    for key in &all_keys {
        let lv = left.get(key).cloned();
        let rv = right.get(key).cloned();
        let (key_path, value_name) = match key.rsplit_once('\\') {
            Some((k, v)) => (k.to_string(), v.to_string()),
            None => (String::new(), key.clone()),
        };

        let entry = match (&lv, &rv) {
            (Some(l), Some(r)) => {
                let diff = l != r;
                if diff {
                    diff_count += 1;
                }
                RegistryEntry {
                    key_path,
                    value_name,
                    left_value: lv,
                    right_value: rv,
                    different: diff,
                    left_only: false,
                    right_only: false,
                }
            }
            (Some(_), None) => {
                left_only += 1;
                RegistryEntry {
                    key_path,
                    value_name,
                    left_value: lv,
                    right_value: None,
                    different: false,
                    left_only: true,
                    right_only: false,
                }
            }
            (None, Some(_)) => {
                right_only += 1;
                RegistryEntry {
                    key_path,
                    value_name,
                    left_value: None,
                    right_value: rv,
                    different: false,
                    left_only: false,
                    right_only: true,
                }
            }
            _ => continue,
        };
        entries.push(entry);
    }

    Ok(RegistryCompareResult {
        entries,
        diff_count,
        left_only_count: left_only,
        right_only_count: right_only,
    })
}
