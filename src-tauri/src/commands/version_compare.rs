use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionField {
    pub key: String,
    pub left_value: Option<String>,
    pub right_value: Option<String>,
    pub different: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VersionCompareResult {
    pub fields: Vec<VersionField>,
    pub diff_count: usize,
}

fn read_pe_version(path: &str) -> BTreeMap<String, String> {
    let mut info = BTreeMap::new();
    let bytes = match std::fs::read(path) {
        Ok(b) => b,
        Err(_) => return info,
    };

    if bytes.len() < 64 {
        return info;
    }
    let mz = u16::from_le_bytes([bytes[0], bytes[1]]);
    if mz != 0x5A4D {
        return info;
    }

    info.insert("Type".to_string(), "PE (Windows Executable)".to_string());
    let size = bytes.len();
    info.insert("File Size".to_string(), format!("{} bytes", size));

    let sig_offset = u32::from_le_bytes([
        bytes[60], bytes[61], bytes[62], bytes[63],
    ]) as usize;

    if sig_offset + 24 < bytes.len() {
        let pe_sig = u32::from_le_bytes([
            bytes[sig_offset],
            bytes[sig_offset + 1],
            bytes[sig_offset + 2],
            bytes[sig_offset + 3],
        ]);
        if pe_sig == 0x00004550 {
            info.insert("Signature".to_string(), "PE".to_string());
            let machine = u16::from_le_bytes([
                bytes[sig_offset + 4],
                bytes[sig_offset + 5],
            ]);
            let arch = match machine {
                0x14c => "x86 (32-bit)",
                0x8664 => "x64 (64-bit)",
                0xAA64 => "ARM64",
                0x1C0 => "ARM (32-bit)",
                _ => "Unknown",
            };
            info.insert("Architecture".to_string(), arch.to_string());

            let num_sections = u16::from_le_bytes([
                bytes[sig_offset + 6],
                bytes[sig_offset + 7],
            ]);
            info.insert("Sections".to_string(), num_sections.to_string());

            let timestamp = u32::from_le_bytes([
                bytes[sig_offset + 8],
                bytes[sig_offset + 9],
                bytes[sig_offset + 10],
                bytes[sig_offset + 11],
            ]);
            let dt = chrono::DateTime::from_timestamp(timestamp as i64, 0);
            if let Some(d) = dt {
                info.insert("Timestamp".to_string(), d.format("%Y-%m-%d %H:%M:%S UTC").to_string());
            }
        }
    }

    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("");
    info.insert(
        "Extension".to_string(),
        ext.to_uppercase(),
    );

    info
}

fn read_generic_version(path: &str) -> BTreeMap<String, String> {
    let mut info = BTreeMap::new();
    if let Ok(meta) = std::fs::metadata(path) {
        info.insert("File Size".to_string(), format!("{} bytes", meta.len()));
    }
    let head = read_file_head(path, 16);
    if head.len() >= 4 {
        let kind = if &head[0..4] == b"\x7fELF" {
            "ELF (Linux Executable)"
        } else if head.len() >= 4 && &head[0..4] == b"\xcf\xfa\xed\xfe" {
            "Mach-O 64 (macOS Executable)"
        } else if head.len() >= 4 && &head[0..4] == b"\xfe\xed\xfa\xce" {
            "Mach-O (macOS Executable)"
        } else if &head[0..2] == b"MZ" {
            return read_pe_version(path);
        } else {
            "Unknown Format"
        };
        info.insert("Type".to_string(), kind.to_string());
    }
    info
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

#[tauri::command]
pub fn compare_versions(
    left_path: String,
    right_path: String,
) -> Result<VersionCompareResult, String> {
    let left_info = read_generic_version(&left_path);
    let right_info = read_generic_version(&right_path);

    let mut all_keys: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
    all_keys.extend(left_info.keys().cloned());
    all_keys.extend(right_info.keys().cloned());

    let mut fields = Vec::new();
    let mut diff_count = 0;
    for key in &all_keys {
        let lv = left_info.get(key).cloned();
        let rv = right_info.get(key).cloned();
        let different = match (&lv, &rv) {
            (Some(l), Some(r)) => l != r,
            _ => lv.is_some() != rv.is_some(),
        };
        if different {
            diff_count += 1;
        }
        fields.push(VersionField {
            key: key.clone(),
            left_value: lv,
            right_value: rv,
            different,
        });
    }

    Ok(VersionCompareResult { fields, diff_count })
}
