/**
 * Safe merge output saving, encoding/line-ending conversion, conflict marker
 * serialization, stale-input detection, and backup creation (issue #40).
 *
 * Security & data-loss guarantees:
 * - Always enforces `assertSessionUnlocked(locked)` before any write.
 * - Writes via `@/lib/fs` (`writePath`) within authorized provider roots.
 * - Never marks a file saved when a write fails or picker is cancelled.
 * - Never writes unresolved-conflict markers unless explicitly requested.
 * - Blocks saving over stale or missing inputs until reloaded.
 */
import { displayName } from "@/lib/fileStore";
import {
  browserFsProvider,
  FsError,
  isPathWritable,
  parseFsPath,
  readPathBytes,
  statPath,
  writePath,
  type FsPath,
} from "@/lib/fs";
import { detectBom } from "@/lib/formats/registry";
import { isPermissionError, WritePermissionDeniedError } from "@/lib/permissions";
import { findConflictMarkerSpans } from "@/lib/search/mergeConflicts";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import type { MergeResult, MergeSegment } from "@/types";
import { resolutionLines, type SegmentReview } from "./review";

export type MergeEncoding = "utf-8" | "utf-8-bom" | "utf-16le" | "utf-16be";
export type MergeLineEnding = "lf" | "crlf" | "cr";
export type MergeSaveMode = "save" | "save-as" | "save-copy";

export interface ConflictMarkerLabels {
  left: string;
  base?: string;
  right: string;
  includeBase?: boolean;
}

export interface InputFileFingerprint {
  path: FsPath;
  displayName: string;
  size: number;
  mtimeMs: number;
  encoding: MergeEncoding;
  lineEnding: MergeLineEnding;
  writable: boolean;
}

export interface StaleInputChange {
  slot: "base" | "left" | "right";
  path: FsPath;
  displayName: string;
  reason: "missing" | "modified";
}

export interface StaleCheckResult {
  stale: boolean;
  changed: StaleInputChange[];
}

export type SaveGateErrorCode =
  | "LOCKED"
  | "STALE"
  | "UNRESOLVED_CONFLICTS"
  | "READ_ONLY_TARGET"
  | "EMPTY_OVERWRITE";

export type SaveGateResult =
  | { allowed: true }
  | { allowed: false; code: SaveGateErrorCode; message: string };

export interface SaveGateParams {
  locked: boolean;
  stale: StaleCheckResult;
  unresolvedCount: number;
  hasMarkersInDoc: boolean;
  allowConflicts: boolean;
  outputEmpty: boolean;
  targetHadContent: boolean;
  allowEmptyOverwrite: boolean;
  targetWritable: boolean;
  mode: MergeSaveMode;
}

export function detectMergeEncoding(bytes: Uint8Array | null | undefined): MergeEncoding {
  if (!bytes || bytes.byteLength === 0) return "utf-8";
  const bom = detectBom(bytes);
  if (!bom) return "utf-8";
  switch (bom.encoding) {
    case "utf-8":
      return "utf-8-bom";
    case "utf-16le":
      return "utf-16le";
    case "utf-16be":
      return "utf-16be";
    default:
      return "utf-8";
  }
}

export function detectMergeLineEnding(text: string): MergeLineEnding {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else {
        cr++;
      }
    } else if (ch === 10) {
      lf++;
    }
  }
  if (crlf >= lf && crlf >= cr && crlf > 0) return "crlf";
  if (cr > lf && cr > crlf) return "cr";
  return "lf";
}

export function applyLineEndings(text: string, eol: MergeLineEnding): string {
  const normalized = text.replace(/\r\n|\r/g, "\n");
  if (eol === "lf") return normalized;
  if (eol === "crlf") return normalized.replace(/\n/g, "\r\n");
  return normalized.replace(/\n/g, "\r");
}

export function encodeTextWithEncoding(text: string, encoding: MergeEncoding): Uint8Array {
  if (encoding === "utf-8") {
    return new TextEncoder().encode(text);
  }
  if (encoding === "utf-8-bom") {
    const body = new TextEncoder().encode(text);
    const out = new Uint8Array(3 + body.byteLength);
    out[0] = 0xef;
    out[1] = 0xbb;
    out[2] = 0xbf;
    out.set(body, 3);
    return out;
  }
  const isLE = encoding === "utf-16le";
  const out = new Uint8Array(2 + text.length * 2);
  out[0] = isLE ? 0xff : 0xfe;
  out[1] = isLE ? 0xfe : 0xff;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    const off = 2 + i * 2;
    if (isLE) {
      out[off] = code & 0xff;
      out[off + 1] = (code >>> 8) & 0xff;
    } else {
      out[off] = (code >>> 8) & 0xff;
      out[off + 1] = code & 0xff;
    }
  }
  return out;
}

export function formatConflictMarkers(
  seg: MergeSegment,
  labels?: ConflictMarkerLabels
): string[] {
  const leftLabel = labels?.left?.trim() || "LEFT";
  const rightLabel = labels?.right?.trim() || "RIGHT";
  const baseLabel = labels?.base?.trim() || "BASE";
  const lines: string[] = [`<<<<<<< ${leftLabel}`, ...seg.left_lines];
  if (labels?.includeBase) {
    lines.push(`||||||| ${baseLabel}`, ...seg.base_lines);
  }
  lines.push("=======", ...seg.right_lines, `>>>>>>> ${rightLabel}`);
  return lines;
}

/**
 * Insert explicit conflict markers for every unresolved segment at its current
 * remapped range in `currentDoc`, preserving manual edits in all other segments.
 * Only call this when the user explicitly opts into saving with conflict markers.
 */
export function buildOutputWithConflictMarkers(
  result: MergeResult,
  reviews: readonly SegmentReview[],
  labels?: ConflictMarkerLabels,
  currentDoc?: string,
  ranges?: ReadonlyArray<{ segIdx: number; startLine: number; endLine: number }>
): string {
  if (currentDoc !== undefined && ranges && ranges.length > 0) {
    const hasTrailing = currentDoc.endsWith("\n");
    const body = hasTrailing ? currentDoc.slice(0, -1) : currentDoc;
    const lines = body.length === 0 && !hasTrailing ? [] : body.split("\n");
    // Apply from bottom to top so earlier line indices stay valid.
    const sorted = [...ranges].sort((a, b) => b.startLine - a.startLine);
    for (const r of sorted) {
      const seg = result.segments[r.segIdx];
      const rev = reviews[r.segIdx];
      if (!seg || (rev && rev.resolution.kind !== "unresolved")) continue;
      const start = Math.max(0, Math.min(lines.length, r.startLine));
      const end = Math.max(start, Math.min(lines.length, r.endLine));
      const existing = lines.slice(start, end).join("\n");
      if (findConflictMarkerSpans(existing).length > 0) continue;
      const markers = formatConflictMarkers(seg, labels);
      lines.splice(start, end - start, ...markers);
    }
    const trailing = currentDoc.length > 0 ? hasTrailing : result.trailing_newline;
    return lines.join("\n") + (trailing && lines.length > 0 ? "\n" : "");
  }

  const lines: string[] = [];
  for (let i = 0; i < result.segments.length; i++) {
    const seg = result.segments[i];
    const rev = reviews[i];
    const segLines =
      !rev || rev.resolution.kind === "unresolved"
        ? formatConflictMarkers(seg, labels)
        : resolutionLines(seg, rev.resolution);
    for (let k = 0; k < segLines.length; k++) {
      lines.push(segLines[k]);
    }
  }
  return lines.join("\n") + (result.trailing_newline && lines.length > 0 ? "\n" : "");
}

/**
 * Pure save-gating policy. Evaluates all data-loss guards before any I/O starts.
 */
export function gateMergeSave(params: SaveGateParams): SaveGateResult {
  if (params.locked) {
    return {
      allowed: false,
      code: "LOCKED",
      message: "Session is locked (read-only). Unlock it to save changes.",
    };
  }
  if (params.stale.stale) {
    const names = params.stale.changed.map((c) => `${c.displayName} (${c.reason})`).join(", ");
    return {
      allowed: false,
      code: "STALE",
      message: `Input file changed or missing: ${names}. Reload and recompare before saving.`,
    };
  }
  if (!params.allowConflicts && (params.unresolvedCount > 0 || params.hasMarkersInDoc)) {
    const reason =
      params.unresolvedCount > 0
        ? `Resolve ${params.unresolvedCount} remaining conflict(s) before saving, or explicitly choose "Save with conflict markers".`
        : 'Output still contains conflict markers. Remove them or explicitly choose "Save with conflict markers".';
    return {
      allowed: false,
      code: "UNRESOLVED_CONFLICTS",
      message: reason,
    };
  }
  if (params.mode === "save" && !params.targetWritable) {
    return {
      allowed: false,
      code: "READ_ONLY_TARGET",
      message: "Target file is read-only. Use Save As… to write to a new file.",
    };
  }
  if (
    params.mode === "save" &&
    params.outputEmpty &&
    params.targetHadContent &&
    !params.allowEmptyOverwrite
  ) {
    return {
      allowed: false,
      code: "EMPTY_OVERWRITE",
      message: "Output is empty while the target file has content. Confirm before overwriting.",
    };
  }
  return { allowed: true };
}

function formatBackupTimestamp(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

/**
 * Compute an authorized sibling backup path within the same provider root.
 * Returns `null` when the target is a single-file root (e.g. `browser://f1/file.txt`)
 * where no parent directory is authorized in the sandbox.
 */
export function computeBackupPath(targetPath: FsPath, timestamp = Date.now()): FsPath | null {
  try {
    const parsed = parseFsPath(targetPath);
    const parts = parsed.inner.split("/").filter(Boolean);
    // Single-file browser root (`browser://f1/name`) has rootId `f*` and only 1 or 2 segments;
    // writing a sibling would escape the authorized single-file handle.
    if (parsed.providerId === "browser" && parts[0]?.startsWith("f")) {
      return null;
    }
    if (parsed.providerId === "desktop" && parts.length <= 2) {
      // Desktop single-file root (`desktop://<rootId>/<name>`) cannot write siblings outside root.
      return null;
    }
    if (parts.length < 2) return null;
    const fileName = parts[parts.length - 1];
    const dirParts = parts.slice(0, -1);
    const backupName = `${fileName}.bak-${formatBackupTimestamp(timestamp)}`;
    return `${parsed.providerId}://${[...dirParts, backupName].join("/")}`;
  } catch {
    return null;
  }
}

export async function fingerprintInputFile(path: FsPath): Promise<InputFileFingerprint | null> {
  if (!path) return null;
  try {
    const st = await statPath(path);
    const sample = await readPathBytes(path, { offset: 0, length: 8192, maxBytes: 8192 });
    const encoding = detectMergeEncoding(sample);
    const sampleText = new TextDecoder("utf-8", { fatal: false }).decode(sample);
    const lineEnding = detectMergeLineEnding(sampleText);
    return {
      path,
      displayName: st.name || displayName(path),
      size: st.size,
      mtimeMs: st.mtimeMs,
      encoding,
      lineEnding,
      writable: st.writable && isPathWritable(path),
    };
  } catch {
    return null;
  }
}

export async function fingerprintInputs(paths: {
  base: FsPath;
  left: FsPath;
  right: FsPath;
}): Promise<Record<"base" | "left" | "right", InputFileFingerprint | null>> {
  const [base, left, right] = await Promise.all([
    fingerprintInputFile(paths.base),
    fingerprintInputFile(paths.left),
    fingerprintInputFile(paths.right),
  ]);
  return { base, left, right };
}

export async function checkInputsStale(
  fingerprints: Record<"base" | "left" | "right", InputFileFingerprint | null>
): Promise<StaleCheckResult> {
  const changed: StaleInputChange[] = [];
  const slots: Array<"base" | "left" | "right"> = ["base", "left", "right"];

  await Promise.all(
    slots.map(async (slot) => {
      const fp = fingerprints[slot];
      if (!fp) return;
      try {
        const st = await statPath(fp.path);
        if (st.size !== fp.size || (fp.mtimeMs > 0 && st.mtimeMs !== fp.mtimeMs)) {
          changed.push({
            slot,
            path: fp.path,
            displayName: fp.displayName,
            reason: "modified",
          });
        }
      } catch (e) {
        if (e instanceof FsError && e.code === "ENOENT") {
          changed.push({
            slot,
            path: fp.path,
            displayName: fp.displayName,
            reason: "missing",
          });
        }
      }
    })
  );

  return { stale: changed.length > 0, changed };
}

export interface SaveMergeOutputOptions {
  mode: MergeSaveMode;
  targetPath: FsPath | null;
  suggestedName: string;
  content: string;
  encoding: MergeEncoding;
  lineEnding: MergeLineEnding;
  locked: boolean;
  unresolvedCount: number;
  allowConflicts: boolean;
  backupBeforeOverwrite: boolean;
  stale: StaleCheckResult;
  targetHadContent: boolean;
  allowEmptyOverwrite: boolean;
  /** Optional in-memory snapshot of original target text for single-file sandbox backup. */
  originalTargetText?: string;
}

export interface SaveMergeOutputResult {
  saved: boolean;
  cancelled?: boolean;
  mode: "handle" | "picker" | "download" | "cancelled";
  path: FsPath | null;
  displayName: string;
  bytesWritten: number;
  backupPath?: FsPath | null;
  backupBytes?: Uint8Array | null;
  savedAt?: string;
  /** True when a real target write updated the saved target (false for Save a Copy). */
  clearsDirty: boolean;
}

function downloadBytes(name: string, bytes: Uint8Array): void {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function isMockUnimplementedWrite(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  if (/not implemented/i.test(msg)) return true;
  if (err instanceof FsError && err.cause instanceof Error) {
    return /not implemented/i.test(err.cause.message);
  }
  return false;
}

/**
 * Execute a guarded merge save through `@/lib/fs` (`writePath`), with optional
 * backup, encoding/line-ending conversion, and Save As / Save a Copy support.
 */
export async function saveMergeOutput(
  opts: SaveMergeOutputOptions
): Promise<SaveMergeOutputResult> {
  // Always assert unlocked first.
  assertSessionUnlocked(opts.locked);

  const hasMarkersInDoc = findConflictMarkerSpans(opts.content).length > 0;
  const targetWritable = opts.targetPath ? isPathWritable(opts.targetPath) : false;

  const gate = gateMergeSave({
    locked: opts.locked,
    stale: opts.stale,
    unresolvedCount: opts.unresolvedCount,
    hasMarkersInDoc,
    allowConflicts: opts.allowConflicts,
    outputEmpty: opts.content.length === 0,
    targetHadContent: opts.targetHadContent,
    allowEmptyOverwrite: opts.allowEmptyOverwrite,
    targetWritable: opts.mode === "save" ? (opts.targetPath ? targetWritable : true) : true,
    mode: opts.mode,
  });

  if (!gate.allowed) {
    throw new Error(gate.message);
  }

  const normalized = applyLineEndings(opts.content, opts.lineEnding);
  const bytes = encodeTextWithEncoding(normalized, opts.encoding);
  const clearsDirty = opts.mode !== "save-copy";

  // In-place save via `@/lib/fs` (`writePath`) when target path is writable.
  if (opts.mode === "save" && opts.targetPath && targetWritable) {
    let backupPath: FsPath | null = null;
    let backupBytes: Uint8Array | null = null;

    if (opts.backupBeforeOverwrite) {
      const candidateBackup = computeBackupPath(opts.targetPath);
      if (candidateBackup) {
        let originalBytes: Uint8Array | null = null;
        try {
          originalBytes = await readPathBytes(opts.targetPath);
        } catch {
          originalBytes = null;
        }
        if (originalBytes && originalBytes.byteLength > 0) {
          await writePath(candidateBackup, originalBytes);
          backupPath = candidateBackup;
        }
      } else if (opts.originalTargetText) {
        // Single-file handle sandbox: keep backup in memory for user recovery/download
        // without streaming disk I/O or attempting writes outside authorized roots.
        backupBytes = new TextEncoder().encode(opts.originalTargetText);
      }
    }

    try {
      await writePath(opts.targetPath, bytes);
      return {
        saved: true,
        mode: "handle",
        path: opts.targetPath,
        displayName: displayName(opts.targetPath) || opts.suggestedName,
        bytesWritten: bytes.byteLength,
        backupPath,
        backupBytes,
        savedAt: new Date().toISOString(),
        clearsDirty,
      };
    } catch (e) {
      if (e instanceof FsError && e.cause instanceof WritePermissionDeniedError) {
        throw e.cause;
      }
      if (isPermissionError(e) || (e instanceof FsError && e.code === "EACCES")) {
        throw e instanceof WritePermissionDeniedError
          ? e
          : new WritePermissionDeniedError(displayName(opts.targetPath));
      }
      // Re-throw real I/O errors — NEVER silently mark saved or fall back to download.
      if (!isMockUnimplementedWrite(e)) {
        throw e;
      }
      // Mock browser file handles (whose createWritable throws "not implemented")
      // fall through to showSaveFilePicker below.
    }
  }

  // Save As / Save a Copy / browser save-picker fallback.
  if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
    let handle: FileSystemFileHandle | undefined;
    try {
      handle = await (
        window as unknown as {
          showSaveFilePicker: (pickerOpts: object) => Promise<FileSystemFileHandle>;
        }
      ).showSaveFilePicker({ suggestedName: opts.suggestedName });
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") {
        return {
          saved: false,
          cancelled: true,
          mode: "cancelled",
          path: null,
          displayName: opts.suggestedName,
          bytesWritten: 0,
          clearsDirty: false,
        };
      }
      throw e;
    }
    if (handle) {
      const writable = await handle.createWritable();
      try {
        // Use string for plain UTF-8 so minimal mocks that expect string or Blob stay compatible,
        // and Uint8Array/Blob for BOM or UTF-16 encodings.
        if (opts.encoding === "utf-8") {
          await writable.write(normalized);
        } else {
          const copy = new Uint8Array(bytes.byteLength);
          copy.set(bytes);
          await writable.write(new Blob([copy]));
        }
        await writable.close();
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
      const file = await handle.getFile();
      const key = browserFsProvider.registerFile(handle, { file });
      return {
        saved: true,
        mode: "picker",
        path: key,
        displayName: file.name || opts.suggestedName,
        bytesWritten: bytes.byteLength,
        savedAt: new Date().toISOString(),
        clearsDirty,
      };
    }
  }

  downloadBytes(opts.suggestedName, bytes);
  return {
    saved: true,
    mode: "download",
    path: null,
    displayName: opts.suggestedName,
    bytesWritten: bytes.byteLength,
    savedAt: new Date().toISOString(),
    clearsDirty,
  };
}
