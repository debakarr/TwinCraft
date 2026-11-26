/**
 * Pure async job executor shared identically by the Web Worker entry and the
 * inline fallback (`runJobInline`), guaranteeing byte-identical results.
 *
 * Must remain free of DOM, window, document, localStorage, File, React,
 * Zustand, and Electron imports.
 */
import { getGrammar } from "@/lib/compare";
import { getFormat } from "@/lib/formats";
import { decodeTextPreservingEndings } from "@/lib/text";
import { extractDocumentBytes } from "@/lib/convert/registry";
import { diffTextAsync } from "@/lib/textDiff";
import { mergeThreeWayAsync } from "@/lib/merge3";
import { compareFolderScanAsync } from "@/lib/folderScanCore";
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
import {
  CancelledError,
  UnsupportedJobError,
  type ExtractTextPayload,
  type FolderScanPayload,
  type HexDiffPayload,
  type JobKind,
  type JobProgress,
  type JobRequest,
  type JobResultMap,
  type Merge3Payload,
  type SearchJobPayload,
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
    case "table-diff":
    case "report":
      throw new UnsupportedJobError(request.kind);
  }
}
