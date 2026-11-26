/**
 * Guarded save path for edited `TableDocument`s through `@/lib/fs` and `@/lib/text`.
 *
 * Enforces `assertSessionUnlocked`, preserves encoding/BOM/line endings/delimiter/quoting,
 * and refuses direct overwrite of binary XLSX workbooks.
 */
import { getStoredEntry, replaceStoredFile } from "@/lib/fileStore";
import { isPathWritable, writePath } from "@/lib/fs";
import { ensureWriteAccess, isPermissionError, WritePermissionDeniedError } from "@/lib/permissions";
import { assertSessionUnlocked } from "@/lib/sessions/lock";
import { encodeText, type TextDocument } from "@/lib/text";
import { serializeCsv, type CsvSerializeOptions } from "./csv";
import type { TableDocument } from "./types";

export interface SaveTableResult {
  mode: "provider" | "handle" | "picker" | "download" | "cancelled";
  bytesWritten: number;
  suggestedName: string;
}

function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/**
 * Serialize and safely save an edited `TableDocument` respecting the session
 * lock guard, original encoding, BOM, line endings, delimiter, and quoting.
 */
export async function saveTableDocument(
  key: string,
  doc: TableDocument,
  opts: {
    locked?: boolean;
    serialize?: CsvSerializeOptions;
    forceSaveAs?: boolean;
    suggestedName?: string;
  } = {}
): Promise<SaveTableResult> {
  assertSessionUnlocked(opts.locked);

  if (doc.sourceFormat === "xlsx" && !opts.forceSaveAs) {
    throw new Error(
      "Direct overwrite of XLSX workbooks is not supported. Use Export / Save As CSV to save edited rows safely."
    );
  }

  const csvText = serializeCsv(doc, opts.serialize);
  const lineEnding = opts.serialize?.lineEnding ?? doc.lineEnding ?? "\n";
  const textDoc: TextDocument = {
    text: csvText.replace(/\r\n/g, "\n").replace(/\r/g, "\n"),
    encoding: doc.encoding || "utf-8",
    bom: doc.bom,
    confidence: "explicit",
    lineEnding,
    mixedLineEndings: false,
    lineEndingCounts: { "\n": 0, "\r\n": 0, "\r": 0 },
    finalNewline: opts.serialize?.finalNewline ?? doc.finalNewline,
  };

  const encodedBytes = encodeText(textDoc, {
    encoding: doc.encoding || "utf-8",
    bomPolicy: doc.bom ? "preserve" : "strip",
    lineEnding,
    finalNewline: textDoc.finalNewline,
  });

  const entry = getStoredEntry(key);
  const defaultExt = (opts.serialize?.delimiter ?? doc.delimiter) === "\t" ? ".tsv" : ".csv";
  const baseName =
    opts.suggestedName ??
    (entry?.name ? entry.name.replace(/\.xlsx?m?$/i, defaultExt) : `table${defaultExt}`);

  // 1. Direct provider write (browser://, desktop://, mem:// with write capability)
  if (!opts.forceSaveAs && key && isPathWritable(key)) {
    try {
      await writePath(key, encodedBytes);
      if (entry && entry.kind === "file") {
        const copy = new Uint8Array(encodedBytes.byteLength);
        copy.set(encodedBytes);
        replaceStoredFile(
          key,
          new File([copy], entry.name, { type: entry.file.type || "text/csv", lastModified: Date.now() })
        );
      }
      return { mode: "provider", bytesWritten: encodedBytes.byteLength, suggestedName: baseName };
    } catch (e) {
      if (isPermissionError(e) || e instanceof WritePermissionDeniedError) throw e;
      // Fall through to handle / Save-As picker
    }
  }

  // 2. Direct legacy handle write when available
  if (!opts.forceSaveAs && entry && entry.kind === "file" && entry.handle) {
    await ensureWriteAccess(entry.handle, entry.name);
    const writable = await entry.handle.createWritable();
    try {
      const copy = new Uint8Array(encodedBytes.byteLength);
      copy.set(encodedBytes);
      await writable.write(new Blob([copy]));
      await writable.close();
      const refreshed =
        typeof entry.handle.getFile === "function" ? await entry.handle.getFile() : null;
      replaceStoredFile(
        key,
        refreshed ??
          new File([copy], entry.name, { type: entry.file.type || "text/csv", lastModified: Date.now() })
      );
      return { mode: "handle", bytesWritten: encodedBytes.byteLength, suggestedName: entry.name };
    } catch (e) {
      await writable.abort().catch(() => {});
      throw e;
    }
  }

  // 3. Save-As picker (matches TextCompareView / HexCompareView AbortError rules)
  if (typeof window !== "undefined" && "showSaveFilePicker" in window) {
    let handle: FileSystemFileHandle | undefined;
    try {
      handle = await (
        window as unknown as {
          showSaveFilePicker: (opts: object) => Promise<FileSystemFileHandle>;
        }
      ).showSaveFilePicker({ suggestedName: baseName });
    } catch (e) {
      if ((e as { name?: string })?.name === "AbortError") {
        return { mode: "cancelled", bytesWritten: 0, suggestedName: baseName };
      }
      throw e;
    }
    if (handle) {
      const writable = await handle.createWritable();
      try {
        const copy = new Uint8Array(encodedBytes.byteLength);
        copy.set(encodedBytes);
        await writable.write(new Blob([copy]));
        await writable.close();
        if (key && entry && entry.kind === "file") {
          const savedFile =
            typeof handle.getFile === "function"
              ? await handle.getFile()
              : new File([copy], baseName, { type: "text/csv", lastModified: Date.now() });
          replaceStoredFile(key, savedFile);
        }
        return { mode: "picker", bytesWritten: encodedBytes.byteLength, suggestedName: baseName };
      } catch (e) {
        await writable.abort().catch(() => {});
        throw e;
      }
    }
  }

  // 4. Download fallback when showSaveFilePicker is unsupported (Firefox/Safari)
  const copy = new Uint8Array(encodedBytes.byteLength);
  copy.set(encodedBytes);
  const file = new File([copy], baseName, { type: "text/csv", lastModified: Date.now() });
  if (typeof document !== "undefined") {
    downloadBlob(baseName, file);
  }
  if (key && entry && entry.kind === "file") {
    replaceStoredFile(key, file);
  }
  return { mode: "download", bytesWritten: encodedBytes.byteLength, suggestedName: baseName };
}
