import { displayName } from "./fileStore";
import { isPermissionError, WritePermissionDeniedError } from "./permissions";
import { assertSessionUnlocked } from "./sessions/lock";
import { browserPickFile, browserPickFolder, reloadFromDisk } from "./browserPicker";
import {
  browserFsProvider,
  desktopFsProvider,
  FsError,
  isPathWritable,
  readPathBytes,
  readPathText,
  statPath,
  writePath,
  type FsPath,
} from "./fs";
import {
  decodeText,
  encodeText,
  type BomPolicy,
  type LineEnding,
  type TextDocument,
} from "./text";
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

export async function readFileDocument(
  key: FsPath,
  hint?: string,
  opts?: { forceHint?: boolean; signal?: AbortSignal }
): Promise<TextDocument> {
  const [bytes, st] = await Promise.all([
    readPathBytes(key, { signal: opts?.signal }),
    statPath(key, { signal: opts?.signal }).catch(() => null),
  ]);
  return decodeText(bytes, hint, {
    forceHint: opts?.forceHint,
    ...(st && st.kind === "file" ? { source: { size: st.size, mtimeMs: st.mtimeMs } } : {}),
  });
}

export async function readFileText(key: FsPath, hint?: string): Promise<string> {
  if (hint) {
    const bytes = await readPathBytes(key);
    return decodeText(bytes, hint).text;
  }
  return readPathText(key);
}

function downloadBytes(name: string, bytes: Uint8Array<ArrayBuffer>, encoding = "utf-8"): void {
  const mime =
    encoding === "utf-8" ? "text/plain;charset=utf-8" : "application/octet-stream";
  const blob = new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

export interface SaveTextOptions {
  locked?: boolean;
  /** Target encoding (defaults to `"utf-8"`). */
  encoding?: string;
  /** Whether the source document had a BOM (defaults to `false`). */
  bom?: boolean;
  /** BOM policy on save (defaults to `"preserve"`). */
  bomPolicy?: BomPolicy;
  /** Target line ending (`"\n" | "\r\n" | "\r"`). Omit to keep `content` endings verbatim. */
  lineEnding?: LineEnding;
  /** Explicit final newline policy. Omit to preserve `content`'s existing trailing newline. */
  finalNewline?: boolean;
  trimTrailingWhitespace?: boolean;
  ensureFinalNewline?: boolean;
  normalizeLineEndings?: boolean;
  /** Skip in-place provider write and force Save As picker / download (e.g. "Save as text"). */
  forceSaveAs?: boolean;
}

function encodeContentForSave(
  content: string,
  opts?: SaveTextOptions
): { bytes: Uint8Array<ArrayBuffer>; encoding: string } {
  const hasEncodingOpts =
    opts !== undefined &&
    (opts.encoding !== undefined ||
      opts.bom !== undefined ||
      opts.bomPolicy !== undefined ||
      opts.lineEnding !== undefined ||
      opts.finalNewline !== undefined ||
      opts.trimTrailingWhitespace !== undefined ||
      opts.ensureFinalNewline !== undefined ||
      opts.normalizeLineEndings !== undefined);

  if (!hasEncodingOpts) {
    const encoded = new TextEncoder().encode(content);
    const exact = new Uint8Array(new ArrayBuffer(encoded.byteLength));
    exact.set(encoded);
    return { bytes: exact, encoding: "utf-8" };
  }

  const encoding = opts.encoding ?? "utf-8";
  const hasTrailing = content.endsWith("\r\n") || content.endsWith("\n") || content.endsWith("\r");
  const doc: TextDocument = {
    text: content,
    encoding,
    bom: Boolean(opts.bom),
    confidence: "explicit",
    lineEnding: opts.lineEnding ?? "\n",
    mixedLineEndings: false,
    lineEndingCounts: { "\n": 0, "\r\n": 0, "\r": 0 },
    finalNewline: opts.finalNewline ?? hasTrailing,
  };
  const bytes = encodeText(doc, {
    encoding,
    bomPolicy: opts.bomPolicy ?? "preserve",
    lineEnding: opts.lineEnding,
    finalNewline: opts.finalNewline,
    trimTrailingWhitespace: opts.trimTrailingWhitespace,
    ensureFinalNewline: opts.ensureFinalNewline,
    normalizeLineEndings:
      opts.normalizeLineEndings ?? (opts.lineEnding !== undefined),
  });
  return { bytes, encoding };
}

export async function saveTextToFile(
  key: FsPath | null,
  suggestedName: string,
  content: string,
  opts?: SaveTextOptions
): Promise<{ key: FsPath | null; mode: "handle" | "picker" | "download" | "cancelled" }> {
  assertSessionUnlocked(opts?.locked);
  // Encode BEFORE touching any handle or file picker so unrepresentable characters
  // or read-only encodings fail loudly without data loss or partial writes.
  const { bytes, encoding } = encodeContentForSave(content, opts);

  if (!opts?.forceSaveAs && key && isPathWritable(key)) {
    // In-place save through the active provider — a permission denial must NOT
    // fall through to a surprise download, or "Save" looks like it did nothing.
    try {
      await writePath(key, bytes);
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
        const hasUtf8Bom =
          encoding === "utf-8" &&
          bytes.byteLength >= 3 &&
          bytes[0] === 0xef &&
          bytes[1] === 0xbb &&
          bytes[2] === 0xbf;
        const writePayload: string | Blob =
          encoding === "utf-8" && !hasUtf8Bom
            ? new TextDecoder("utf-8").decode(bytes)
            : new Blob([bytes]);
        await writable.write(writePayload);
        await writable.close();
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
      const file = await handle.getFile();
      return { key: browserFsProvider.registerFile(handle, { file }), mode: "picker" };
    }
  }
  downloadBytes(suggestedName, bytes, encoding);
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
