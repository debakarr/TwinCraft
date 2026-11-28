/**
 * Safe report file saving with session lock guard, root confinement, overwrite
 * confirmation, and atomic staged writes via the #20 operation layer (#25).
 */
import {
  executeOperations,
  type ConflictResolution,
  type UndoJournal,
} from "@/lib/folder";
import {
  browserFsProvider,
  desktopFsProvider,
  FsError,
  fsRegistry,
  isProviderPath,
  joinFsPath,
  parentFsPath,
  statPath,
  writePath,
  type FsPath,
  type ProviderRegistry,
} from "@/lib/fs";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { mimeForReportFormat, sanitizeReportFilename } from "./escape";
import { renderReportToBlob } from "./render";
import type {
  ReportDocument,
  ReportFormat,
  ReportOptions,
  ReportStreamDocument,
} from "./types";

export interface SaveReportOptions {
  /** Session read-only lock flag (enforced via `assertSessionUnlocked`). */
  locked?: boolean;
  /** Optional explicit destination `FsPath` (e.g. `memory://...` or `desktop://...`). */
  targetPath?: FsPath;
  /** Authorized roots when writing directly to a provider `FsPath`. */
  roots?: readonly FsPath[];
  /** Overwrite behavior when `targetPath` already exists (default `"ask"`). */
  overwrite?: "ask" | "replace" | "skip";
  /** Confirmation callback when `overwrite === "ask"` and `targetPath` exists. */
  confirmOverwrite?: (targetPath: FsPath) => Promise<boolean>;
  /** Optional undo journal for provider-root writes. */
  journal?: UndoJournal;
  caseSensitive?: boolean;
  /** Skip native pickers and download directly as a browser file. */
  forceDownload?: boolean;
  /** Custom suggested filename stem. */
  suggestedName?: string;
  reportOptions?: Partial<ReportOptions>;
  registry?: ProviderRegistry;
  signal?: AbortSignal;
}

export interface SaveReportResult {
  mode: "provider" | "desktop-picker" | "picker" | "download" | "cancelled" | "skipped";
  path: FsPath | null;
  displayName: string;
  bytesWritten: number;
}

function downloadBlob(filename: string, blob: Blob): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

interface DesktopSaveBridgeWindow {
  twincraftDesktop?: {
    fs?: {
      pickSave?: (opts?: {
        title?: string;
        defaultPath?: string;
        filters?: Array<{ name: string; extensions: string[] }>;
      }) => Promise<{ rootId: string; name: string; kind: "file" | "dir"; fileName: string } | null>;
    };
  };
}

async function writeStagedViaOperationLayer(params: {
  targetPath: FsPath;
  roots: readonly FsPath[];
  blob: Blob;
  locked?: boolean;
  overwrite: "ask" | "replace" | "skip";
  confirmOverwrite?: (targetPath: FsPath) => Promise<boolean>;
  journal?: UndoJournal;
  caseSensitive: boolean;
  registry: ProviderRegistry;
  signal?: AbortSignal;
}): Promise<{ status: "done" | "skipped" | "cancelled"; bytes: number }> {
  const {
    targetPath,
    roots,
    blob,
    locked,
    overwrite,
    confirmOverwrite,
    journal,
    caseSensitive,
    registry,
    signal,
  } = params;

  assertSessionUnlocked(locked);

  // Check if destination already exists before staging so "skip" / declined "ask" never stages unnecessarily.
  let exists = false;
  try {
    await statPath(targetPath, { followSymlinks: false, signal }, registry);
    exists = true;
  } catch (err) {
    if (!(err instanceof FsError) || err.code !== "ENOENT") {
      throw err;
    }
  }

  let effectiveOverwrite: "ask" | "replace" | "skip" = overwrite;
  if (exists) {
    if (overwrite === "skip") {
      return { status: "skipped", bytes: 0 };
    }
    if (overwrite === "ask") {
      if (!confirmOverwrite) {
        throw new FsError("EEXIST", `Destination "${targetPath}" already exists.`, {
          path: targetPath,
        });
      }
      const ok = await confirmOverwrite(targetPath);
      if (!ok) {
        return { status: "cancelled", bytes: 0 };
      }
      effectiveOverwrite = "replace";
    }
  }

  const parent = parentFsPath(targetPath);
  const tmpName = `.twincraft-tmp-report-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const tmpPath = joinFsPath(parent, tmpName);
  const bytes = new Uint8Array(await blob.arrayBuffer());

  await writePath(tmpPath, bytes, { signal }, registry);
  try {
    const resolveConflict = async (): Promise<ConflictResolution> => {
      if (effectiveOverwrite === "replace") return { action: "replace" };
      if (!confirmOverwrite) return { action: "cancel" };
      return (await confirmOverwrite(targetPath)) ? { action: "replace" } : { action: "cancel" };
    };

    const batch = await executeOperations(
      [{ kind: "move", from: tmpPath, to: targetPath, overwrite: effectiveOverwrite }],
      {
        roots: [...roots],
        caseSensitive,
        locked,
        registry,
        journal,
        signal,
        batchLabel: "Save report",
        resolveConflict,
      }
    );

    const first = batch.results[0];
    if (!first || first.status === "failed") {
      throw first?.error ?? new Error("Failed to commit saved report file.");
    }
    if (first.status === "cancelled") {
      return { status: "cancelled", bytes: 0 };
    }
    if (first.status === "skipped") {
      return { status: "skipped", bytes: 0 };
    }
    return { status: "done", bytes: bytes.byteLength };
  } finally {
    // Clean up temp staging file if move was cancelled/skipped/failed.
    const { provider, path: canonicalTmp } = registry.resolve(tmpPath);
    if (provider.remove) {
      await provider.remove(canonicalTmp, { recursive: false }).catch(() => {});
    }
  }
}

/**
 * Render and save a report safely through TwinCraft's provider / operation layer
 * with session lock guard, root confinement, and overwrite protection.
 */
export async function saveReportToFile(
  doc: ReportDocument | ReportStreamDocument,
  format: ReportFormat,
  opts: SaveReportOptions = {}
): Promise<SaveReportResult> {
  assertSessionUnlocked(opts.locked);

  const registry = opts.registry ?? fsRegistry;
  const mime = mimeForReportFormat(format);
  const suggestedName = sanitizeReportFilename(
    opts.suggestedName ?? doc.meta.title ?? "twincraft-report",
    format
  );
  const blob = await renderReportToBlob(doc, format, opts.reportOptions, mime);

  // 1. Explicit provider target path -> goes through #20 operation layer (lock, confinement, staging, undo).
  if (opts.targetPath && isProviderPath(opts.targetPath)) {
    const roots = opts.roots ?? [parentFsPath(opts.targetPath)];
    const outcome = await writeStagedViaOperationLayer({
      targetPath: opts.targetPath,
      roots,
      blob,
      locked: opts.locked,
      overwrite: opts.overwrite ?? "ask",
      confirmOverwrite: opts.confirmOverwrite,
      journal: opts.journal,
      caseSensitive: opts.caseSensitive ?? true,
      registry,
      signal: opts.signal,
    });
    if (outcome.status === "cancelled") {
      return { mode: "cancelled", path: null, displayName: suggestedName, bytesWritten: 0 };
    }
    if (outcome.status === "skipped") {
      return { mode: "skipped", path: null, displayName: suggestedName, bytesWritten: 0 };
    }
    return {
      mode: "provider",
      path: opts.targetPath,
      displayName: suggestedName,
      bytesWritten: outcome.bytes,
    };
  }

  // 2. Direct browser download if explicitly requested.
  if (opts.forceDownload) {
    downloadBlob(suggestedName, blob);
    return {
      mode: "download",
      path: null,
      displayName: suggestedName,
      bytesWritten: blob.size,
    };
  }

  // 3. Electron desktop native save dialog -> writes into confined registered directory via #20 operation layer.
  const desktopBridge =
    typeof window !== "undefined"
      ? (window as unknown as DesktopSaveBridgeWindow).twincraftDesktop?.fs
      : undefined;
  if (desktopBridge && typeof desktopBridge.pickSave === "function") {
    const ext = suggestedName.split(".").pop() ?? format;
    const picked = await desktopBridge.pickSave({
      title: "Save Report",
      defaultPath: suggestedName,
      filters: [{ name: `${format.toUpperCase()} Report`, extensions: [ext] }],
    });
    if (!picked) {
      return { mode: "cancelled", path: null, displayName: suggestedName, bytesWritten: 0 };
    }
    const dirRoot = desktopFsProvider.registerPick({
      rootId: picked.rootId,
      name: picked.name,
      kind: picked.kind,
    });
    const safeLeaf = sanitizeReportFilename(picked.fileName || suggestedName, format);
    const destPath = joinFsPath(dirRoot, safeLeaf);
    const outcome = await writeStagedViaOperationLayer({
      targetPath: destPath,
      roots: [dirRoot],
      blob,
      locked: opts.locked,
      // Native OS Save dialog already asks user before replacing an existing file.
      overwrite: "replace",
      journal: opts.journal,
      caseSensitive: true,
      registry,
      signal: opts.signal,
    });
    return {
      mode: outcome.status === "done" ? "desktop-picker" : "cancelled",
      path: outcome.status === "done" ? destPath : null,
      displayName: safeLeaf,
      bytesWritten: outcome.bytes,
    };
  }

  // 4. Browser File System Access API (`showSaveFilePicker`).
  if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
    let handle: FileSystemFileHandle | undefined;
    try {
      handle = await (
        window as unknown as {
          showSaveFilePicker: (o: object) => Promise<FileSystemFileHandle>;
        }
      ).showSaveFilePicker({ suggestedName });
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") {
        return { mode: "cancelled", path: null, displayName: suggestedName, bytesWritten: 0 };
      }
      throw e;
    }
    if (handle) {
      const writable = await handle.createWritable();
      try {
        await writable.write(blob);
        await writable.close();
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
      const file = typeof handle.getFile === "function" ? await handle.getFile() : undefined;
      const fsPath = browserFsProvider.registerFile(handle, file ? { file } : undefined);
      return {
        mode: "picker",
        path: fsPath,
        displayName: file?.name ?? suggestedName,
        bytesWritten: blob.size,
      };
    }
  }

  // 5. Fallback Blob download.
  downloadBlob(suggestedName, blob);
  return {
    mode: "download",
    path: null,
    displayName: suggestedName,
    bytesWritten: blob.size,
  };
}
