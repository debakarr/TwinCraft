use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableCell {
    pub value: String,
    pub status: CellStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum CellStatus {
    Equal,
    Different,
    LeftOnly,
    RightOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableRow {
    pub left_row_number: Option<usize>,
    pub right_row_number: Option<usize>,
    pub cells: Vec<TableCell>,
    pub row_status: RowStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RowStatus {
    Equal,
    Different,
    LeftOnly,
    RightOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableSheet {
    pub name: String,
    pub headers: Vec<String>,
    pub rows: Vec<TableRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableCompareResult {
    pub sheets: Vec<TableSheet>,
    pub left_row_count: usize,
    pub right_row_count: usize,
    pub diff_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableCompareOptions {
    pub key_column: Option<usize>,
    pub ignore_case: bool,
    pub ignore_whitespace: bool,
    pub delimiter: char,
    pub align_by_name: bool,
}

impl Default for TableCompareOptions {
    fn default() -> Self {
        Self {
            key_column: None,
            ignore_case: false,
            ignore_whitespace: false,
            delimiter: ',',
            align_by_name: false,
        }
    }
}

fn read_csv(path: &str, delimiter: char) -> Result<(Vec<String>, Vec<Vec<String>>), String> {
    let content = std::fs::read_to_string(path)
        .map_err(|e| format!("Failed to read {}: {}", path, e))?;
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(delimiter as u8)
        .has_headers(true)
        .flexible(true)
        .from_reader(content.as_bytes());

    let headers: Vec<String> = reader
        .headers()
        .map_err(|e| format!("CSV parse error: {}", e))?
        .iter()
        .map(|s| s.to_string())
        .collect();

    let rows: Vec<Vec<String>> = reader
        .records()
        .filter_map(|r| r.ok())
        .map(|r| r.iter().map(|s| s.to_string()).collect())
        .collect();

    Ok((headers, rows))
}

#[tauri::command]
pub fn compare_table_files(
    left_path: String,
    right_path: String,
    options: Option<TableCompareOptions>,
) -> Result<TableCompareResult, String> {
    let opts = options.unwrap_or_default();
    let (left_headers, left_rows) = read_csv(&left_path, opts.delimiter)?;
    let (right_headers, right_rows) = read_csv(&right_path, opts.delimiter)?;
    compare_tables(left_headers, left_rows, right_headers, right_rows, Some(opts))
}

#[tauri::command]
pub fn compare_tables(
    left_headers: Vec<String>,
    left_rows: Vec<Vec<String>>,
    right_headers: Vec<String>,
    right_rows: Vec<Vec<String>>,
    options: Option<TableCompareOptions>,
) -> Result<TableCompareResult, String> {
    let opts = options.unwrap_or_default();
    let max_cols = left_headers.len().max(right_headers.len());
    let mut headers = Vec::with_capacity(max_cols);
    for i in 0..max_cols {
        headers.push(
            left_headers
                .get(i)
                .or(right_headers.get(i))
                .cloned()
                .unwrap_or_else(|| format!("Column {}", i + 1)),
        );
    }

    let norm = |s: &str| -> String {
        let mut s = s.to_string();
        if opts.ignore_whitespace {
            s = s.split_whitespace().collect::<Vec<_>>().join(" ");
        }
        if opts.ignore_case {
            s = s.to_lowercase();
        }
        s
    };

    let mut rows = Vec::new();
    let mut diff_count = 0usize;

    if let Some(key_col) = opts.key_column {
        let mut left_map: std::collections::HashMap<String, (usize, Vec<String>)> =
            std::collections::HashMap::new();
        for (i, row) in left_rows.iter().enumerate() {
            let key = row.get(key_col).map(|s| norm(s)).unwrap_or_default();
            left_map.insert(key, (i, row.clone()));
        }
        let mut right_map: std::collections::HashMap<String, (usize, Vec<String>)> =
            std::collections::HashMap::new();
        for (i, row) in right_rows.iter().enumerate() {
            let key = row.get(key_col).map(|s| norm(s)).unwrap_or_default();
            right_map.insert(key, (i, row.clone()));
        }

        let mut left_keys: Vec<String> = left_map.keys().cloned().collect();
        left_keys.sort();
        for key in &left_keys {
            let (li, lrow) = &left_map[key];
            if let Some((ri, rrow)) = right_map.get(key) {
                let mut cells = Vec::new();
                let mut row_diff = false;
                for c in 0..max_cols {
                    let lv = lrow.get(c).cloned().unwrap_or_default();
                    let rv = rrow.get(c).cloned().unwrap_or_default();
                    let status = if norm(&lv) == norm(&rv) {
                        CellStatus::Equal
                    } else {
                        row_diff = true;
                        CellStatus::Different
                    };
                    cells.push(TableCell {
                        value: format!("{}\n{}", lv, rv),
                        status,
                    });
                }
                if row_diff {
                    diff_count += 1;
                }
                rows.push(TableRow {
                    left_row_number: Some(li + 1),
                    right_row_number: Some(ri + 1),
                    cells,
                    row_status: if row_diff { RowStatus::Different } else { RowStatus::Equal },
                });
            } else {
                let cells: Vec<TableCell> = (0..max_cols)
                    .map(|c| TableCell {
                        value: format!("{}\n", lrow.get(c).cloned().unwrap_or_default()),
                        status: CellStatus::LeftOnly,
                    })
                    .collect();
                diff_count += 1;
                rows.push(TableRow {
                    left_row_number: Some(li + 1),
                    right_row_number: None,
                    cells,
                    row_status: RowStatus::LeftOnly,
                });
            }
        }
        let mut right_keys: Vec<String> = right_map.keys().cloned().collect();
        right_keys.sort();
        for key in &right_keys {
            if !left_map.contains_key(key) {
                let (ri, rrow) = &right_map[key];
                let cells: Vec<TableCell> = (0..max_cols)
                    .map(|c| TableCell {
                        value: format!("\n{}", rrow.get(c).cloned().unwrap_or_default()),
                        status: CellStatus::RightOnly,
                    })
                    .collect();
                diff_count += 1;
                rows.push(TableRow {
                    left_row_number: None,
                    right_row_number: Some(ri + 1),
                    cells,
                    row_status: RowStatus::RightOnly,
                });
            }
        }
    } else {
        let max_rows = left_rows.len().max(right_rows.len());
        for i in 0..max_rows {
            let mut cells = Vec::new();
            let mut row_diff = false;
            let lrow = left_rows.get(i);
            let rrow = right_rows.get(i);
            for c in 0..max_cols {
                let lv = lrow.and_then(|r| r.get(c)).cloned().unwrap_or_default();
                let rv = rrow.and_then(|r| r.get(c)).cloned().unwrap_or_default();
                let status = match (lrow, rrow) {
                    (Some(_), Some(_)) => {
                        if norm(&lv) == norm(&rv) {
                            CellStatus::Equal
                        } else {
                            row_diff = true;
                            CellStatus::Different
                        }
                    }
                    (Some(_), None) => {
                        row_diff = true;
                        CellStatus::LeftOnly
                    }
                    (None, Some(_)) => {
                        row_diff = true;
                        CellStatus::RightOnly
                    }
                    _ => CellStatus::Equal,
                };
                cells.push(TableCell {
                    value: format!("{}\n{}", lv, rv),
                    status,
                });
            }
            if row_diff {
                diff_count += 1;
            }
            let row_status = match (lrow, rrow) {
                (Some(_), Some(_)) => {
                    if row_diff { RowStatus::Different } else { RowStatus::Equal }
                }
                (Some(_), None) => RowStatus::LeftOnly,
                (None, Some(_)) => RowStatus::RightOnly,
                _ => RowStatus::Equal,
            };
            rows.push(TableRow {
                left_row_number: lrow.map(|_| i + 1),
                right_row_number: rrow.map(|_| i + 1),
                cells,
                row_status,
            });
        }
    }

    Ok(TableCompareResult {
        sheets: vec![TableSheet {
            name: "Sheet1".to_string(),
            headers,
            rows,
        }],
        left_row_count: left_rows.len(),
        right_row_count: right_rows.len(),
        diff_count,
    })
}
