import { getStoredEntry, getStoredFile, storeFile, displayName, touchStoredEntry } from "./fileStore";
import { ensureWriteAccess, isPermissionError, WritePermissionDeniedError } from "./permissions";
import { assertSessionUnlocked } from "./sessions/lock";
import { browserPickFile, browserPickFolder, reloadFromDisk } from "./browserPicker";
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
  planSync,
  canWrite,
  defaultFolderOptions,
  type SyncDirection,
  type SyncOutcome,
  type SyncPlan,
} from "./folderOps";
import type { CompareResult, MergeResult, TextCompareOptions } from "@/types";

export {
  reloadFromDisk,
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
  planSync,
  canWrite,
  defaultFolderOptions,
};
export type { SyncDirection, SyncOutcome, SyncPlan };

export async function pickFile(title: string): Promise<string | null> {
  return browserPickFile(title);
}

export async function pickFolder(title: string): Promise<string | null> {
  return browserPickFolder(title);
}

export async function readFileText(key: string): Promise<string> {
  const file = getStoredFile(key);
  if (!file) throw new Error("Not loaded in this session. Use Browse to pick the file again.");
  let buf: ArrayBuffer;
  try {
    buf = await file.arrayBuffer();
  } catch (e) {
    // Chromium invalidates File snapshots once the file changes on disk.
    if ((e as { name?: string })?.name === "NotReadableError") {
      throw new Error(`"${file.name}" changed or moved on disk. Click Refresh or pick it again.`);
    }
    throw e;
  }
  let text = new TextDecoder("utf-8").decode(buf);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

async function writeThroughHandle(key: string, content: string): Promise<boolean> {
  const entry = getStoredEntry(key);
  if (!entry || entry.kind !== "file" || !entry.handle) return false;
  // File handles from the open-picker only carry read permission, and
  // restored handles lose their grant on reload — request the upgrade as
  // part of the save gesture. Permission failures throw (never return
  // false) so callers surface them instead of silently downloading.
  await ensureWriteAccess(entry.handle, entry.name);
  try {
    const writable = await entry.handle.createWritable();
    await writable.write(content);
    await writable.close();
  } catch (e) {
    if (isPermissionError(e)) {
      throw e instanceof WritePermissionDeniedError ? e : new WritePermissionDeniedError(entry.name);
    }
    throw e;
  }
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
  content: string,
  opts?: { locked?: boolean }
): Promise<{ key: string | null; mode: "handle" | "picker" | "download" | "cancelled" }> {
  assertSessionUnlocked(opts?.locked);
  if (key) {
    const entry = getStoredEntry(key);
    const hasHandle = !!entry && entry.kind === "file" && !!entry.handle;
    if (hasHandle) {
      // In-place save or a clear error — a permission denial must NOT fall
      // through to a surprise download, or "Save" looks like it did nothing.
      try {
        const ok = await writeThroughHandle(key, content);
        if (ok) return { key, mode: "handle" };
      } catch (e) {
        if (isPermissionError(e)) throw e;
        // Non-permission failures (e.g. handles that can't write in this
        // context) fall through to the save-picker/download flow below.
      }
    }
  }
  if ("showSaveFilePicker" in window) {
    let handle: FileSystemFileHandle | undefined;
    try {
      handle = await (
        window as unknown as {
          showSaveFilePicker: (opts: object) => Promise<FileSystemFileHandle>;
        }
      ).showSaveFilePicker({ suggestedName });
    } catch (e) {
      // Dismissing the dialog is a decision, not a failure — never follow
      // it with a surprise download.
      if ((e as { name?: string })?.name === "AbortError") return { key: null, mode: "cancelled" };
    }
    if (handle) {
      const writable = await handle.createWritable();
      try {
        await writable.write(content);
        await writable.close();
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
      const file = await handle.getFile();
      return { key: storeFile(file, handle), mode: "picker" };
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
