use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HexDiffBlock {
    pub offset: u64,
    pub length: usize,
    pub left_bytes: Vec<u8>,
    pub right_bytes: Vec<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HexCompareResult {
    pub left_size: u64,
    pub right_size: u64,
    pub blocks: Vec<HexDiffBlock>,
    pub total_diffs: usize,
}

#[tauri::command]
pub fn compare_hex_files(
    left_path: String,
    right_path: String,
    max_bytes: Option<usize>,
) -> Result<HexCompareResult, String> {
    let left = std::fs::read(&left_path)
        .map_err(|e| format!("Failed to read {}: {}", left_path, e))?;
    let right = std::fs::read(&right_path)
        .map_err(|e| format!("Failed to read {}: {}", right_path, e))?;

    let limit = max_bytes.unwrap_or(10 * 1024 * 1024);
    let left_data = if left.len() > limit { &left[..limit] } else { &left };
    let right_data = if right.len() > limit { &right[..limit] } else { &right };

    compare_hex(
        left_data.to_vec(),
        right_data.to_vec(),
        Some(left.len() as u64),
        Some(right.len() as u64),
    )
}

#[tauri::command]
pub fn compare_hex(
    left: Vec<u8>,
    right: Vec<u8>,
    left_size: Option<u64>,
    right_size: Option<u64>,
) -> Result<HexCompareResult, String> {
    let max_len = left.len().max(right.len());
    let mut blocks = Vec::new();
    let mut total_diffs = 0usize;

    let mut i = 0usize;
    while i < max_len {
        let lb = left.get(i).copied();
        let rb = right.get(i).copied();

        if lb == rb {
            i += 1;
            continue;
        }

        let mut left_bytes = Vec::new();
        let mut right_bytes = Vec::new();
        let start = i;

        while i < max_len {
            let lb = left.get(i).copied();
            let rb = right.get(i).copied();
            if lb == rb {
                break;
            }
            if let Some(b) = lb {
                left_bytes.push(b);
            }
            if let Some(b) = rb {
                right_bytes.push(b);
            }
            i += 1;
        }

        let length = left_bytes.len().max(right_bytes.len());
        total_diffs += length;
        blocks.push(HexDiffBlock {
            offset: start as u64,
            length,
            left_bytes,
            right_bytes,
        });
    }

    Ok(HexCompareResult {
        left_size: left_size.unwrap_or(left.len() as u64),
        right_size: right_size.unwrap_or(right.len() as u64),
        blocks,
        total_diffs,
    })
}
