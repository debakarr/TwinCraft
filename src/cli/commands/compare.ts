import {
  DEFAULT_RULES,
  mergeRules,
  type ComparisonRules,
} from "@/lib/compare/rules";
import {
  DEFAULT_FOLDER_CRITERIA,
  mergeFolderCriteria,
  type ContentTest,
  type FolderCriteria,
} from "@/lib/folder/criteria";
import { compareFolders } from "@/lib/folderOps";
import { resolveFormat, type ViewKind } from "@/lib/formats";
import { joinFsPath, readPathBytes, readPathSample } from "@/lib/fs";
import {
  collectDuplicateCandidates,
  findDuplicates,
  type DuplicateGroup,
} from "@/lib/folder/duplicates";
import { NodeHexSource } from "@/lib/fs/nodeProvider";
import { diffHexSources } from "@/lib/hex/diff";
import {
  startFolderScanJob,
  startTableDiffJob,
  startTextCompareJob,
} from "@/lib/jobs/compareJobs";
import { computePictureDiffAsync } from "@/lib/picture/diff";
import { diffImageMetadata } from "@/lib/picture/metadata";
import type { PictureDiffResult } from "@/lib/picture/types";
import type {
  CompareResult,
  FolderCompareOptions,
  FolderCompareResult,
  FolderEntry,
} from "@/types";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, resolveFailOnExitCode, type ExitCodeValue } from "../exit";
import { boundArray } from "../output";
import { decodePictureInNode } from "../pictureNode";
import { readAndValidateRulesFile } from "../rulesConfig";
import {
  compareStructuredText,
  formatStructureReport,
  structureLanguageFor,
  structureLanguageLabel,
  type ArrayMatchMode,
  type StructureChange,
  type StructureLanguage,
  type StructureSummary,
} from "@/lib/structure";

export type CompareViewOption =
  | "auto"
  | "text"
  | "hex"
  | "table"
  | "picture"
  | "folder"
  | "merge"
  | "patch"
  | "structure";

export type QuickOption = "size" | "crc32" | "binary" | "rules" | "structure" | "auto";
export type ContentOption = "always" | "if-quick-same" | "never";

export interface CompareCommandOptions {
  left: string;
  right: string;
  view?: CompareViewOption;
  formatId?: string;
  rulesFile?: string;
  baseRules?: ComparisonRules;
  ignore?: string[];
  exclude?: string[];
  quick?: QuickOption;
  content?: ContentOption;
  ignoreWhitespace?: boolean;
  ignoreCase?: boolean;
  ignoreBlankLines?: boolean;
  ignoreComments?: boolean;
  recursive?: boolean;
  /** Structure view: how arrays are matched (default index). */
  arrayMatch?: ArrayMatchMode;
  /** Structure view: item property used when arrayMatch is "key" (default id). */
  arrayKey?: string;
  /** Structure view: property names skipped wherever they appear. */
  ignoreKeys?: string[];
  /** Structure view: absolute numeric tolerance. */
  tolerance?: number;
  /** Folder compare: also find files with identical content at different paths. */
  duplicates?: boolean;
}

export interface FlattenedFolderRecord {
  relativePath: string;
  isDirectory: boolean;
  status: string;
  leftSize: number | null;
  rightSize: number | null;
  leftModified: number | null;
  rightModified: number | null;
  method?: string;
  error?: string;
}

export interface CompareExecutionData {
  mode: "folder" | "text" | "hex" | "table" | "picture" | "structure";
  view: ViewKind | "structure";
  formatId?: string;
  summary: {
    equal: number;
    different: number;
    added: number;
    removed: number;
    errors: number;
  };
  warnings: string[];
  truncated: boolean;
  totalEntries: number;
  folderResult?: FolderCompareResult;
  folderRecords?: FlattenedFolderRecord[];
  duplicates?: { groups: DuplicateGroup[]; errors: number };
  textResult?: CompareResult;
  structureResult?: {
    leftLanguage: StructureLanguage;
    rightLanguage: StructureLanguage;
    equal: boolean;
    summary: StructureSummary;
    changes: StructureChange[];
    truncated: boolean;
    duplicateKeys: { left: string[]; right: string[] };
  };
  hexResult?: {
    leftSize: number;
    rightSize: number;
    identicalBytes: number;
    differentBytes: number;
    differences: Array<{ offset: number; length: number }>;
    degraded: boolean;
    degradedReason?: string;
  };
  tableResult?: Awaited<ReturnType<typeof startTableDiffJob>["promise"]>;
  pictureResult?: {
    pixelCompared: boolean;
    leftFormat: string;
    rightFormat: string;
    leftDimensions: string;
    rightDimensions: string;
    differentPixels: number;
    totalPixels: number;
    sizeMismatch: boolean;
    ssim: number | null;
    maxChannelDelta: number | null;
    metadataDiffs: ReturnType<typeof diffImageMetadata>;
    pixelDiff?: Omit<PictureDiffResult, "mask" | "heatmap">;
  };
}

export async function resolveComparisonRules(
  opts: {
    rulesFile?: string;
    baseRules?: ComparisonRules;
    ignoreWhitespace?: boolean;
    ignoreCase?: boolean;
    ignoreBlankLines?: boolean;
    ignoreComments?: boolean;
  }
): Promise<ComparisonRules> {
  let rules = opts.baseRules ?? DEFAULT_RULES;
  if (opts.rulesFile) {
    const validated = await readAndValidateRulesFile(opts.rulesFile);
    if (!validated.valid) {
      throw new CliError(
        ExitCode.PARSE_ERROR,
        "ERR_INVALID_RULE",
        `Invalid rules file "${opts.rulesFile}": ${validated.errors.join("; ")}`,
        { path: opts.rulesFile }
      );
    }
    rules = validated.rules;
  }
  return mergeRules(rules, {
    ...(opts.ignoreWhitespace ? { whitespace: "ignore-all" } : {}),
    ...(opts.ignoreCase ? { case: "insensitive" } : {}),
    ...(opts.ignoreBlankLines ? { blankLines: "ignore" } : {}),
    ...(opts.ignoreComments ? { comments: "ignore" } : {}),
  });
}

export function buildFolderOptions(opts: {
  rules: ComparisonRules;
  ignore?: string[];
  exclude?: string[];
  quick?: QuickOption;
  content?: ContentOption;
  ignoreCase?: boolean;
  recursive?: boolean;
}): FolderCompareOptions {
  const excludes = [...(opts.ignore ?? []), ...(opts.exclude ?? [])].filter(Boolean);
  let criteria: FolderCriteria = DEFAULT_FOLDER_CRITERIA;
  let contentTest: ContentTest = "binary";
  let compareContents = true;

  const quick = opts.quick ?? "auto";
  const requestedContent = opts.content ?? "always";
  const contentWhen = requestedContent === "never" ? "always" : requestedContent;

  if (quick === "size") {
    contentTest = requestedContent === "never" ? "none" : "binary";
  } else if (quick === "crc32") {
    contentTest = "crc32";
  } else if (quick === "binary") {
    contentTest = "binary";
  } else if (quick === "rules") {
    contentTest = "rules";
  } else if (quick === "structure") {
    contentTest = "structure";
  } else {
    contentTest = requestedContent === "never" ? "none" : "auto";
  }

  if (requestedContent === "never") {
    compareContents = false;
    contentTest = "none";
  }

  criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
    quick: {
      size: true,
      mtime: { enabled: quick === "size" || requestedContent === "never" },
      caseSensitiveNames: opts.ignoreCase ? false : undefined,
    },
    content: contentTest,
    contentWhen,
    // Reformatted JSON/YAML differs in size; let an equal structure decide.
    ...(contentTest === "structure" ? { overrideQuick: true } : {}),
  });

  return {
    compare_contents: compareContents,
    content: contentTest,
    criteria,
    rules: opts.rules,
    include_hidden: false,
    include_subfolders: opts.recursive !== false,
    file_filter: "",
    exclude_filter: excludes.join(";"),
    respect_case: !opts.ignoreCase,
    respect_gitignore: true,
  };
}

function flattenFolderEntries(entries: FolderEntry[]): FlattenedFolderRecord[] {
  const out: FlattenedFolderRecord[] = [];
  const walk = (list: FolderEntry[]) => {
    for (const e of list) {
      out.push({
        relativePath: e.relative_path,
        isDirectory: e.is_directory,
        status: e.status,
        leftSize: e.left_size,
        rightSize: e.right_size,
        leftModified: e.left_modified,
        rightModified: e.right_modified,
        ...(e.detail?.method ? { method: e.detail.method } : {}),
        ...(e.detail?.error?.message ? { error: e.detail.error.message } : {}),
      });
      if (e.children.length > 0) walk(e.children);
    }
  };
  walk(entries);
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export async function runCompareEngine(
  opts: CompareCommandOptions,
  runtime: CliRuntime
): Promise<CompareExecutionData> {
  const rules = await resolveComparisonRules(opts);
  const leftReg = await runtime.nodeProvider.registerRoot(opts.left);
  const rightReg = await runtime.nodeProvider.registerRoot(opts.right);

  if (leftReg.kind !== rightReg.kind) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_KIND_MISMATCH",
      `Cannot compare a ${leftReg.kind === "dir" ? "folder" : "file"} ("${opts.left}") with a ${rightReg.kind === "dir" ? "folder" : "file"} ("${opts.right}").`
    );
  }

  const warnings: string[] = [];

  if (leftReg.kind === "dir") {
    if (opts.view && opts.view !== "auto" && opts.view !== "folder") {
      throw new CliError(
        ExitCode.USAGE,
        "ERR_VIEW_MISMATCH",
        `View "${opts.view}" cannot be used for folder inputs.`
      );
    }
    const folderOpts = buildFolderOptions({
      rules,
      ignore: opts.ignore,
      exclude: opts.exclude,
      quick: opts.quick,
      content: opts.content,
      ignoreCase: opts.ignoreCase,
      recursive: opts.recursive,
    });

    const handle = startFolderScanJob({
      leftKey: leftReg.fsPath,
      rightKey: rightReg.fsPath,
      options: folderOpts,
      manager: runtime.jobManager,
      registry: runtime.registry,
      bypassCache: true,
      inline: true,
    });
    const onAbort = () => handle.cancel();
    runtime.signal.addEventListener("abort", onAbort, { once: true });
    handle.onProgress((p) => {
      runtime.output.progress(`Comparing folders: ${p.phase} (${p.done}/${Math.max(1, p.total)})`);
    });

    let folderResult: FolderCompareResult;
    try {
      folderResult = await handle.promise;
    } finally {
      runtime.signal.removeEventListener("abort", onAbort);
    }

    const flat = flattenFolderEntries(folderResult.entries);
    const filesOnly = flat.filter((r) => !r.isDirectory);
    let equal = 0;
    let different = 0;
    let added = 0;
    let removed = 0;
    let errors = 0;
    for (const f of filesOnly) {
      if (f.status === "equal" || f.status === "link") equal++;
      else if (f.status === "right_only") added++;
      else if (f.status === "left_only") removed++;
      else if (f.status === "error") errors++;
      else different++;
    }

    const bounded = boundArray(flat, runtime.maxEntries);
    if (bounded.truncated) {
      warnings.push(
        `Output entries truncated from ${bounded.total} to --max-entries=${runtime.maxEntries}.`
      );
    }

    let duplicates: CompareExecutionData["duplicates"];
    if (opts.duplicates) {
      runtime.output.progress("Looking for duplicate files…");
      const found = await findDuplicates(
        collectDuplicateCandidates(folderResult.entries),
        (file) =>
          readPathBytes(
            joinFsPath(file.side === "left" ? leftReg.fsPath : rightReg.fsPath, file.path),
            { signal: runtime.signal },
            runtime.registry
          ),
        { scope: "cross", signal: runtime.signal }
      );
      duplicates = { groups: found.groups, errors: found.errors.length };
      if (found.errors.length > 0) {
        warnings.push(`Duplicate search skipped ${found.errors.length} unreadable file(s).`);
      }
    }

    return {
      mode: "folder",
      view: "folder",
      summary: { equal, different, added, removed, errors },
      warnings,
      truncated: bounded.truncated,
      totalEntries: bounded.total,
      folderResult,
      folderRecords: bounded.items,
      ...(duplicates ? { duplicates } : {}),
    };
  }

  // File comparison
  const [leftSample, rightSample] = await Promise.all([
    readPathSample(leftReg.fsPath, 8192, { signal: runtime.signal }, runtime.registry),
    readPathSample(rightReg.fsPath, 8192, { signal: runtime.signal }, runtime.registry),
  ]);

  const override = opts.formatId ? { formatId: opts.formatId } : undefined;
  const leftFmt = resolveFormat({ path: leftReg.name, sample: leftSample, override });
  const rightFmt = resolveFormat({ path: rightReg.name, sample: rightSample, override });

  if (opts.view === "structure") {
    return runStructureCompare(opts, runtime, {
      leftPath: leftReg.fsPath,
      rightPath: rightReg.fsPath,
      leftLanguage: structureLanguageFor(leftReg.name, leftFmt.grammarId) ?? "json",
      rightLanguage: structureLanguageFor(rightReg.name, rightFmt.grammarId) ?? "json",
      formatId: opts.formatId ?? leftFmt.id,
      warnings,
    });
  }

  let chosenView: ViewKind;
  if (opts.view && opts.view !== "auto") {
    if (opts.view === "folder") {
      throw new CliError(ExitCode.USAGE, "ERR_VIEW_MISMATCH", 'View "folder" requires folder inputs.');
    }
    chosenView = opts.view;
  } else if (opts.formatId) {
    chosenView = leftFmt.view;
  } else if (leftFmt.view === "hex" || rightFmt.view === "hex") {
    chosenView = "hex";
  } else if (leftFmt.view === "picture" || rightFmt.view === "picture") {
    chosenView = "picture";
  } else if (leftFmt.view === "table" || rightFmt.view === "table") {
    chosenView = "table";
  } else {
    chosenView = leftFmt.view === "patch" && rightFmt.view === "patch" ? "patch" : "text";
  }

  const formatId = opts.formatId ?? leftFmt.id;

  if (chosenView === "hex") {
    const [leftStat, rightStat] = await Promise.all([
      runtime.nodeProvider.stat(leftReg.fsPath, { followSymlinks: true, signal: runtime.signal }),
      runtime.nodeProvider.stat(rightReg.fsPath, { followSymlinks: true, signal: runtime.signal }),
    ]);
    const leftSrc = new NodeHexSource(leftReg.realPath, leftStat.size, { keepOpen: true });
    const rightSrc = new NodeHexSource(rightReg.realPath, rightStat.size, { keepOpen: true });
    try {
      const hexRes = await diffHexSources(
        leftSrc,
        rightSrc,
        {},
        {
          checkCancelled: () => {
            if (runtime.signal.aborted) {
              throw new CliError(ExitCode.CANCELLED, "ECANCELED", "Comparison cancelled.");
            }
          },
          onProgress: (done, total, phase) => {
            runtime.output.progress(`Hex compare (${phase}): ${done}/${Math.max(1, total)}`);
          },
          timeoutMs: runtime.timeoutMs,
        }
      );
      if (hexRes.degraded) {
        warnings.push("Hex comparison timed out and fell back to partial offset scan.");
      }
      const bounded = boundArray(hexRes.differences, runtime.maxEntries);
      if (bounded.truncated) {
        warnings.push(
          `Hex diff ranges truncated from ${bounded.total} to --max-entries=${runtime.maxEntries}.`
        );
      }
      return {
        mode: "hex",
        view: "hex",
        formatId,
        summary: {
          equal: hexRes.identicalBytes,
          different: hexRes.differentBytes,
          added: Math.max(0, rightStat.size - leftStat.size),
          removed: Math.max(0, leftStat.size - rightStat.size),
          errors: 0,
        },
        warnings,
        truncated: bounded.truncated,
        totalEntries: bounded.total,
        hexResult: {
          leftSize: hexRes.leftSize,
          rightSize: hexRes.rightSize,
          identicalBytes: hexRes.identicalBytes,
          differentBytes: hexRes.differentBytes,
          differences: bounded.items,
          degraded: hexRes.degraded,
        },
      };
    } finally {
      await Promise.all([leftSrc.close(), rightSrc.close()]);
    }
  }

  if (chosenView === "table") {
    const handle = startTableDiffJob({
      leftKey: leftReg.fsPath,
      rightKey: rightReg.fsPath,
      leftPath: leftReg.name,
      rightPath: rightReg.name,
      timeoutMs: runtime.timeoutMs,
      manager: runtime.jobManager,
      registry: runtime.registry,
      bypassCache: true,
      inline: true,
    });
    const onAbort = () => handle.cancel();
    runtime.signal.addEventListener("abort", onAbort, { once: true });
    let tableRes;
    try {
      tableRes = await handle.promise;
    } finally {
      runtime.signal.removeEventListener("abort", onAbort);
    }

    if (tableRes.degraded) {
      warnings.push("Table comparison timed out and fell back to coarse alignment.");
    }
    for (const w of tableRes.warnings) warnings.push(w);
    const boundedRows = boundArray(tableRes.rows, runtime.maxEntries);
    if (boundedRows.truncated) {
      warnings.push(
        `Table rows truncated from ${boundedRows.total} to --max-entries=${runtime.maxEntries}.`
      );
    }
    const trimmedTable = {
      ...tableRes,
      rows: boundedRows.items,
    };

    return {
      mode: "table",
      view: "table",
      formatId,
      summary: {
        equal: tableRes.stats.equal,
        different: tableRes.stats.modified,
        added: tableRes.stats.rightOnly,
        removed: tableRes.stats.leftOnly,
        errors: 0,
      },
      warnings,
      truncated: boundedRows.truncated,
      totalEntries: boundedRows.total,
      tableResult: trimmedTable,
    };
  }

  if (chosenView === "picture") {
    const [leftBytes, rightBytes] = await Promise.all([
      readPathBytes(leftReg.fsPath, { signal: runtime.signal }, runtime.registry),
      readPathBytes(rightReg.fsPath, { signal: runtime.signal }, runtime.registry),
    ]);
    const leftPic = decodePictureInNode(leftBytes, leftReg.name);
    const rightPic = decodePictureInNode(rightBytes, rightReg.name);
    const metadataDiffs = diffImageMetadata(leftPic.metadata, rightPic.metadata, {
      leftPath: opts.left,
      rightPath: opts.right,
    });

    if (leftPic.decoded && rightPic.decoded) {
      const picDiff = await computePictureDiffAsync(
        leftPic.decoded,
        rightPic.decoded,
        undefined,
        {
          checkCancelled: () => {
            if (runtime.signal.aborted) {
              throw new CliError(ExitCode.CANCELLED, "ECANCELED", "Picture comparison cancelled.");
            }
          },
          onProgress: (done, total, phase) => {
            runtime.output.progress(`Comparing images (${phase}): ${done}/${Math.max(1, total)}`);
          },
        }
      );
      if (picDiff.degraded && picDiff.degradedReason) warnings.push(picDiff.degradedReason);
      const boundedRegions = boundArray(picDiff.regions, runtime.maxEntries);
      if (boundedRegions.truncated) {
        warnings.push(
          `Diff regions truncated from ${boundedRegions.total} to --max-entries=${runtime.maxEntries}.`
        );
      }
      const { mask: _mask, heatmap: _heatmap, ...serializableDiff } = picDiff;
      serializableDiff.regions = boundedRegions.items;

      return {
        mode: "picture",
        view: "picture",
        formatId,
        summary: {
          equal: picDiff.totalPixels - picDiff.differentPixels,
          different: picDiff.differentPixels,
          added: 0,
          removed: 0,
          errors: 0,
        },
        warnings,
        truncated: boundedRegions.truncated,
        totalEntries: boundedRegions.total,
        pictureResult: {
          pixelCompared: true,
          leftFormat: leftPic.metadata.format,
          rightFormat: rightPic.metadata.format,
          leftDimensions: `${leftPic.metadata.width}x${leftPic.metadata.height}`,
          rightDimensions: `${rightPic.metadata.width}x${rightPic.metadata.height}`,
          differentPixels: picDiff.differentPixels,
          totalPixels: picDiff.totalPixels,
          sizeMismatch: picDiff.sizeMismatch,
          ssim: picDiff.ssim,
          maxChannelDelta: picDiff.maxChannelDelta,
          metadataDiffs,
          pixelDiff: serializableDiff,
        },
      };
    }

    // Fallback when format lacks pure-Node pixel decoding (e.g., JPEG/WebP/SVG)
    const rawEqual = bytesEqual(leftBytes, rightBytes);
    warnings.push(
      `Pixel decoding for ${leftPic.metadata.format.toUpperCase()}/${rightPic.metadata.format.toUpperCase()} is unavailable in headless Node; compared image metadata and raw bytes.`
    );
    return {
      mode: "picture",
      view: "picture",
      formatId,
      summary: {
        equal: rawEqual ? 1 : 0,
        different: rawEqual ? 0 : 1,
        added: 0,
        removed: 0,
        errors: 0,
      },
      warnings,
      truncated: false,
      totalEntries: metadataDiffs.length,
      pictureResult: {
        pixelCompared: false,
        leftFormat: leftPic.metadata.format,
        rightFormat: rightPic.metadata.format,
        leftDimensions: `${leftPic.metadata.width}x${leftPic.metadata.height}`,
        rightDimensions: `${rightPic.metadata.width}x${rightPic.metadata.height}`,
        differentPixels: rawEqual ? 0 : 1,
        totalPixels: 1,
        sizeMismatch:
          leftPic.metadata.width !== rightPic.metadata.width ||
          leftPic.metadata.height !== rightPic.metadata.height,
        ssim: null,
        maxChannelDelta: null,
        metadataDiffs,
      },
    };
  }

  // Default: text (or patch viewed as text diff)
  const handle = startTextCompareJob({
    leftKey: leftReg.fsPath,
    rightKey: rightReg.fsPath,
    rules,
    options: {
      formatId,
      grammarId: leftFmt.grammarId,
      timeoutMs: runtime.timeoutMs,
    },
    manager: runtime.jobManager,
    registry: runtime.registry,
    bypassCache: true,
    inline: true,
  });
  const onAbort = () => handle.cancel();
  runtime.signal.addEventListener("abort", onAbort, { once: true });
  let textOut;
  try {
    textOut = await handle.promise;
  } finally {
    runtime.signal.removeEventListener("abort", onAbort);
  }

  if (textOut.memoryWarning) warnings.push(textOut.memoryWarning);
  if (textOut.result.degraded) {
    warnings.push("Comparison timed out and fell back to coarse prefix/suffix diff.");
  }

  const boundedLines = boundArray(textOut.result.lines, runtime.maxEntries);
  if (boundedLines.truncated) {
    warnings.push(
      `Diff lines truncated from ${boundedLines.total} to --max-entries=${runtime.maxEntries}.`
    );
  }

  const stats = textOut.result.stats;
  return {
    mode: "text",
    view: chosenView,
    formatId,
    summary: {
      equal: stats.equal_lines,
      different: stats.modified_lines,
      added: stats.inserted_lines,
      removed: stats.deleted_lines,
      errors: 0,
    },
    warnings,
    truncated: boundedLines.truncated,
    totalEntries: boundedLines.total,
    textResult: {
      ...textOut.result,
      lines: boundedLines.items,
    },
  };
}

async function runStructureCompare(
  opts: CompareCommandOptions,
  runtime: CliRuntime,
  ctx: {
    leftPath: string;
    rightPath: string;
    leftLanguage: StructureLanguage;
    rightLanguage: StructureLanguage;
    formatId: string;
    warnings: string[];
  }
): Promise<CompareExecutionData> {
  const [leftBytes, rightBytes] = await Promise.all([
    readPathBytes(ctx.leftPath, { signal: runtime.signal }, runtime.registry),
    readPathBytes(ctx.rightPath, { signal: runtime.signal }, runtime.registry),
  ]);
  const decoder = new TextDecoder("utf-8");
  const outcome = compareStructuredText(decoder.decode(leftBytes), decoder.decode(rightBytes), {
    allowComments: true,
    leftLanguage: ctx.leftLanguage,
    rightLanguage: ctx.rightLanguage,
    arrayMatch: opts.arrayMatch,
    arrayKey: opts.arrayKey,
    ignoreKeys: opts.ignoreKeys,
    ignoreCase: opts.ignoreCase,
    numericTolerance: opts.tolerance,
    maxChanges: Math.max(1, runtime.maxEntries),
  });
  if (!outcome.ok) {
    const file = outcome.side === "left" ? opts.left : opts.right;
    throw new CliError(
      ExitCode.PARSE_ERROR,
      "ERR_PARSE",
      `"${file}" is not valid ${structureLanguageLabel(outcome.language)}: ${outcome.error.message} (line ${outcome.error.line}, column ${outcome.error.column}).`
    );
  }
  const { result } = outcome;
  if (result.truncated) {
    ctx.warnings.push(`Structural changes truncated at --max-entries=${runtime.maxEntries}.`);
  }
  for (const [side, keys] of Object.entries(outcome.duplicateKeys)) {
    if (keys.length > 0) {
      ctx.warnings.push(`Duplicate keys in the ${side} file (last value used): ${[...new Set(keys)].join(", ")}`);
    }
  }
  return {
    mode: "structure",
    view: "structure",
    formatId: ctx.formatId,
    summary: {
      equal: result.equal ? 1 : 0,
      different: result.summary.changed + result.summary.type,
      added: result.summary.added,
      removed: result.summary.removed,
      errors: 0,
    },
    warnings: ctx.warnings,
    truncated: result.truncated,
    totalEntries: result.changes.length,
    structureResult: {
      leftLanguage: ctx.leftLanguage,
      rightLanguage: ctx.rightLanguage,
      equal: result.equal,
      summary: result.summary,
      changes: result.changes,
      truncated: result.truncated,
      duplicateKeys: outcome.duplicateKeys,
    },
  };
}

export interface CompareCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
}

export async function runCompareCommand(
  opts: CompareCommandOptions & { baselineSnapshot?: string },
  runtime: CliRuntime
): Promise<CompareCommandResult> {
  // Optional `--baseline <snapshot>` compares a live folder against a snapshot (#24).
  if (opts.baselineSnapshot) {
    const { openSnapshotFromPath } = await import("@/lib/snapshot/reader");
    const { compareSnapshotWithLive } = await import("@/lib/snapshot/compare");
    const snapReg = await runtime.nodeProvider.registerRoot(opts.baselineSnapshot, "file");
    const liveReg = await runtime.nodeProvider.registerRoot(opts.left, "dir");
    const reader = await openSnapshotFromPath(snapReg.fsPath, {
      registry: runtime.registry,
      signal: runtime.signal,
    });
    const cmpRes = await compareSnapshotWithLive(reader, liveReg.fsPath, {
      verifyContent: Boolean(reader.header.options.includeCrc32),
      maxCollectedDiffs: runtime.maxEntries,
      registry: runtime.registry,
      signal: runtime.signal,
    });
    const hasDiff =
      cmpRes.summary.added +
        cmpRes.summary.deleted +
        cmpRes.summary.modified +
        cmpRes.summary.metadataChanged +
        cmpRes.summary.typeChanged >
      0;
    const hasErr = cmpRes.summary.errors > 0;
    const exitCode = resolveFailOnExitCode({
      failOn: runtime.failOn ?? "different",
      hasDifferences: hasDiff,
      hasErrors: hasErr,
    });
    const summary = {
      equal: cmpRes.summary.unchanged,
      different: cmpRes.summary.modified + cmpRes.summary.metadataChanged + cmpRes.summary.typeChanged,
      added: cmpRes.summary.added,
      removed: cmpRes.summary.deleted,
      errors: cmpRes.summary.errors,
    };
    if (!runtime.json && !runtime.quiet) {
      runtime.output.info(
        `Baseline compare (${opts.baselineSnapshot} vs ${opts.left}): unchanged=${summary.equal} modified=${summary.different} added=${summary.added} removed=${summary.removed} errors=${summary.errors}`
      );
    }
    return {
      exitCode,
      summary,
      result: { mode: "baseline", ...cmpRes },
      warnings: [],
      ...(cmpRes.summary.truncatedDiffs ? { truncated: true } : {}),
    };
  }

  const data = await runCompareEngine(opts, runtime);
  for (const w of data.warnings) runtime.output.warn(w);

  const hasDiff =
    data.summary.different + data.summary.added + data.summary.removed > 0;
  const hasErr = data.summary.errors > 0;
  const exitCode = resolveFailOnExitCode({
    failOn: runtime.failOn ?? "different",
    hasDifferences: hasDiff,
    hasErrors: hasErr,
  });

  if (!runtime.json && !runtime.quiet) {
    const c = runtime.output.color;
    const statusLabel = hasDiff ? c.yellow("DIFFERENT") : c.green("EQUAL");
    runtime.output.info(
      `${c.bold(data.mode.toUpperCase())} ${statusLabel}: equal=${data.summary.equal} different=${data.summary.different} added=${data.summary.added} removed=${data.summary.removed} errors=${data.summary.errors}`
    );
    if (data.structureResult && !data.structureResult.equal) {
      const lines = formatStructureReport({
        equal: false,
        changes: data.structureResult.changes,
        summary: data.structureResult.summary,
        truncated: data.structureResult.truncated,
      }).split("\n");
      for (const line of lines) runtime.output.info(`  ${line}`);
    }
    if (data.duplicates) {
      const { groups } = data.duplicates;
      runtime.output.info(
        groups.length === 0
          ? "No files with identical content at different paths."
          : `Duplicates (${groups.length} group${groups.length === 1 ? "" : "s"}):`
      );
      for (const group of groups) {
        runtime.output.info(`  ${group.files.length} files, ${group.size} bytes each`);
        for (const f of group.files) runtime.output.info(`    ${f.side === "left" ? "L" : "R"} ${f.path}`);
      }
    }
    if (runtime.verbose && data.folderRecords) {
      for (const rec of data.folderRecords.slice(0, 50)) {
        if (!rec.isDirectory && rec.status !== "equal") {
          runtime.output.info(`  [${rec.status}] ${rec.relativePath}`);
        }
      }
    }
  }

  let serializedResult: Record<string, unknown>;
  switch (data.mode) {
    case "folder":
      serializedResult = {
        mode: "folder",
        view: data.view,
        stats: data.folderResult?.stats,
        entries: data.folderRecords ?? [],
        totalEntries: data.totalEntries,
        ...(data.duplicates
          ? {
              duplicates: data.duplicates.groups.map((g) => ({
                size: g.size,
                sha256: g.digest,
                files: g.files.map((f) => ({ side: f.side, path: f.path })),
              })),
            }
          : {}),
      };
      break;
    case "text":
      serializedResult = {
        mode: "text",
        view: data.view,
        formatId: data.formatId,
        stats: data.textResult?.stats,
        degraded: Boolean(data.textResult?.degraded),
        lines: data.textResult?.lines ?? [],
        totalEntries: data.totalEntries,
      };
      break;
    case "hex":
      serializedResult = {
        mode: "hex",
        view: data.view,
        formatId: data.formatId,
        ...data.hexResult,
        totalEntries: data.totalEntries,
      };
      break;
    case "table":
      serializedResult = {
        mode: "table",
        view: data.view,
        formatId: data.formatId,
        ...data.tableResult,
        totalEntries: data.totalEntries,
      };
      break;
    case "structure":
      serializedResult = {
        mode: "structure",
        view: data.view,
        formatId: data.formatId,
        ...data.structureResult,
        totalEntries: data.totalEntries,
      };
      break;
    case "picture":
      serializedResult = {
        mode: "picture",
        view: data.view,
        formatId: data.formatId,
        ...data.pictureResult,
      };
      break;
  }

  return {
    exitCode,
    summary: data.summary,
    result: serializedResult,
    warnings: data.warnings,
    ...(data.truncated ? { truncated: true } : {}),
  };
}

// Keep unused import check happy if compareFolders is exported for external helpers
export { compareFolders };
