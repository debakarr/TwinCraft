/**
 * Pure async job executor shared identically by the Web Worker entry and the
 * inline fallback (`runJobInline`), guaranteeing byte-identical results.
 *
 * Must remain free of DOM, window, document, localStorage, File, React,
 * Zustand, and Electron imports.
 */
import { getGrammar } from "@/lib/compare/grammar";
import { getFormat } from "@/lib/formats";
import { decodeTextPreservingEndings } from "@/lib/text";
import { extractDocumentBytes } from "@/lib/convert/registry";
import { diffTextAsync } from "@/lib/textDiff";
import { mergeThreeWayAsync } from "@/lib/merge3";
import { compareFolderScanAsync } from "@/lib/folderScanCore";
import { evaluateFolderFilters } from "@/lib/folder/filters";
import { executeSearch } from "@/lib/search/execute";
import {
  BufferHexSource,
  FileHexSource,
  PatchedHexSource,
  diffHexSources,
  type HexSource,
} from "@/lib/hex";
import { computePictureDiffAsync, type PixelBufferView } from "@/lib/picture/diff";
import type { PictureDiffJobInputData, PictureDiffPayload } from "@/lib/picture/types";
import { parseCsv, parseCsvBlob, parseCsvBytes } from "@/lib/table/csv";
import { isXlsxPathOrBytes, parseXlsxWorkbook } from "@/lib/table/xlsx";
import { diffTablesAsync } from "@/lib/table/compare";
import type { TableDocument } from "@/lib/table/types";
import {
  buildFolderMergeReport,
  buildFolderReport,
  buildHexReport,
  buildMergeReportAsync,
  buildPatchReport,
  buildPictureReportDocument,
  buildSnapshotReport,
  buildTableReport,
  buildTextReport,
  extensionForReportFormat,
  mimeForReportFormat,
  streamReportChunks,
  type ReportDocument,
} from "@/lib/report/pure";
import {
  CancelledError,
  UnsupportedJobError,
  type ExtractTextPayload,
  type FolderFilterPayload,
  type FolderScanPayload,
  type HexDiffPayload,
  type JobKind,
  type JobProgress,
  type JobRequest,
  type JobResultMap,
  type Merge3Payload,
  type ReportJobPayload,
  type ReportJobResult,
  type ReportJobSource,
  type SearchJobPayload,
  type SerializedFolderFilterResult,
  type TableDiffPayload,
  type TextDiffPayload,
} from "./protocol";

export const PROGRESS_THROTTLE_MS = 50;

export interface ExecuteHooks {
  isCancelled: () => boolean;
  onProgress?: (progress: JobProgress) => void;
}

function decodeInput(
  text?: string,
  buffer?: ArrayBuffer,
  encodingHint?: string,
  forceHint?: boolean
): string {
  if (text !== undefined) return text;
  if (buffer !== undefined) {
    return decodeTextPreservingEndings(new Uint8Array(buffer), encodingHint, {
      forceHint,
    }).rawText;
  }
  return "";
}

function createThrottledProgress(
  cb?: (progress: JobProgress) => void
): ((done: number, total: number, phase: string) => void) | undefined {
  if (!cb) return undefined;
  let lastSent = -Infinity;
  let lastPhase = "";
  return (done: number, total: number, phase: string) => {
    const now = Date.now();
    const isBoundary = phase !== lastPhase || done >= total || done === 0;
    if (isBoundary || now - lastSent >= PROGRESS_THROTTLE_MS) {
      lastSent = now;
      lastPhase = phase;
      cb({ done, total, phase });
    }
  };
}

export async function executeJob<K extends JobKind>(
  request: JobRequest<K>,
  hooks: ExecuteHooks
): Promise<JobResultMap[K]> {
  const checkCancelled = () => {
    if (hooks.isCancelled()) {
      throw new CancelledError(request.id);
    }
  };
  const onProgress = createThrottledProgress(hooks.onProgress);

  checkCancelled();

  switch (request.kind) {
    case "text-diff": {
      const payload = request.payload as TextDiffPayload;
      const leftText = decodeInput(
        payload.leftText,
        payload.leftBuffer,
        payload.options?.leftEncoding,
        payload.options?.forceLeftEncoding
      );
      const rightText = decodeInput(
        payload.rightText,
        payload.rightBuffer,
        payload.options?.rightEncoding,
        payload.options?.forceRightEncoding
      );
      const grammarId =
        payload.options?.grammarId ??
        (payload.options?.formatId ? getFormat(payload.options.formatId)?.grammarId : undefined);
      const grammar = grammarId ? getGrammar(grammarId) : undefined;
      const result = await diffTextAsync(leftText, rightText, payload.rules, grammar, {
        checkCancelled,
        onProgress,
        timeoutMs: payload.options?.timeoutMs,
        diffOptions: payload.options?.diffOptions,
      });
      checkCancelled();
      return result as JobResultMap[K];
    }

    case "merge3": {
      const payload = request.payload as Merge3Payload;
      const baseText = decodeInput(payload.baseText, payload.baseBuffer);
      const leftText = decodeInput(payload.leftText, payload.leftBuffer);
      const rightText = decodeInput(payload.rightText, payload.rightBuffer);
      const result = await mergeThreeWayAsync(baseText, leftText, rightText, {
        checkCancelled,
        onProgress,
        timeoutMs: payload.timeoutMs,
      });
      checkCancelled();
      return result as JobResultMap[K];
    }

    case "folder-scan": {
      const payload = request.payload as FolderScanPayload;
      const result = await compareFolderScanAsync(payload, {
        checkCancelled,
        onProgress,
      });
      checkCancelled();
      return result as JobResultMap[K];
    }

    case "folder-filter": {
      const payload = request.payload as FolderFilterPayload;
      const deadlineMs =
        typeof payload.timeoutMs === "number" && payload.timeoutMs > 0
          ? Date.now() + payload.timeoutMs
          : undefined;
      const evalRes = evaluateFolderFilters(payload.entries, payload.filterState, {
        selectedPaths: payload.selectedPaths ? new Set(payload.selectedPaths) : undefined,
        excludedPaths: payload.excludedPaths ? new Set(payload.excludedPaths) : undefined,
        statusFilter: payload.statusFilter ?? null,
        nowMs: payload.nowMs,
        checkCancelled,
        deadlineMs,
      });
      checkCancelled();
      const serialized: SerializedFolderFilterResult = {
        matchedPaths: Array.from(evalRes.matchedPaths),
        ancestorPaths: Array.from(evalRes.ancestorPaths),
        suppressedReasons: Array.from(evalRes.suppressedReasons.entries()),
        filterCounts: evalRes.filterCounts,
        groupCounts: evalRes.groupCounts,
        hiddenCount: evalRes.hiddenCount,
        hiddenErrorCount: evalRes.hiddenErrorCount,
        visibleFileCount: evalRes.visibleFileCount,
        totalFileCount: evalRes.totalFileCount,
        ...(evalRes.expressionError ? { expressionError: evalRes.expressionError } : {}),
      };
      return serialized as JobResultMap[K];
    }

    case "search": {
      const payload = request.payload as SearchJobPayload;
      const deadlineMs =
        typeof payload.timeoutMs === "number" && payload.timeoutMs > 0
          ? Date.now() + payload.timeoutMs
          : undefined;
      const outcome = executeSearch(payload.docs, payload.query, {
        selections: payload.selections,
        maxMatches: payload.maxMatches,
        checkCancelled,
        deadlineMs,
      });
      checkCancelled();
      if ("error" in outcome) {
        throw new Error(outcome.error);
      }
      return outcome.result as JobResultMap[K];
    }

    case "hex-diff": {
      const payload = request.payload as HexDiffPayload;
      const toHexSource = (
        buffer?: ArrayBuffer,
        blob?: Blob,
        patches?: Array<[number, number]>
      ): HexSource => {
        const base: HexSource = buffer
          ? new BufferHexSource(buffer)
          : blob
            ? new FileHexSource(blob)
            : new BufferHexSource(new Uint8Array(0));
        return patches && patches.length > 0 ? new PatchedHexSource(base, new Map(patches)) : base;
      };
      const leftSource = toHexSource(payload.leftBuffer, payload.leftBlob, payload.leftPatches);
      const rightSource = toHexSource(payload.rightBuffer, payload.rightBlob, payload.rightPatches);
      const result = await diffHexSources(leftSource, rightSource, payload.options, {
        checkCancelled,
        onProgress,
        timeoutMs: payload.timeoutMs,
      });
      checkCancelled();
      return result as JobResultMap[K];
    }
    case "picture-diff": {
      const payload = request.payload as PictureDiffPayload;
      const toView = (s: PictureDiffJobInputData): PixelBufferView => ({
        width: s.width,
        height: s.height,
        data: new Uint8ClampedArray(s.buffer),
        downscaled: s.downscaled,
        scaleFactor: s.scaleFactor,
      });
      const result = await computePictureDiffAsync(
        toView(payload.left),
        toView(payload.right),
        payload.options,
        { checkCancelled, onProgress }
      );
      checkCancelled();
      return result as JobResultMap[K];
    }
    case "extract-text": {
      const payload = request.payload as ExtractTextPayload;
      onProgress?.(0, 100, "extracting");
      const ctrl = new AbortController();
      const cancelPoll = setInterval(() => {
        if (hooks.isCancelled()) ctrl.abort();
      }, 25);
      const timeoutTimer =
        typeof payload.timeoutMs === "number" && payload.timeoutMs > 0
          ? setTimeout(() => ctrl.abort(), payload.timeoutMs)
          : null;
      try {
        const result = await extractDocumentBytes(new Uint8Array(payload.buffer), payload.path, {
          extractorId: payload.extractorId,
          size: payload.size,
          mtimeMs: payload.mtimeMs,
          signal: ctrl.signal,
        });
        checkCancelled();
        onProgress?.(100, 100, "done");
        return result as JobResultMap[K];
      } finally {
        clearInterval(cancelPoll);
        if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      }
    }
    case "table-diff": {
      const payload = request.payload as TableDiffPayload;
      onProgress?.(0, 100, "parsing");

      const emptyDoc = (): TableDocument => ({
        columns: [],
        rows: [],
        delimiter: ",",
        quote: '"',
        escape: "double",
        hasHeader: false,
        encoding: "utf-8",
        bom: false,
        lineEnding: "\n",
        finalNewline: true,
        truncated: false,
        diagnostics: [],
        warnings: [],
        sourceFormat: "csv",
      });

      const parseSide = async (
        doc: TableDocument | undefined,
        text: string | undefined,
        buffer: ArrayBuffer | undefined,
        blob: Blob | undefined,
        path: string | undefined,
        sheetName: string | undefined
      ): Promise<{ doc: TableDocument; sheets?: string[]; activeSheet?: string }> => {
        checkCancelled();
        if (doc) {
          return {
            doc,
            ...(doc.sheetName ? { sheets: [doc.sheetName], activeSheet: doc.sheetName } : {}),
          };
        }
        if (text !== undefined) {
          return {
            doc: parseCsv(text, {
              ...payload.parseOptions,
              sourceFormat: path?.toLowerCase().endsWith(".tsv") ? "tsv" : "csv",
            }),
          };
        }
        if (buffer !== undefined) {
          const bytes = new Uint8Array(buffer);
          if (isXlsxPathOrBytes(path, bytes)) {
            const ctrl = new AbortController();
            const wb = await parseXlsxWorkbook(bytes, {
              path,
              hasHeader: payload.parseOptions?.hasHeader,
              maxRows: payload.parseOptions?.maxRows,
              maxColumns: payload.parseOptions?.maxColumns,
              signal: ctrl.signal,
            });
            checkCancelled();
            const selected =
              (sheetName ? wb.sheets.find((s) => s.name === sheetName) : undefined) ?? wb.sheets[0];
            const chosenDoc = selected?.table ?? emptyDoc();
            if (wb.warnings.length > 0) {
              for (const w of wb.warnings) {
                if (!chosenDoc.warnings.includes(w)) chosenDoc.warnings.push(w);
              }
            }
            return {
              doc: chosenDoc,
              sheets: wb.sheets.map((s) => s.name),
              activeSheet: selected?.name ?? "",
            };
          }
          return { doc: parseCsvBytes(bytes, { ...payload.parseOptions, path }) };
        }
        if (blob !== undefined) {
          if (isXlsxPathOrBytes(path)) {
            const bytes = new Uint8Array(await blob.arrayBuffer());
            checkCancelled();
            const wb = await parseXlsxWorkbook(bytes, {
              path,
              hasHeader: payload.parseOptions?.hasHeader,
              maxRows: payload.parseOptions?.maxRows,
              maxColumns: payload.parseOptions?.maxColumns,
            });
            checkCancelled();
            const selected =
              (sheetName ? wb.sheets.find((s) => s.name === sheetName) : undefined) ?? wb.sheets[0];
            const chosenDoc = selected?.table ?? emptyDoc();
            if (wb.warnings.length > 0) {
              for (const w of wb.warnings) {
                if (!chosenDoc.warnings.includes(w)) chosenDoc.warnings.push(w);
              }
            }
            return {
              doc: chosenDoc,
              sheets: wb.sheets.map((s) => s.name),
              activeSheet: selected?.name ?? "",
            };
          }
          const parsed = await parseCsvBlob(blob, {
            ...payload.parseOptions,
            path,
            checkCancelled,
            onProgress,
          });
          return { doc: parsed };
        }
        return { doc: emptyDoc() };
      };

      const [leftParsed, rightParsed] = await Promise.all([
        parseSide(
          payload.leftDoc,
          payload.leftText,
          payload.leftBuffer,
          payload.leftBlob,
          payload.leftPath,
          payload.leftSheet
        ),
        parseSide(
          payload.rightDoc,
          payload.rightText,
          payload.rightBuffer,
          payload.rightBlob,
          payload.rightPath,
          payload.rightSheet
        ),
      ]);
      checkCancelled();

      const result = await diffTablesAsync(leftParsed.doc, rightParsed.doc, payload.rules, {
        checkCancelled,
        onProgress,
        timeoutMs: payload.timeoutMs,
      });
      if (leftParsed.sheets || rightParsed.sheets) {
        result.sheetInfo = {
          leftSheets: leftParsed.sheets ?? [],
          rightSheets: rightParsed.sheets ?? [],
          activeLeftSheet: leftParsed.activeSheet ?? "",
          activeRightSheet: rightParsed.activeSheet ?? "",
        };
      }
      checkCancelled();
      return result as JobResultMap[K];
    }
    case "report": {
      const payload = request.payload as ReportJobPayload;
      onProgress?.(10, 100, "building");
      const doc = await buildReportDocumentFromSource(payload.source, payload.options);
      checkCancelled();
      onProgress?.(60, 100, "rendering");
      const parts: string[] = [];
      for await (const chunk of streamReportChunks(doc, payload.format, payload.options)) {
        checkCancelled();
        parts.push(chunk);
      }
      const rendered = parts.join("");
      const byteLength = new TextEncoder().encode(rendered).byteLength;
      onProgress?.(100, 100, "done");
      const out: ReportJobResult = {
        report: doc,
        rendered,
        format: payload.format,
        mimeType: mimeForReportFormat(payload.format),
        suggestedExtension: extensionForReportFormat(payload.format),
        byteLength,
      };
      return out as JobResultMap[K];
    }
    default:
      throw new UnsupportedJobError(request.kind);
  }
}

async function buildReportDocumentFromSource(
  source: ReportJobSource,
  options?: ReportJobPayload["options"]
): Promise<ReportDocument> {
  switch (source.kind) {
    case "precomputed":
      return source.report;
    case "text":
      return buildTextReport(source.input, options);
    case "folder":
      return buildFolderReport(source.input, options);
    case "table":
      return buildTableReport(source.input, options);
    case "merge":
      return buildMergeReportAsync(source.input, options);
    case "hex":
      return buildHexReport(source.input, options);
    case "picture":
      return buildPictureReportDocument(source.input, options);
    case "patch":
      return buildPatchReport(source.input, options);
    case "snapshot":
      return buildSnapshotReport(source.input, options);
    case "folder-merge":
      return buildFolderMergeReport(source.input, options);
  }
}
