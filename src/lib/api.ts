import { displayName } from "./fileStore";
import { isPermissionError, WritePermissionDeniedError } from "./permissions";
import { assertSessionUnlocked } from "./sessions/lock";
import { browserPickFile, browserPickFolder, reloadFromDisk } from "./browserPicker";
import {
  browserFsProvider,
  desktopFsProvider,
  FsError,
  isPathWritable,
  readPathText,
  writePath,
  type FsPath,
} from "./fs";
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

export async function pickFile(title: string): Promise<FsPath | null> {
  if (desktopFsProvider.isAvailable()) {
    return desktopFsProvider.pickFile(title);
  }
  return browserPickFile(title);
}

export async function pickFolder(title: string): Promise<FsPath | null> {
  if (desktopFsProvider.isAvailable()) {
    return desktopFsProvider.pickFolder(title);
  }
  return browserPickFolder(title);
}

export async function readFileText(key: FsPath): Promise<string> {
  return readPathText(key);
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
  key: FsPath | null,
  suggestedName: string,
  content: string,
  opts?: { locked?: boolean }
): Promise<{ key: FsPath | null; mode: "handle" | "picker" | "download" | "cancelled" }> {
  assertSessionUnlocked(opts?.locked);
  if (key && isPathWritable(key)) {
    // In-place save through the active provider — a permission denial must NOT
    // fall through to a surprise download, or "Save" looks like it did nothing.
    try {
      await writePath(key, new TextEncoder().encode(content));
      return { key, mode: "handle" };
    } catch (e) {
      if (e instanceof FsError && e.cause instanceof WritePermissionDeniedError) {
        throw e.cause;
      }
      if (isPermissionError(e) || (e instanceof FsError && e.code === "EACCES")) {
        throw e instanceof WritePermissionDeniedError
          ? e
          : new WritePermissionDeniedError(displayName(key));
      }
      // Non-permission failures (e.g. mocked handles that can't write in this
      // context) fall through to the save-picker/download flow below.
    }
  }
  if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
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
      return { key: browserFsProvider.registerFile(handle, { file }), mode: "picker" };
    }
  }
  downloadContent(suggestedName, content);
  return { key: null, mode: "download" };
}

export async function compareText(
  leftKey: FsPath,
  rightKey: FsPath,
  options: TextCompareOptions = defaultTextOptions
): Promise<CompareResult> {
  const [leftContent, rightContent] = await Promise.all([
    readFileText(leftKey),
    readFileText(rightKey),
  ]);
  return diffText(leftContent, rightContent, options);
}

export async function mergeFiles(
  baseKey: FsPath,
  leftKey: FsPath,
  rightKey: FsPath
): Promise<MergeResult> {
  const [baseContent, leftContent, rightContent] = await Promise.all([
    readFileText(baseKey),
    readFileText(leftKey),
    readFileText(rightKey),
  ]);
  return mergeThreeWay(baseContent, leftContent, rightContent);
}
