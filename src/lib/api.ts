import type {
  CompareResult,
  TextCompareOptions,
  FolderCompareResult,
  FolderCompareOptions,
  HexCompareResult,
  TableCompareResult,
  TableCompareOptions,
  ImageCompareResult,
  MediaCompareResult,
  VersionCompareResult,
  RegistryCompareResult,
  MergeResult,
  PatchResult,
} from "@/types";
import { isTauri } from "./isTauri";
import {
  browserCompareText,
  browserCompareTextFiles,
  browserReadTextFile,
  browserWriteTextFile,
  browserMergeFiles,
  browserMergeThreeWay,
  browserCompareFolders,
  browserCopyToSide,
  browserDeleteEntry,
  browserSyncFolders,
  browserCompareHexFiles,
  browserCompareHex,
  browserCompareTableFiles,
  browserCompareImages,
  browserCompareMedia,
  browserCompareVersions,
  browserCompareRegistry,
  browserParsePatch,
  browserApplyPatch,
} from "./browserCompare";
import { browserPickFile, browserPickFolder, browserPickSaveFile } from "./browserPicker";

export async function compareTextFiles(
  leftPath: string,
  rightPath: string,
  options?: TextCompareOptions
): Promise<CompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_text_files", { leftPath, rightPath, options });
  }
  return browserCompareTextFiles(leftPath, rightPath, options);
}

export async function compareText(
  left: string,
  right: string,
  options?: TextCompareOptions
): Promise<CompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_text", { left, right, options });
  }
  return browserCompareText(left, right, options);
}

export async function readTextFile(path: string): Promise<string> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("read_text_file", { path });
  }
  return browserReadTextFile(path);
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("write_text_file", { path, content });
  }
  return browserWriteTextFile(path, content);
}

export async function mergeFiles(
  leftPath: string,
  rightPath: string,
  basePath?: string
): Promise<MergeResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("merge_files", { leftPath, rightPath, basePath });
  }
  return browserMergeFiles(leftPath, rightPath, basePath);
}

export async function mergeThreeWay(
  left: string,
  right: string,
  base: string
): Promise<MergeResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("merge_three_way", { left, right, base });
  }
  return browserMergeThreeWay(left, right, base);
}

export async function compareFolders(
  leftPath: string,
  rightPath: string,
  options?: FolderCompareOptions
): Promise<FolderCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_folders", { leftPath, rightPath, options });
  }
  return browserCompareFolders(leftPath, rightPath, options);
}

export async function copyToSide(
  sourcePath: string,
  targetPath: string,
  isDirectory: boolean,
  overwrite: boolean
): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("copy_to_side", { sourcePath, targetPath, isDirectory, overwrite });
  }
  return browserCopyToSide(sourcePath, targetPath, isDirectory, overwrite);
}

export async function deleteEntry(path: string, isDirectory: boolean): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("delete_entry", { path, isDirectory });
  }
  return browserDeleteEntry(path, isDirectory);
}

export async function syncFolders(
  leftPath: string,
  rightPath: string,
  direction: string
): Promise<void> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("sync_folders", { leftPath, rightPath, direction });
  }
  return browserSyncFolders(leftPath, rightPath, direction);
}

export async function compareHexFiles(
  leftPath: string,
  rightPath: string,
  maxBytes?: number
): Promise<HexCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_hex_files", { leftPath, rightPath, maxBytes });
  }
  return browserCompareHexFiles(leftPath, rightPath, maxBytes);
}

export async function compareHex(
  left: number[],
  right: number[],
  leftSize?: number,
  rightSize?: number
): Promise<HexCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_hex", { left, right, leftSize, rightSize });
  }
  return browserCompareHex(left, right, leftSize, rightSize);
}

export async function compareTableFiles(
  leftPath: string,
  rightPath: string,
  options?: TableCompareOptions
): Promise<TableCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_table_files", { leftPath, rightPath, options });
  }
  return browserCompareTableFiles(leftPath, rightPath, options);
}

export async function compareImages(
  leftPath: string,
  rightPath: string,
  tolerance?: number
): Promise<ImageCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_images", { leftPath, rightPath, tolerance });
  }
  return browserCompareImages(leftPath, rightPath, tolerance);
}

export async function compareMedia(
  leftPath: string,
  rightPath: string
): Promise<MediaCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_media", { leftPath, rightPath });
  }
  return browserCompareMedia(leftPath, rightPath);
}

export async function compareVersions(
  leftPath: string,
  rightPath: string
): Promise<VersionCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_versions", { leftPath, rightPath });
  }
  return browserCompareVersions(leftPath, rightPath);
}

export async function compareRegistry(
  leftPath: string,
  rightPath: string
): Promise<RegistryCompareResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("compare_registry", { leftPath, rightPath });
  }
  return browserCompareRegistry(leftPath, rightPath);
}

export async function parsePatch(patchContent: string): Promise<PatchResult> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("parse_patch", { patchContent });
  }
  return browserParsePatch(patchContent);
}

export async function applyPatch(
  originalContent: string,
  patchContent: string
): Promise<string> {
  if (isTauri()) {
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke("apply_patch", { originalContent, patchContent });
  }
  return browserApplyPatch(originalContent, patchContent);
}

export async function pickFile(title = "Select File"): Promise<string | null> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const result = await open({ title, multiple: false, directory: false });
    return result as string | null;
  }
  return browserPickFile(title);
}

export async function pickFolder(title = "Select Folder"): Promise<string | null> {
  if (isTauri()) {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const result = await open({ title, multiple: false, directory: true });
    return result as string | null;
  }
  return browserPickFolder(title);
}

export async function pickSaveFile(
  title = "Save File",
  defaultName = "untitled"
): Promise<string | null> {
  if (isTauri()) {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const result = await save({ title, defaultPath: defaultName });
    return result as string | null;
  }
  return browserPickSaveFile(title, defaultName);
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "";
  if (bytes === 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  const val = bytes / Math.pow(1024, i);
  return `${val.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

export function formatTimestamp(ts: number | null | undefined): string {
  if (ts === null || ts === undefined) return "";
  const d = new Date(ts * 1000);
  return d.toLocaleString();
}

export function toHex(num: number, pad: number = 8): string {
  return num.toString(16).toUpperCase().padStart(pad, "0");
}

export function bytesToHex(bytes: number[]): string {
  return bytes.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
}

export function bytesToAscii(bytes: number[]): string {
  return bytes
    .map((b) => (b >= 32 && b <= 126 ? String.fromCharCode(b) : "."))
    .join("");
}
