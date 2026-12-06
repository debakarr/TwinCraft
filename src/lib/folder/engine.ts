/**
 * Pure, worker-safe folder comparison criteria engine (issue #18).
 *
 * Implements the 4-stage comparison pipeline:
 * 1. Quick test (size, timestamp w/ tolerance+DST+timezone, name case, attributes/Unix metadata)
 * 2. Content dispatch (`contentWhen` + `auto` threshold)
 * 3. Content test (`binary`, `crc32`, `rules` [symmetric + extraction fallback], `version`)
 * 4. Verdict combination (`overrideQuick`, three-way verdict summary, error/unknown/link statuses)
 *
 * Zero DOM, window, document, localStorage, React, Zustand, or Electron dependencies.
 */
import { compareStructuredText, structureLanguageFor, structureLanguageLabel } from "@/lib/structure";
import { getGrammar } from "@/lib/compare/grammar";
import { contentEqual, type ComparisonRules } from "@/lib/compare/rules";
import { extractDocumentBytes } from "@/lib/convert/registry";
import { resolveFormat, rulesFor } from "@/lib/formats";
import { FsError, checkAborted, isFsError } from "@/lib/fs/errors";
import { DEFAULT_CHUNK_BYTES, readStreamBytes, streamsEqual } from "@/lib/fs/streams";
import type { FileSystemProvider, FsDirEntry, FsPath, FsStat } from "@/lib/fs/types";
import type { EntryStatus, FolderCompareOptions, FolderEntry, FolderRollupCounts, FolderStats } from "@/types";
import { compareAttributes } from "./attributes";
import { FolderCriteriaCache } from "./cache";
import { crc32Bytes, crc32Stream } from "./crc32";
import {
  DEFAULT_AUTO_BINARY_MAX_BYTES,
  DEFAULT_VERSION_FIELDS,
  isProtectedOsFile,
  type ComparisonDetail,
  type ContentTest,
  type EntrySideInfo,
  type FolderCriteria,
  type VersionInfo,
} from "./criteria";
import { MAX_SYMLINK_DEPTH, resolveSymlinkForWalk } from "./symlinks";
import { compareTimestamps } from "./timestamp";
import { compareVersionInfo, extractVersionInfo } from "./version";

export const FORMAT_SAMPLE_BYTES = 8192;

export interface QuickTestOutcome {
  result: "equal" | "different" | "unknown";
  status: "equal" | "different" | "left_newer" | "right_newer" | "link";
  reasons: string[];
  sizeDiff: boolean;
  mtimeDiff: boolean;
  isSymlinkPair: boolean;
  metadata?: ComparisonDetail["metadata"];
}

export interface ContentTestOutcome {
  result: "equal" | "different" | "error" | "unknown";
  method: "crc32" | "binary" | "rules" | "structure" | "version";
  reason?: string;
  error?: { code: string; message: string };
  leftCrc32?: number;
  rightCrc32?: number;
  leftVersion?: VersionInfo | null;
  rightVersion?: VersionInfo | null;
  conversionFallback?: string;
}

export interface PairCompareOutcome {
  status: EntryStatus;
  detail: ComparisonDetail;
  leftCrc32?: number;
  rightCrc32?: number;
  leftVersion?: VersionInfo | null;
  rightVersion?: VersionInfo | null;
  conversionFallback?: string;
}

/** Build canonical `EntrySideInfo`, omitting undefined optional fields for JSON parity. */
export function buildEntrySideInfo(input: {
  size: number;
  mtimeMs: number;
  kind?: EntrySideInfo["kind"];
  mode?: number;
  uid?: number;
  gid?: number;
  attrs?: number;
  linkTarget?: string;
  crc32?: number;
  version?: VersionInfo | null;
}): EntrySideInfo {
  const out: EntrySideInfo = {
    size: input.size,
    mtimeMs: input.mtimeMs,
    kind: input.kind ?? "file",
  };
  if (input.mode !== undefined) out.mode = input.mode;
  if (input.uid !== undefined) out.uid = input.uid;
  if (input.gid !== undefined) out.gid = input.gid;
  if (input.attrs !== undefined) out.attrs = input.attrs;
  if (input.linkTarget !== undefined) out.linkTarget = input.linkTarget;
  if (input.crc32 !== undefined) out.crc32 = input.crc32;
  if (input.version !== undefined) out.version = input.version;
  return out;
}

/** Step 1: evaluate quick metadata criteria (size, mtime, attributes, symlinks). */
export function evaluateQuickTest(
  left: EntrySideInfo,
  right: EntrySideInfo,
  criteria: FolderCriteria
): QuickTestOutcome {
  // Handle unfollowed symlinks and kind mismatches before file size/mtime checks.
  if (left.kind === "symlink" || right.kind === "symlink") {
    if (left.kind === "symlink" && right.kind === "symlink") {
      const sameTarget = left.linkTarget === right.linkTarget;
      return {
        result: sameTarget ? "equal" : "different",
        status: sameTarget ? "link" : "different",
        reasons: [sameTarget ? "symlink targets match" : "symlink target differs"],
        sizeDiff: false,
        mtimeDiff: false,
        isSymlinkPair: true,
      };
    }
    return {
      result: "different",
      status: "different",
      reasons: [`entry kind differs (${left.kind} vs ${right.kind})`],
      sizeDiff: false,
      mtimeDiff: false,
      isSymlinkPair: true,
    };
  }

  const reasons: string[] = [];
  let sizeDiff = false;
  let mtimeDiff = false;
  let mtimeStatus: "equal" | "left_newer" | "right_newer" = "equal";

  if (criteria.quick.size && left.size !== right.size) {
    sizeDiff = true;
    reasons.push(`size differs (${left.size} vs ${right.size} bytes)`);
  }

  if (criteria.quick.mtime.enabled) {
    const ts = compareTimestamps(left.mtimeMs, right.mtimeMs, criteria.quick.mtime);
    if (ts.result !== "equal") {
      mtimeDiff = true;
      mtimeStatus = ts.result;
      if (ts.reason) reasons.push(ts.reason);
    }
  }

  const attrOutcome = compareAttributes(left, right, criteria.quick.attributes);
  if (attrOutcome && attrOutcome.reasons.length > 0) {
    reasons.push(...attrOutcome.reasons);
  }
  const attrDiff = attrOutcome?.metadata.result === "different";

  const anyQuickEnabled =
    criteria.quick.size || criteria.quick.mtime.enabled || criteria.quick.attributes.enabled;

  if (!anyQuickEnabled) {
    return {
      result: "unknown",
      status: "equal",
      reasons: [],
      sizeDiff: false,
      mtimeDiff: false,
      isSymlinkPair: false,
      ...(attrOutcome ? { metadata: attrOutcome.metadata } : {}),
    };
  }

  if (sizeDiff) {
    return {
      result: "different",
      status: "different",
      reasons,
      sizeDiff,
      mtimeDiff,
      isSymlinkPair: false,
      ...(attrOutcome ? { metadata: attrOutcome.metadata } : {}),
    };
  }

  if (mtimeDiff) {
    return {
      result: "different",
      status: mtimeStatus,
      reasons,
      sizeDiff,
      mtimeDiff,
      isSymlinkPair: false,
      ...(attrOutcome ? { metadata: attrOutcome.metadata } : {}),
    };
  }

  if (attrDiff) {
    return {
      result: "different",
      status: "different",
      reasons,
      sizeDiff,
      mtimeDiff,
      isSymlinkPair: false,
      ...(attrOutcome ? { metadata: attrOutcome.metadata } : {}),
    };
  }

  return {
    result: "equal",
    status: "equal",
    reasons,
    sizeDiff: false,
    mtimeDiff: false,
    isSymlinkPair: false,
    ...(attrOutcome ? { metadata: attrOutcome.metadata } : {}),
  };
}

/** Step 2: decide whether to run a content test based on quick result and `contentWhen`. */
export function shouldRunContentTest(quick: QuickTestOutcome, criteria: FolderCriteria): boolean {
  if (quick.isSymlinkPair) return false;
  if (criteria.content === "none") return false;
  switch (criteria.contentWhen) {
    case "always":
      return true;
    case "if-quick-same":
      return quick.result === "equal";
    case "if-quick-different":
      return quick.result === "different";
  }
}

/** Resolve `"auto"` content test into `"binary"` (< 64 MiB default) or `"crc32"` (>= threshold). */
export function resolveEffectiveContentMethod(
  criteria: FolderCriteria,
  leftSize: number,
  rightSize: number
): Exclude<ContentTest, "none" | "auto"> {
  if (criteria.content === "auto") {
    const threshold = criteria.autoBinaryMaxBytes ?? DEFAULT_AUTO_BINARY_MAX_BYTES;
    return Math.max(leftSize, rightSize) < threshold ? "binary" : "crc32";
  }
  if (criteria.content === "none") {
    return "binary";
  }
  return criteria.content;
}

/** Step 4: combine quick and optional content outcomes into final status and structured detail. */
export function combineVerdict(
  quick: QuickTestOutcome,
  content: ContentTestOutcome | undefined,
  criteria: FolderCriteria
): { status: EntryStatus; detail: ComparisonDetail } {
  if (!content) {
    let method: ComparisonDetail["method"];
    if (quick.isSymlinkPair) {
      method = "metadata";
    } else if (quick.sizeDiff) {
      method = "size";
    } else if (quick.mtimeDiff) {
      method = "mtime";
    } else if (quick.metadata?.result === "different") {
      method = "metadata";
    } else if (criteria.quick.size) {
      method = "size";
    } else if (criteria.quick.mtime.enabled) {
      method = "mtime";
    } else if (criteria.quick.attributes.enabled) {
      method = "metadata";
    } else {
      method = "none";
    }

    const detail: ComparisonDetail = {
      method,
      quick: { result: quick.result, reasons: quick.reasons },
      ...(quick.metadata ? { metadata: quick.metadata } : {}),
    };
    return { status: quick.status, detail };
  }

  const contentDetail: NonNullable<ComparisonDetail["content"]> = {
    result: content.result,
    method: content.method,
    ...(content.reason ? { reason: content.reason } : {}),
  };

  if (content.result === "error") {
    return {
      status: "error",
      detail: {
        method: content.method,
        quick: { result: quick.result, reasons: quick.reasons },
        content: contentDetail,
        ...(quick.metadata ? { metadata: quick.metadata } : {}),
        error: content.error ?? {
          code: "EIO",
          message: content.reason ?? "Content comparison failed.",
        },
      },
    };
  }

  if (content.result === "unknown") {
    return {
      status: "unknown",
      detail: {
        method: content.method,
        quick: { result: quick.result, reasons: quick.reasons },
        content: contentDetail,
        ...(quick.metadata ? { metadata: quick.metadata } : {}),
      },
    };
  }

  if (content.result === "different") {
    return {
      status: "different",
      detail: {
        method: content.method,
        quick: { result: quick.result, reasons: quick.reasons },
        content: contentDetail,
        ...(quick.metadata ? { metadata: quick.metadata } : {}),
      },
    };
  }

  // content.result === "equal"
  if (quick.result === "different") {
    let verdictSummary: string;
    if (quick.metadata?.result === "different" && !quick.sizeDiff && !quick.mtimeDiff) {
      verdictSummary = `same content, different metadata (${quick.metadata.fields.join(", ")})`;
    } else if (quick.mtimeDiff && !quick.sizeDiff && quick.metadata?.result !== "different") {
      verdictSummary = "same content, different timestamp";
    } else {
      verdictSummary = `same content, quick differs (${quick.reasons.join("; ")})`;
    }

    if (criteria.overrideQuick) {
      return {
        status: "equal",
        detail: {
          method: content.method,
          quick: { result: quick.result, reasons: quick.reasons },
          content: contentDetail,
          ...(quick.metadata ? { metadata: quick.metadata } : {}),
          overridden: true,
          verdictSummary,
        },
      };
    }

    return {
      status: quick.status,
      detail: {
        method: content.method,
        quick: { result: quick.result, reasons: quick.reasons },
        content: contentDetail,
        ...(quick.metadata ? { metadata: quick.metadata } : {}),
        verdictSummary,
      },
    };
  }

  return {
    status: "equal",
    detail: {
      method: content.method,
      quick: { result: quick.result, reasons: quick.reasons },
      content: contentDetail,
      ...(quick.metadata ? { metadata: quick.metadata } : {}),
    },
  };
}

/** Build an error `PairCompareOutcome` when a single entry failed during walk or read. */
export function makeErrorOutcome(
  code: string,
  message: string,
  method: ComparisonDetail["method"] = "none"
): PairCompareOutcome {
  return {
    status: "error",
    detail: {
      method,
      quick: { result: "unknown", reasons: [message] },
      error: { code, message },
    },
  };
}

function bytesEqualLocal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const STRUCTURE_DECODER = new TextDecoder("utf-8", { fatal: false });

/**
 * Structural comparison of a JSON/YAML/TOML pair. `applies` is false when either
 * path is not JSON, YAML or TOML. When a file does not parse, `result` is absent and
 * `note` explains the fallback to the rules test.
 */
export function compareStructureBytes(
  leftPath: string,
  rightPath: string,
  leftBytes: Uint8Array,
  rightBytes: Uint8Array
): { applies: false } | { applies: true; result?: ContentTestOutcome; note?: string } {
  const leftLanguage = structureLanguageFor(leftPath);
  const rightLanguage = structureLanguageFor(rightPath);
  if (!leftLanguage || !rightLanguage) return { applies: false };
  const res = compareStructuredText(
    STRUCTURE_DECODER.decode(leftBytes),
    STRUCTURE_DECODER.decode(rightBytes),
    { allowComments: true, leftLanguage, rightLanguage, maxChanges: 1 }
  );
  if (!res.ok) {
    const lang = structureLanguageLabel(res.language);
    return {
      applies: true,
      note: `The ${res.side} file is not valid ${lang} (${res.error.message}, line ${res.error.line}); compared as text.`,
    };
  }
  if (res.result.equal) return { applies: true, result: { result: "equal", method: "structure" } };
  const first = res.result.changes[0];
  return {
    applies: true,
    result: {
      result: "different",
      method: "structure",
      reason: first ? `data differs at ${first.pathText} (${first.kind})` : "data differs",
    },
  };
}

/**
 * Pure in-memory content comparison for worker batches (`FolderFileInput` with `ArrayBuffer`).
 * Supports `binary`, `crc32`, `rules` (symmetric + text extraction fallback), `version`, and `auto`.
 */
export async function compareContentFromBuffers(args: {
  leftPath: string;
  rightPath: string;
  leftInfo: EntrySideInfo;
  rightInfo: EntrySideInfo;
  leftBytes: Uint8Array;
  rightBytes: Uint8Array;
  criteria: FolderCriteria;
  rulesOverride?: Partial<ComparisonRules>;
  signal?: AbortSignal;
}): Promise<ContentTestOutcome> {
  const { leftPath, rightPath, leftInfo, rightInfo, leftBytes, rightBytes, criteria, rulesOverride, signal } =
    args;
  checkAborted(signal);
  const method = resolveEffectiveContentMethod(criteria, leftInfo.size, rightInfo.size);

  if (
    criteria.maxContentBytes !== undefined &&
    Math.max(leftInfo.size, rightInfo.size) > criteria.maxContentBytes
  ) {
    return {
      result: "error",
      method,
      reason: `File size exceeds per-file content budget (${criteria.maxContentBytes} bytes).`,
      error: {
        code: "EPERM",
        message: `File size exceeds per-file content budget (${criteria.maxContentBytes} bytes).`,
      },
    };
  }

  if (method === "binary") {
    if (leftInfo.size !== rightInfo.size) {
      return { result: "different", method: "binary", reason: "file sizes differ" };
    }
    const eq = bytesEqualLocal(leftBytes, rightBytes);
    return {
      result: eq ? "equal" : "different",
      method: "binary",
      ...(eq ? {} : { reason: "binary content differs" }),
    };
  }

  if (method === "crc32") {
    const leftCrc32 = leftInfo.crc32 ?? crc32Bytes(leftBytes);
    const rightCrc32 = rightInfo.crc32 ?? crc32Bytes(rightBytes);
    const eq = leftInfo.size === rightInfo.size && leftCrc32 === rightCrc32;
    return {
      result: eq ? "equal" : "different",
      method: "crc32",
      leftCrc32,
      rightCrc32,
      ...(eq ? {} : { reason: leftInfo.size !== rightInfo.size ? "file sizes differ" : "CRC-32 checksums differ" }),
    };
  }

  if (method === "version") {
    const makeStat = (p: string, info: EntrySideInfo): FsStat => ({
      path: p,
      name: p.split("/").pop() ?? p,
      kind: "file",
      size: info.size,
      mtimeMs: info.mtimeMs,
      readable: true,
      writable: false,
    });
    const makeRead = (buf: Uint8Array) => async (offset: number, length: number) =>
      buf.subarray(Math.max(0, offset), Math.min(buf.byteLength, Math.max(0, offset) + Math.max(0, length)));

    const [leftVersion, rightVersion] = await Promise.all([
      leftInfo.version !== undefined
        ? Promise.resolve(leftInfo.version)
        : extractVersionInfo(makeStat(leftPath, leftInfo), makeRead(leftBytes)),
      rightInfo.version !== undefined
        ? Promise.resolve(rightInfo.version)
        : extractVersionInfo(makeStat(rightPath, rightInfo), makeRead(rightBytes)),
    ]);
    const cmp = compareVersionInfo(leftVersion, rightVersion, criteria.versionFields ?? DEFAULT_VERSION_FIELDS);
    return {
      result: cmp.result,
      method: "version",
      leftVersion,
      rightVersion,
      ...(cmp.reason ? { reason: cmp.reason } : {}),
    };
  }

  // method === "structure": JSON/YAML pairs compare by parsed data; others use rules.
  let structureNote: string | undefined;
  if (method === "structure") {
    const structural = compareStructureBytes(leftPath, rightPath, leftBytes, rightBytes);
    if (structural.applies) {
      if (structural.result) return structural.result;
      structureNote = structural.note;
    }
  }
  const rulesMethod = method === "structure" ? "structure" : "rules";
  const withNote = (outcome: ContentTestOutcome): ContentTestOutcome =>
    structureNote
      ? { ...outcome, reason: outcome.reason ? `${structureNote} ${outcome.reason}` : structureNote }
      : outcome;

  // method === "rules" (symmetric format resolution + extraction fallback)
  const leftSample = leftBytes.subarray(0, FORMAT_SAMPLE_BYTES);
  const rightSample = rightBytes.subarray(0, FORMAT_SAMPLE_BYTES);
  const leftFormat = resolveFormat({ path: leftPath, sample: leftSample });
  const rightFormat = resolveFormat({ path: rightPath, sample: rightSample });

  if (leftFormat.id !== rightFormat.id) {
    const binEq = leftInfo.size === rightInfo.size && bytesEqualLocal(leftBytes, rightBytes);
    return withNote({
      result: binEq ? "equal" : "different",
      method: rulesMethod,
      reason: `Format mismatch (${leftFormat.id} vs ${rightFormat.id}); fell back to binary comparison.`,
    });
  }

  const format = leftFormat;
  if (format.view === "hex" || format.view === "picture") {
    const binEq = leftInfo.size === rightInfo.size && bytesEqualLocal(leftBytes, rightBytes);
    return withNote({
      result: binEq ? "equal" : "different",
      method: rulesMethod,
      ...(binEq ? {} : { reason: "binary format content differs" }),
    });
  }

  const effectiveRules = rulesFor(format, rulesOverride ? { rules: rulesOverride } : undefined);
  const grammar = format.grammarId ? getGrammar(format.grammarId) : undefined;

  if (format.conversion?.kind === "builtin" && format.conversion.id) {
    try {
      const [leftEx, rightEx] = await Promise.all([
        extractDocumentBytes(leftBytes, leftPath, {
          extractorId: format.conversion.id,
          size: leftInfo.size,
          mtimeMs: leftInfo.mtimeMs,
          signal,
        }),
        extractDocumentBytes(rightBytes, rightPath, {
          extractorId: format.conversion.id,
          size: rightInfo.size,
          mtimeMs: rightInfo.mtimeMs,
          signal,
        }),
      ]);
      const eq = contentEqual(
        { bytes: leftBytes, text: leftEx.text },
        { bytes: rightBytes, text: rightEx.text },
        effectiveRules,
        grammar
      );
      return withNote({
        result: eq ? "equal" : "different",
        method: rulesMethod,
        ...(eq ? {} : { reason: "extracted text differs under rules" }),
      });
    } catch (err) {
      if (signal?.aborted || (isFsError(err) && err.code === "ECANCELED")) {
        throw err;
      }
      const errReason = err instanceof Error ? err.message : String(err);
      const binEq = leftInfo.size === rightInfo.size && bytesEqualLocal(leftBytes, rightBytes);
      const fallback = `Text extraction failed (${errReason}); fell back to binary comparison.`;
      return withNote({
        result: binEq ? "equal" : "different",
        method: rulesMethod,
        reason: fallback,
        conversionFallback: fallback,
      });
    }
  }

  const eq = contentEqual({ bytes: leftBytes }, { bytes: rightBytes }, effectiveRules, grammar);
  return withNote({
    result: eq ? "equal" : "different",
    method: rulesMethod,
    ...(eq ? {} : { reason: "text content differs under rules" }),
  });
}

/**
 * Provider-backed streaming content comparison.
 * Streams large files with bounded memory, early exit (binary), CRC-32 cache,
 * range reads (version), symmetric format check (rules), and `AbortSignal` cancellation.
 */
export async function compareContentFromProviders(args: {
  leftProvider: FileSystemProvider;
  rightProvider: FileSystemProvider;
  leftFsPath: FsPath;
  rightFsPath: FsPath;
  leftRelPath: string;
  rightRelPath: string;
  leftInfo: EntrySideInfo;
  rightInfo: EntrySideInfo;
  criteria: FolderCriteria;
  rulesOverride?: Partial<ComparisonRules>;
  cache?: FolderCriteriaCache;
  bypassCache?: boolean;
  signal?: AbortSignal;
  onBytesRead?: (bytes: number) => void;
}): Promise<ContentTestOutcome> {
  const {
    leftProvider,
    rightProvider,
    leftFsPath,
    rightFsPath,
    leftRelPath,
    rightRelPath,
    leftInfo,
    rightInfo,
    criteria,
    rulesOverride,
    cache,
    bypassCache,
    signal,
    onBytesRead,
  } = args;

  checkAborted(signal);
  const method = resolveEffectiveContentMethod(criteria, leftInfo.size, rightInfo.size);

  if (
    criteria.maxContentBytes !== undefined &&
    Math.max(leftInfo.size, rightInfo.size) > criteria.maxContentBytes
  ) {
    return {
      result: "error",
      method,
      reason: `File size exceeds per-file content budget (${criteria.maxContentBytes} bytes).`,
      error: {
        code: "EPERM",
        message: `File size exceeds per-file content budget (${criteria.maxContentBytes} bytes).`,
      },
    };
  }

  try {
    if (method === "binary") {
      if (leftInfo.size !== rightInfo.size) {
        return { result: "different", method: "binary", reason: "file sizes differ" };
      }
      const [ls, rs] = await Promise.all([
        leftProvider.read(leftFsPath, { signal }),
        rightProvider.read(rightFsPath, { signal }),
      ]);
      const eq = await streamsEqual(ls, rs, { chunkSize: DEFAULT_CHUNK_BYTES, signal });
      onBytesRead?.(leftInfo.size + rightInfo.size);
      return {
        result: eq ? "equal" : "different",
        method: "binary",
        ...(eq ? {} : { reason: "binary content differs" }),
      };
    }

    if (method === "crc32") {
      const computeSideCrc = async (
        provider: FileSystemProvider,
        fsPath: FsPath,
        info: EntrySideInfo
      ): Promise<number | undefined> => {
        if (info.crc32 !== undefined) return info.crc32;
        if (!provider.capabilities.has("read")) return undefined;
        if (!bypassCache && cache) {
          const cached = cache.getCrc(provider.id, fsPath, info.size, info.mtimeMs);
          if (cached !== undefined) return cached;
        }
        const stream = await provider.read(fsPath, { signal });
        const crc = await crc32Stream(stream, signal, { onBytes: onBytesRead });
        cache?.setCrc(provider.id, fsPath, info.size, info.mtimeMs, crc);
        return crc;
      };

      const [leftCrc32, rightCrc32] = await Promise.all([
        computeSideCrc(leftProvider, leftFsPath, leftInfo),
        computeSideCrc(rightProvider, rightFsPath, rightInfo),
      ]);
      if (leftCrc32 === undefined || rightCrc32 === undefined) {
        return {
          result: "unknown",
          method: "crc32",
          leftCrc32,
          rightCrc32,
          reason: "Content not stored in snapshot (no CRC-32 recorded).",
        };
      }
      const eq = leftInfo.size === rightInfo.size && leftCrc32 === rightCrc32;
      return {
        result: eq ? "equal" : "different",
        method: "crc32",
        leftCrc32,
        rightCrc32,
        ...(eq ? {} : { reason: leftInfo.size !== rightInfo.size ? "file sizes differ" : "CRC-32 checksums differ" }),
      };
    }

    if (method === "version") {
      const readRange =
        (provider: FileSystemProvider, fsPath: FsPath) =>
        async (offset: number, length: number): Promise<Uint8Array> => {
          const stream = await provider.read(fsPath, { offset, length, signal });
          const bytes = await readStreamBytes(stream, { maxBytes: length, signal });
          onBytesRead?.(bytes.byteLength);
          return bytes;
        };
      const makeStat = (fsPath: FsPath, relPath: string, info: EntrySideInfo): FsStat => ({
        path: fsPath,
        name: relPath.split("/").pop() ?? relPath,
        kind: "file",
        size: info.size,
        mtimeMs: info.mtimeMs,
        readable: true,
        writable: false,
      });

      const [leftVersion, rightVersion] = await Promise.all([
        extractVersionInfo(
          makeStat(leftFsPath, leftRelPath, leftInfo),
          readRange(leftProvider, leftFsPath)
        ),
        extractVersionInfo(
          makeStat(rightFsPath, rightRelPath, rightInfo),
          readRange(rightProvider, rightFsPath)
        ),
      ]);
      const cmp = compareVersionInfo(
        leftVersion,
        rightVersion,
        criteria.versionFields ?? DEFAULT_VERSION_FIELDS
      );
      return {
        result: cmp.result,
        method: "version",
        leftVersion,
        rightVersion,
        ...(cmp.reason ? { reason: cmp.reason } : {}),
      };
    }

    // method === "structure": JSON/YAML pairs are parsed whole (a JSON file may
    // be checked against its YAML twin, so skip the format-mismatch shortcut).
    if (
      method === "structure" &&
      structureLanguageFor(leftRelPath) !== null &&
      structureLanguageFor(rightRelPath) !== null
    ) {
      const [la, ra] = await Promise.all([
        leftProvider.read(leftFsPath, { signal }).then((s) => readStreamBytes(s, { signal })),
        rightProvider.read(rightFsPath, { signal }).then((s) => readStreamBytes(s, { signal })),
      ]);
      onBytesRead?.(la.byteLength + ra.byteLength);
      return compareContentFromBuffers({
        leftPath: leftRelPath,
        rightPath: rightRelPath,
        leftInfo,
        rightInfo,
        leftBytes: la,
        rightBytes: ra,
        criteria,
        rulesOverride,
        signal,
      });
    }
    const rulesMethod = method === "structure" ? "structure" : "rules";

    // method === "rules"
    const [leftSample, rightSample] = await Promise.all([
      leftProvider
        .read(leftFsPath, { offset: 0, length: FORMAT_SAMPLE_BYTES, signal })
        .then((s) => readStreamBytes(s, { maxBytes: FORMAT_SAMPLE_BYTES, signal })),
      rightProvider
        .read(rightFsPath, { offset: 0, length: FORMAT_SAMPLE_BYTES, signal })
        .then((s) => readStreamBytes(s, { maxBytes: FORMAT_SAMPLE_BYTES, signal })),
    ]);

    const leftFormat = resolveFormat({ path: leftRelPath, sample: leftSample });
    const rightFormat = resolveFormat({ path: rightRelPath, sample: rightSample });

    if (leftFormat.id !== rightFormat.id) {
      if (leftInfo.size !== rightInfo.size) {
        return {
          result: "different",
          method: rulesMethod,
          reason: `Format mismatch (${leftFormat.id} vs ${rightFormat.id}); fell back to binary comparison.`,
        };
      }
      const [ls, rs] = await Promise.all([
        leftProvider.read(leftFsPath, { signal }),
        rightProvider.read(rightFsPath, { signal }),
      ]);
      const binEq = await streamsEqual(ls, rs, { chunkSize: DEFAULT_CHUNK_BYTES, signal });
      onBytesRead?.(leftInfo.size + rightInfo.size);
      return {
        result: binEq ? "equal" : "different",
        method: rulesMethod,
        reason: `Format mismatch (${leftFormat.id} vs ${rightFormat.id}); fell back to binary comparison.`,
      };
    }

    const format = leftFormat;
    if (format.view === "hex" || format.view === "picture") {
      if (leftInfo.size !== rightInfo.size) {
        return { result: "different", method: rulesMethod, reason: "binary format sizes differ" };
      }
      const [ls, rs] = await Promise.all([
        leftProvider.read(leftFsPath, { signal }),
        rightProvider.read(rightFsPath, { signal }),
      ]);
      const binEq = await streamsEqual(ls, rs, { chunkSize: DEFAULT_CHUNK_BYTES, signal });
      onBytesRead?.(leftInfo.size + rightInfo.size);
      return {
        result: binEq ? "equal" : "different",
        method: rulesMethod,
        ...(binEq ? {} : { reason: "binary format content differs" }),
      };
    }

    const [la, ra] = await Promise.all([
      leftProvider.read(leftFsPath, { signal }).then((s) => readStreamBytes(s, { signal })),
      rightProvider.read(rightFsPath, { signal }).then((s) => readStreamBytes(s, { signal })),
    ]);
    onBytesRead?.(la.byteLength + ra.byteLength);

    return compareContentFromBuffers({
      leftPath: leftRelPath,
      rightPath: rightRelPath,
      leftInfo,
      rightInfo,
      leftBytes: la,
      rightBytes: ra,
      criteria,
      rulesOverride,
      signal,
    });
  } catch (err) {
    if (signal?.aborted || (err instanceof FsError && err.code === "ECANCELED") || (isFsError(err) && err.code === "ECANCELED")) {
      throw err;
    }
    const code = isFsError(err) ? err.code : "EIO";
    const message = err instanceof Error ? err.message : String(err);
    return {
      result: "error",
      method,
      reason: message,
      error: { code, message },
    };
  }
}

export interface FolderAggregation {
  hasLeft: boolean;
  hasRight: boolean;
  allEqual: boolean;
  hasError: boolean;
  hasLinks: boolean;
  hasUnknown: boolean;
  rollup: FolderRollupCounts;
}

/** Aggregate child statuses for folder status rollup (accounting for errors, links, and unknowns). */
export function aggregateFolderChildren(children: FolderEntry[]): FolderAggregation {
  let hasLeft = false;
  let hasRight = false;
  let allEqual = true;
  let hasError = false;
  let hasLinks = false;
  let hasUnknown = false;
  const rollup: FolderRollupCounts = {
    totalFiles: 0,
    equal: 0,
    different: 0,
    leftOnly: 0,
    rightOnly: 0,
    errors: 0,
    unknown: 0,
    links: 0,
  };

  for (const c of children) {
    if (c.status !== "right_only" && c.status !== "folder_right_only") hasLeft = true;
    if (c.status !== "left_only" && c.status !== "folder_left_only") hasRight = true;

    if (c.is_directory) {
      if (c.rollup) {
        rollup.totalFiles += c.rollup.totalFiles;
        rollup.equal += c.rollup.equal;
        rollup.different += c.rollup.different;
        rollup.leftOnly += c.rollup.leftOnly;
        rollup.rightOnly += c.rollup.rightOnly;
        rollup.errors += c.rollup.errors;
        rollup.unknown += c.rollup.unknown;
        rollup.links += c.rollup.links;
      }
      if (c.status === "folder_error") {
        hasError = true;
        allEqual = false;
      } else if (c.status === "folder_link") {
        hasLinks = true;
        if (c.detail?.quick.result === "different") {
          allEqual = false;
        }
      } else if (c.status !== "folder_equal") {
        allEqual = false;
        if (c.rollup && c.rollup.unknown > 0) hasUnknown = true;
      }
      continue;
    }

    rollup.totalFiles++;
    if (c.status === "error") {
      hasError = true;
      allEqual = false;
      rollup.errors++;
    } else if (c.status === "unknown") {
      hasUnknown = true;
      allEqual = false;
      rollup.unknown++;
    } else if (c.status === "link") {
      hasLinks = true;
      rollup.links++;
      if (c.detail?.quick.result === "different") {
        allEqual = false;
      }
    } else if (c.status === "equal") {
      rollup.equal++;
    } else if (c.status === "left_only") {
      allEqual = false;
      rollup.leftOnly++;
    } else if (c.status === "right_only") {
      allEqual = false;
      rollup.rightOnly++;
    } else {
      allEqual = false;
      rollup.different++;
    }
  }

  return { hasLeft, hasRight, allEqual, hasError, hasLinks, hasUnknown, rollup };
}

/** Derive folder status from aggregated child state. A folder containing an error is never equal. */
export function folderStatusFrom(
  agg: FolderAggregation,
  onLeft: boolean,
  onRight: boolean,
  hasChildren: boolean,
  isLink = false
): EntryStatus {
  if (agg.hasError) return "folder_error";
  if (isLink) return "folder_link";
  if (!hasChildren) {
    if (onLeft && onRight) return "folder_equal";
    if (onLeft) return "folder_left_only";
    if (onRight) return "folder_right_only";
    return "folder_equal";
  }
  if (agg.allEqual && onLeft === onRight) return "folder_equal";
  if (!agg.hasLeft && !onLeft) return "folder_right_only";
  if (!agg.hasRight && !onRight) return "folder_left_only";
  if (agg.allEqual) return "folder_equal";
  return "folder_different";
}

/** Update `FolderStats` counters for a single leaf entry status. */
export function recordLeafStat(stats: FolderStats, status: EntryStatus): void {
  switch (status) {
    case "equal":
      stats.equal++;
      break;
    case "different":
    case "left_newer":
    case "right_newer":
      stats.different++;
      break;
    case "left_only":
      stats.left_only++;
      break;
    case "right_only":
      stats.right_only++;
      break;
    case "error":
      stats.errors = (stats.errors ?? 0) + 1;
      break;
    case "unknown":
      stats.unknown = (stats.unknown ?? 0) + 1;
      break;
    case "link":
      stats.links = (stats.links ?? 0) + 1;
      break;
  }
}

export interface WalkedEntry {
  relPath: string;
  path: FsPath;
  size: number;
  mtimeMs: number;
  kind: EntrySideInfo["kind"];
  mode?: number;
  uid?: number;
  gid?: number;
  attrs?: number;
  linkTarget?: string;
  crc32?: number;
  error?: { code: string; message: string };
}

export interface WalkedProviderTree {
  provider: FileSystemProvider;
  rootPath: FsPath;
  files: WalkedEntry[];
  dirs: string[];
  gitIgnores: Array<{ baseDir: string; path: FsPath }>;
}

/**
 * Walk a provider directory with symlink handling (`never` | `within-root` | `always`),
 * cycle detection (visited set + depth 40), OS-protected file filtering, and per-entry
 * error isolation so a single unreadable file or broken symlink never aborts the scan.
 */
export async function walkProviderSide(args: {
  provider: FileSystemProvider;
  rootPath: FsPath;
  options: FolderCompareOptions;
  criteria: FolderCriteria;
  passesFilter: (relPath: string, opts: FolderCompareOptions) => boolean;
  signal?: AbortSignal;
  checkCancelled?: () => void;
  onEntryDiscovered?: (relPath: string, count: number) => void;
}): Promise<WalkedProviderTree> {
  const { provider, rootPath, options, criteria, passesFilter, signal, checkCancelled, onEntryDiscovered } =
    args;

  checkCancelled?.();
  const rootStat = await provider.stat(rootPath, { followSymlinks: true, signal });
  if (rootStat.kind !== "dir") {
    throw new Error(`"${rootStat.name}" is a file, not a folder`);
  }

  const files: WalkedEntry[] = [];
  const dirs: string[] = [];
  const gitIgnores: Array<{ baseDir: string; path: FsPath }> = [];
  const respectGitIgnore = options.respect_gitignore !== false;
  const includeSubfolders = options.include_subfolders !== false;
  const ignoreProtected = criteria.ignoreProtectedOsFiles && provider.id === "desktop";
  const needsStatForMetadata =
    criteria.quick.attributes.enabled && provider.capabilities.has("chmod");

  const enrichEntryMeta = async (entry: FsDirEntry): Promise<WalkedEntry> => {
    let size = entry.size;
    let mtimeMs = entry.mtimeMs;
    let mode = entry.mode;
    let uid = entry.uid;
    let gid = entry.gid;
    let attrs = entry.attrs;
    let linkTarget = entry.linkTarget;
    let crc32 = entry.crc32;

    const missingBasic = size === undefined || mtimeMs === undefined;
    const missingMeta =
      needsStatForMetadata &&
      ((criteria.quick.attributes.unixMode && mode === undefined) ||
        (criteria.quick.attributes.uid && uid === undefined) ||
        (criteria.quick.attributes.gid && gid === undefined));

    if (missingBasic || missingMeta) {
      try {
        const st = await provider.stat(entry.path, { followSymlinks: false, signal });
        size = st.size;
        mtimeMs = st.mtimeMs;
        mode = st.mode ?? mode;
        uid = st.uid ?? uid;
        gid = st.gid ?? gid;
        attrs = st.attrs ?? attrs;
        linkTarget = st.linkTarget ?? linkTarget;
        crc32 = st.crc32 ?? crc32;
      } catch (err) {
        if (signal?.aborted || (isFsError(err) && err.code === "ECANCELED")) throw err;
        return {
          relPath: "",
          path: entry.path,
          size: size ?? 0,
          mtimeMs: mtimeMs ?? 0,
          kind: entry.kind,
          error: {
            code: isFsError(err) ? err.code : "EIO",
            message: err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    return {
      relPath: "",
      path: entry.path,
      size: size ?? 0,
      mtimeMs: mtimeMs ?? 0,
      kind: entry.kind,
      ...(mode !== undefined ? { mode } : {}),
      ...(uid !== undefined ? { uid } : {}),
      ...(gid !== undefined ? { gid } : {}),
      ...(attrs !== undefined ? { attrs } : {}),
      ...(linkTarget !== undefined ? { linkTarget } : {}),
      ...(crc32 !== undefined ? { crc32 } : {}),
    };
  };

  const visit = async (
    dirPath: FsPath,
    relPrefix: string,
    hiddenBranch: boolean,
    visitedDirs: Set<string>,
    symlinkDepth: number
  ): Promise<void> => {
    checkCancelled?.();
    checkAborted(signal, dirPath);

    let entries: FsDirEntry[];
    try {
      entries = await provider.list(dirPath, { signal });
    } catch (err) {
      if (signal?.aborted || (isFsError(err) && err.code === "ECANCELED")) throw err;
      // If the root directory itself cannot be listed, propagate; for subdirectories record an error entry.
      if (!relPrefix) throw err;
      files.push({
        relPath: relPrefix,
        path: dirPath,
        size: 0,
        mtimeMs: 0,
        kind: "dir",
        error: {
          code: isFsError(err) ? err.code : "EIO",
          message: err instanceof Error ? err.message : String(err),
        },
      });
      return;
    }

    for (const entry of entries) {
      checkCancelled?.();
      checkAborted(signal, entry.path);
      if (
        entry.name === ".twincraft-trash" ||
        entry.name.startsWith(".twincraft-tmp-") ||
        entry.name.startsWith(".twincraft-merge-")
      )
        continue;
      if (ignoreProtected && isProtectedOsFile(entry.name)) continue;

      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const entryHidden = hiddenBranch || entry.name.startsWith(".");

      if (entry.kind === "symlink") {
        if (!passesFilter(rel, options)) continue;
        const resolution = await resolveSymlinkForWalk(
          provider,
          rootPath,
          entry.path,
          entry.linkTarget,
          criteria.followSymlinks,
          visitedDirs,
          symlinkDepth,
          signal
        );

        if (resolution.action === "keep-link") {
          files.push({
            relPath: rel,
            path: entry.path,
            size: entry.size ?? 0,
            mtimeMs: entry.mtimeMs ?? 0,
            kind: "symlink",
            ...(entry.mode !== undefined ? { mode: entry.mode } : {}),
            ...(entry.uid !== undefined ? { uid: entry.uid } : {}),
            ...(entry.gid !== undefined ? { gid: entry.gid } : {}),
            ...(entry.attrs !== undefined ? { attrs: entry.attrs } : {}),
            ...(resolution.linkTarget !== undefined ? { linkTarget: resolution.linkTarget } : {}),
          });
          onEntryDiscovered?.(rel, files.length);
          continue;
        }

        if (resolution.action === "error") {
          files.push({
            relPath: rel,
            path: entry.path,
            size: 0,
            mtimeMs: entry.mtimeMs ?? 0,
            kind: "symlink",
            ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}),
            error: { code: resolution.code, message: resolution.message },
          });
          onEntryDiscovered?.(rel, files.length);
          continue;
        }

        // resolution.action === "follow"
        const targetStat = resolution.targetStat;
        if (targetStat.kind === "dir") {
          if (includeSubfolders && (!entryHidden || options.include_hidden)) {
            if (!options.exclude_filter || passesFilter(rel, { ...options, file_filter: "" })) {
              dirs.push(rel);
            }
            const nextVisited = new Set(visitedDirs);
            const targetKey = resolution.resolvedTargetPath ?? targetStat.path;
            nextVisited.add(targetKey);
            if (symlinkDepth + 1 >= MAX_SYMLINK_DEPTH) {
              files.push({
                relPath: rel,
                path: entry.path,
                size: 0,
                mtimeMs: targetStat.mtimeMs,
                kind: "symlink",
                ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}),
                error: {
                  code: "ELOOP",
                  message: `Symbolic link depth limit (${MAX_SYMLINK_DEPTH}) exceeded.`,
                },
              });
            } else {
              await visit(entry.path, rel, entryHidden, nextVisited, symlinkDepth + 1);
            }
          }
          continue;
        }

        files.push({
          relPath: rel,
          path: entry.path,
          size: targetStat.size,
          mtimeMs: targetStat.mtimeMs,
          kind: targetStat.kind,
          ...(targetStat.mode !== undefined ? { mode: targetStat.mode } : {}),
          ...(targetStat.uid !== undefined ? { uid: targetStat.uid } : {}),
          ...(targetStat.gid !== undefined ? { gid: targetStat.gid } : {}),
          ...(targetStat.attrs !== undefined ? { attrs: targetStat.attrs } : {}),
          ...(entry.linkTarget !== undefined ? { linkTarget: entry.linkTarget } : {}),
        });
        onEntryDiscovered?.(rel, files.length);
        continue;
      }

      if (entry.kind === "dir") {
        if (includeSubfolders && (!entryHidden || options.include_hidden)) {
          if (!options.exclude_filter || passesFilter(rel, { ...options, file_filter: "" })) {
            dirs.push(rel);
          }
          const nextVisited = new Set(visitedDirs);
          nextVisited.add(entry.path);
          await visit(entry.path, rel, entryHidden, nextVisited, symlinkDepth);
        }
        continue;
      }

      if (entry.kind === "file") {
        if (respectGitIgnore && entry.name === ".gitignore") {
          gitIgnores.push({ baseDir: relPrefix, path: entry.path });
        }
        if (!passesFilter(rel, options)) continue;
        const enriched = await enrichEntryMeta(entry);
        enriched.relPath = rel;
        files.push(enriched);
        onEntryDiscovered?.(rel, files.length);
      }
    }
  };

  const initialVisited = new Set<string>([rootPath]);
  await visit(rootPath, "", false, initialVisited, 0);
  return { provider, rootPath, files, dirs, gitIgnores };
}
