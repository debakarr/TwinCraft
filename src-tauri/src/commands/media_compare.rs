use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaTag {
    pub key: String,
    pub left_value: Option<String>,
    pub right_value: Option<String>,
    pub different: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MediaCompareResult {
    pub left_format: String,
    pub right_format: String,
    pub left_duration: Option<f64>,
    pub right_duration: Option<f64>,
    pub left_bitrate: Option<u32>,
    pub right_bitrate: Option<u32>,
    pub tags: Vec<MediaTag>,
    pub tag_diff_count: usize,
}

fn read_file_head(path: &str, n: usize) -> Vec<u8> {
    std::fs::File::open(path)
        .and_then(|mut f| {
            use std::io::Read;
            let mut buf = vec![0u8; n];
            let read = f.read(&mut buf)?;
            buf.truncate(read);
            Ok(buf)
        })
        .unwrap_or_default()
}

fn detect_format(path: &str) -> String {
    let head = read_file_head(path, 12);
    if head.len() >= 4 {
        if &head[0..4] == b"ID3\x03" || &head[0..4] == b"ID3\x02" || &head[0..4] == b"ID3\x04" {
            return "MP3".to_string();
        }
        if &head[4..8] == b"ftyp" {
            return "MP4".to_string();
        }
        if head.len() >= 8 && &head[0..4] == b"fLaC" {
            return "FLAC".to_string();
        }
        if &head[0..4] == b"RIFF" {
            return "WAV".to_string();
        }
        if &head[0..2] == [0xFF, 0xFB] || &head[0..2] == [0xFF, 0xF3] {
            return "MP3".to_string();
        }
        if &head[0..4] == b"OggS" {
            return "OGG".to_string();
        }
    }
    std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_uppercase())
        .unwrap_or_else(|| "UNKNOWN".to_string())
}

fn extract_id3_tags(path: &str) -> HashMap<String, String> {
    let mut tags = HashMap::new();
    let data = read_file_head(path, 256 * 1024);
    if data.len() < 10 || &data[0..3] != b"ID3" {
        let mut tail = read_file_head(path, 10);
        let _ = &mut tail;
        return tags;
    }
    let mut pos = 10usize;
    while pos + 10 < data.len() {
        let frame_id = &data[pos..pos + 4];
        if frame_id[0] == 0 {
            break;
        }
        let id = String::from_utf8_lossy(frame_id).trim_end_matches('\0').to_string();
        let size = ((data[pos + 4] as usize) << 21)
            | ((data[pos + 5] as usize) << 14)
            | ((data[pos + 6] as usize) << 7)
            | (data[pos + 7] as usize);
        if size == 0 || pos + 10 + size > data.len() {
            break;
        }
        let frame_data = &data[pos + 10..pos + 10 + size];
        let text = if !frame_data.is_empty() {
            let encoding = frame_data[0];
            let body = &frame_data[1..];
            match encoding {
                0 | 3 => String::from_utf8_lossy(body).trim_end_matches('\0').to_string(),
                1 | 2 => {
                    let (cow, _, _) = encoding_rs::UTF_16LE.decode(body);
                    cow.trim_end_matches('\0').to_string()
                }
                _ => String::from_utf8_lossy(body).to_string(),
            }
        } else {
            String::new()
        };

        let key = match id.as_str() {
            "TIT2" => "Title",
            "TPE1" => "Artist",
            "TALB" => "Album",
            "TYER" | "TDRC" => "Year",
            "TCON" => "Genre",
            "TRCK" => "Track",
            "TPE2" => "Band",
            "TCOM" => "Composer",
            "TPOS" => "Disc",
            "COMM" => "Comment",
            _ => &id,
        };
        tags.insert(key.to_string(), text);
        pos += 10 + size;
    }
    tags
}

#[tauri::command]
pub fn compare_media(
    left_path: String,
    right_path: String,
) -> Result<MediaCompareResult, String> {
    let left_format = detect_format(&left_path);
    let right_format = detect_format(&right_path);

    let left_tags = extract_id3_tags(&left_path);
    let right_tags = extract_id3_tags(&right_path);

    let mut all_keys: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    all_keys.extend(left_tags.keys().cloned());
    all_keys.extend(right_tags.keys().cloned());

    let mut tags = Vec::new();
    let mut diff_count = 0;
    for key in &all_keys {
        let lv = left_tags.get(key).cloned();
        let rv = right_tags.get(key).cloned();
        let different = match (&lv, &rv) {
            (Some(l), Some(r)) => l != r,
            _ => lv.is_some() != rv.is_some(),
        };
        if different {
            diff_count += 1;
        }
        tags.push(MediaTag {
            key: key.clone(),
            left_value: lv,
            right_value: rv,
            different,
        });
    }

    Ok(MediaCompareResult {
        left_format,
        right_format,
        left_duration: None,
        right_duration: None,
        left_bitrate: None,
        right_bitrate: None,
        tags,
        tag_diff_count: diff_count,
    })
}
