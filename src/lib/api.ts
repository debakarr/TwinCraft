import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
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

export async function compareTextFiles(
  leftPath: string,
  rightPath: string,
  options?: TextCompareOptions
): Promise<CompareResult> {
  return invoke("compare_text_files", { leftPath, rightPath, options });
}

export async function compareText(
  left: string,
  right: string,
  options?: TextCompareOptions
): Promise<CompareResult> {
  return invoke("compare_text", { left, right, options });
}

export async function readTextFile(path: string): Promise<string> {
  return invoke("read_text_file", { path });
}

export async function writeTextFile(path: string, content: string): Promise<void> {
  return invoke("write_text_file", { path, content });
}

export async function mergeFiles(
  leftPath: string,
  rightPath: string,
  basePath?: string
): Promise<MergeResult> {
  return invoke("merge_files", { leftPath, rightPath, basePath });
}

export async function mergeThreeWay(
  left: string,
  right: string,
  base: string
): Promise<MergeResult> {
  return invoke("merge_three_way", { left, right, base });
}

export async function compareFolders(
  leftPath: string,
  rightPath: string,
  options?: FolderCompareOptions
): Promise<FolderCompareResult> {
  return invoke("compare_folders", { leftPath, rightPath, options });
}

export async function copyToSide(
  sourcePath: string,
  targetPath: string,
  isDirectory: boolean,
  overwrite: boolean
): Promise<void> {
  return invoke("copy_to_side", { sourcePath, targetPath, isDirectory, overwrite });
}

export async function deleteEntry(path: string, isDirectory: boolean): Promise<void> {
  return invoke("delete_entry", { path, isDirectory });
}

export async function syncFolders(
  leftPath: string,
  rightPath: string,
  direction: string
): Promise<void> {
  return invoke("sync_folders", { leftPath, rightPath, direction });
}

export async function compareHexFiles(
  leftPath: string,
  rightPath: string,
  maxBytes?: number
): Promise<HexCompareResult> {
  return invoke("compare_hex_files", { leftPath, rightPath, maxBytes });
}

export async function compareTableFiles(
  leftPath: string,
  rightPath: string,
  options?: TableCompareOptions
): Promise<TableCompareResult> {
  return invoke("compare_table_files", { leftPath, rightPath, options });
}

export async function compareImages(
  leftPath: string,
  rightPath: string,
  tolerance?: number
): Promise<ImageCompareResult> {
  return invoke("compare_images", { leftPath, rightPath, tolerance });
}

export async function compareMedia(
  leftPath: string,
  rightPath: string
): Promise<MediaCompareResult> {
  return invoke("compare_media", { leftPath, rightPath });
}

export async function compareVersions(
  leftPath: string,
  rightPath: string
): Promise<VersionCompareResult> {
  return invoke("compare_versions", { leftPath, rightPath });
}

export async function compareRegistry(
  leftPath: string,
  rightPath: string
): Promise<RegistryCompareResult> {
  return invoke("compare_registry", { leftPath, rightPath });
}

export async function parsePatch(patchContent: string): Promise<PatchResult> {
  return invoke("parse_patch", { patchContent });
}

export async function applyPatch(
  originalContent: string,
  patchContent: string
): Promise<string> {
  return invoke("apply_patch", { originalContent, patchContent });
}

export async function pickFile(title = "Select File"): Promise<string | null> {
  const result = await openDialog({
    title,
    multiple: false,
    directory: false,
  });
  return result as string | null;
}

export async function pickFolder(title = "Select Folder"): Promise<string | null> {
  const result = await openDialog({
    title,
    multiple: false,
    directory: true,
  });
  return result as string | null;
}

export async function pickSaveFile(
  title = "Save File",
  defaultName = "untitled"
): Promise<string | null> {
  const result = await saveDialog({
    title,
    defaultPath: defaultName,
  });
  return result as string | null;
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
