import { getStoredEntry, getStoredFile, storeFile, displayName, touchStoredEntry } from "./fileStore";
import { browserPickFile, browserPickFolder } from "./browserPicker";
import { diffText, toLines, defaultTextOptions } from "./textDiff";
import {
  mergeThreeWay,
  resolveSegment,
} from "./merge3";
import {
  compareFolders,
  copyToSide,
  deleteEntry,
  syncFolders,
  canWrite,
  defaultFolderOptions,
  type SyncDirection,
  type SyncOutcome,
} from "./folderOps";
import type { CompareResult, MergeResult, TextCompareOptions } from "@/types";

export {
  displayName,
  diffText,
  toLines,
  defaultTextOptions,
  mergeThreeWay,
  resolveSegment,
  compareFolders,
  copyToSide,
  deleteEntry,
  syncFolders,
  canWrite,
  defaultFolderOptions,
};
export type { SyncDirection, SyncOutcome };

export async function pickFile(title: string): Promise<string | null> {
  return browserPickFile(title);
}

export async function pickFolder(title: string): Promise<string | null> {
  return browserPickFolder(title);
}

export async function readFileText(key: string): Promise<string> {
  const file = getStoredFile(key);
  if (!file) throw new Error("Not loaded in this session. Use Browse to pick the file again.");
  const buf = await file.arrayBuffer();
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

async function writeThroughHandle(key: string, content: string): Promise<boolean> {
  const entry = getStoredEntry(key);
  if (!entry || entry.kind !== "file" || !entry.handle) return false;
  const writable = await entry.handle.createWritable();
  await writable.write(content);
  await writable.close();
  const name = entry.name;
  const newFile = new File([content], name, { type: "text/plain" });
  const stored = getStoredEntry(key);
  if (stored && stored.kind === "file") stored.file = newFile;
  touchStoredEntry(key);
  return true;
}

function downloadContent(name: string, content: string): void {
  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export async function saveTextToFile(
  key: string | null,
  suggestedName: string,
  content: string
): Promise<{ key: string | null; mode: "handle" | "picker" | "download" }> {
  if (key) {
    try {
      const ok = await writeThroughHandle(key, content);
      if (ok) return { key, mode: "handle" };
    } catch {
      // fall through to picker
    }
  }
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await (
        window as unknown as {
          showSaveFilePicker: (opts: object) => Promise<FileSystemFileHandle>;
        }
      ).showSaveFilePicker({ suggestedName });
      const writable = await handle.createWritable();
      await writable.write(content);
      await writable.close();
      const file = await handle.getFile();
      return { key: storeFile(file, handle), mode: "picker" };
    } catch {
      // fall through to download
    }
  }
  downloadContent(suggestedName, content);
  return { key: null, mode: "download" };
}

export async function compareText(
  leftKey: string,
  rightKey: string,
  options: TextCompareOptions = defaultTextOptions
): Promise<CompareResult> {
  const [leftContent, rightContent] = await Promise.all([
    readFileText(leftKey),
    readFileText(rightKey),
  ]);
  return diffText(leftContent, rightContent, options);
}

export async function mergeFiles(
  baseKey: string,
  leftKey: string,
  rightKey: string
): Promise<MergeResult> {
  const [baseContent, leftContent, rightContent] = await Promise.all([
    readFileText(baseKey),
    readFileText(leftKey),
    readFileText(rightKey),
  ]);
  return mergeThreeWay(baseContent, leftContent, rightContent);
}
