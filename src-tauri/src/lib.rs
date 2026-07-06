mod commands;

use commands::{
    folder_compare, hex_compare, image_compare, media_compare, merge,
    registry_compare, table_compare, text_compare, text_patch, version_compare,
};

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            // Text Compare
            text_compare::compare_text,
            text_compare::compare_text_files,
            text_compare::read_text_file,
            text_compare::write_text_file,
            // Text Merge
            merge::merge_three_way,
            merge::merge_files,
            // Folder Compare
            folder_compare::compare_folders,
            folder_compare::compare_folder_contents,
            folder_compare::copy_to_side,
            folder_compare::delete_entry,
            folder_compare::sync_folders,
            // Hex Compare
            hex_compare::compare_hex,
            hex_compare::compare_hex_files,
            // Table Compare
            table_compare::compare_tables,
            table_compare::compare_table_files,
            // Image Compare
            image_compare::compare_images,
            // Media Compare
            media_compare::compare_media,
            // Version Compare
            version_compare::compare_versions,
            // Registry Compare
            registry_compare::compare_registry,
            // Text Patch
            text_patch::parse_patch,
            text_patch::apply_patch,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
