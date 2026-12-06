/**
 * Pure, provider-based Automation Recipe execution engine (#27).
 *
 * Zero React, DOM, Electron, Zustand, or `node:*` imports.
 * All filesystem operations execute through `ProviderRegistry` and `#20`
 * `planOperations` / `executeOperations` (lock guard, confinement, staging, undo).
 */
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
import {
  BUILTIN_DISPLAY_FILTERS,
  BUILTIN_FILTER_PRESETS,
  applyFilterPreset,
  createDefaultFilterState,
  entryStatusToGroup,
  evaluateFolderFilters,
  parseFilterExpressionText,
  parseSizeWithUnit,
  type FilterState,
  type StatusGroup,
} from "@/lib/folder/filters";
import { createDefaultNameFilter } from "@/lib/folder/nameFilter";
import {
  executeOperations,
  planOperations,
  type FolderOperation,
  type OverwritePolicy,
} from "@/lib/folder/operations";
import { compareFolders } from "@/lib/folderOps";
import { resolveFormat, type ViewKind } from "@/lib/formats";
import { FsError } from "@/lib/fs/errors";
import { joinFsPath } from "@/lib/fs/registry";
import { readPathBytes, readPathSample, readPathText } from "@/lib/fs";
import type { FsPath, ProviderRegistry } from "@/lib/fs/types";
import { diffHexSources } from "@/lib/hex/diff";
import { BufferHexSource } from "@/lib/hex/source";
import {
  startFolderScanJob,
  startTableDiffJob,
  startTextCompareJob,
  startMerge3Job,
} from "@/lib/jobs/compareJobs";
import type { JobManager } from "@/lib/jobs/manager";
import {
  applyLineEndings,
  detectMergeEncoding,
  detectMergeLineEnding,
  encodeTextWithEncoding,
  formatConflictMarkers,
} from "@/lib/merge/save";
import { resolveSegment } from "@/lib/merge3";
import {
  commitPatchPlan,
  defaultStrip,
  parsePatch,
  planPatchApply,
} from "@/lib/patch";
import { computePictureDiffAsync } from "@/lib/picture/diff";
import { diffImageMetadata } from "@/lib/picture/metadata";
import type { DecodedImage, ImageMetadata } from "@/lib/picture/types";
import {
  captureSnapshotBlob,
  saveSnapshotToPath,
} from "@/lib/snapshot/capture";
import { compareSnapshotWithLive, verifySnapshot } from "@/lib/snapshot/compare";
import { openSnapshotFromPath } from "@/lib/snapshot/reader";
import type { TableDiffResult } from "@/lib/table/types";
import type {
  CompareResult,
  FolderCompareOptions,
  FolderEntry,
  MergeResult,
  MergeSegment,
} from "@/types";
import {
  evaluateConditionExpression,
  interpolateTemplateString,
  type ExprLiteralValue,
  type ExpressionEvalContext,
} from "./expressions";
import {
  buildComparisonReportPayload,
  inferReportFormatFromPath,
  renderComparisonReportText,
  type ReportFormat,
  type ReportInclude,
  type ReportableCompareData,
} from "./reportRender";
import {
  isStepMutating,
  type CompareStep,
  type CopyMoveStep,
  type DeleteStep,
  type FilterStep,
  type MergeStep,
  type PatchStep,
  type Recipe,
  type RecipeStep,
  type RecipeSyncPreset,
  type ReportStep,
  type SnapshotStep,
  type SyncStep,
} from "./schema";

export interface ResolvedInputPath {
  fsPath: FsPath;
  displayPath: string;
  kind: "file" | "dir";
  caseSensitive: boolean;
}

export interface ResolvedOutputPath {
  fsPath: FsPath;
  displayPath: string;
  parentRootFsPath: FsPath;
  caseSensitive: boolean;
}

export interface RecipePathResolver {
  resolveInput(rawPath: string, expectedKind?: "file" | "dir"): Promise<ResolvedInputPath>;
  resolveOutput(rawPath: string): Promise<ResolvedOutputPath>;
  acquireLock?: (roots: readonly string[]) => Promise<() => Promise<void>>;
}

export interface StepProgressEvent {
  event: "step";
  id: string;
  action: string;
  status: "running" | "done" | "skipped" | "failed" | "cancelled";
  durationMs?: number;
  summary?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface RecipeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  progress(event: StepProgressEvent): void;
}

export type PictureDecoderFn = (
  bytes: Uint8Array,
  name: string
) => { metadata: ImageMetadata; decoded: DecodedImage | null };

export interface RunContext {
  recipe: Recipe;
  runId: string;
  startedAt: number;
  dryRun: boolean;
  confirmDestructive?: boolean;
  confirmPermanentDelete?: boolean;
  signal: AbortSignal;
  steps: Map<string, StepResult>;
  logger: RecipeLogger;
  registry: ProviderRegistry;
  jobManager: JobManager;
  pathResolver: RecipePathResolver;
  env?: Readonly<Record<string, string | undefined>>;
  varsOverrides?: Readonly<Record<string, ExprLiteralValue>>;
  runDateOverride?: string;
  maxEntries?: number;
  timeoutMs?: number;
  decodePicture?: PictureDecoderFn;
  onStepProgress?: (event: StepProgressEvent) => void;
}

export interface StepResult {
  id: string;
  action: RecipeStep["action"];
  status: "done" | "skipped" | "failed" | "cancelled";
  dryRun: boolean;
  durationMs: number;
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
  error?: { code: string; message: string };
}

export interface RecipeResult {
  runId: string;
  recipeName: string;
  recipeVersion: number;
  dryRun: boolean;
  status: "succeeded" | "failed" | "cancelled" | "partial";
  startedAt: number;
  finishedAt: number;
  durationMs: number;
  steps: StepResult[];
  summary: {
    totalSteps: number;
    completed: number;
    skipped: number;
    failed: number;
    cancelled: number;
    hasDifferences: boolean;
    hasConflicts: boolean;
    hasErrors: boolean;
  };
  warnings: string[];
  error?: { code: string; message: string };
}

export class RecipeExecutionError extends Error {
  readonly code: string;
  readonly category: "usage" | "confirmation" | "security" | "io" | "parse" | "conflict" | "cancelled";

  constructor(
    code: string,
    category: "usage" | "confirmation" | "security" | "io" | "parse" | "conflict" | "cancelled",
    message: string
  ) {
    super(message);
    this.name = "RecipeExecutionError";
    this.code = code;
    this.category = category;
  }
}

interface InternalCompareSnapshot {
  leftRaw: string;
  rightRaw: string;
  leftFsPath: FsPath;
  rightFsPath: FsPath;
  caseSensitive: boolean;
  folderEntries?: FolderEntry[];
  reportData: ReportableCompareData;
  formats: string[];
}

const SECRET_ENV_NAME_RE = /(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|AUTH)/i;

function redactSecrets(text: string, secretValues: readonly string[]): string {
  let out = text;
  for (const val of secretValues) {
    if (val && val.length >= 4) {
      out = out.split(val).join("[REDACTED]");
    }
  }
  return out;
}

function deepFreezeSnapshot<T>(value: T): T {
  if (!value || typeof value !== "object") return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (Object.isFrozen(value)) return value;
  if (Array.isArray(value)) {
    const copy = value.map((item) => deepFreezeSnapshot(item));
    return Object.freeze(copy) as unknown as T;
  }
  const copy: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    copy[k] = deepFreezeSnapshot(v);
  }
  return Object.freeze(copy) as T;
}

function formatRunDate(ts: number): string {
  const d = new Date(ts);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function flattenFolderRecords(entries: readonly FolderEntry[]) {
  const out: NonNullable<ReportableCompareData["folderRecords"]>[number][] = [];
  const walk = (list: readonly FolderEntry[]) => {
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

function summarizeFolderEntries(entries: readonly FolderEntry[]) {
  let equal = 0;
  let different = 0;
  let added = 0;
  let removed = 0;
  let errors = 0;
  const walk = (list: readonly FolderEntry[]) => {
    for (const e of list) {
      if (!e.is_directory) {
        if (e.status === "equal" || e.status === "link") equal += 1;
        else if (e.status === "right_only") added += 1;
        else if (e.status === "left_only") removed += 1;
        else if (e.status === "error") errors += 1;
        else different += 1;
      }
      if (e.children.length > 0) walk(e.children);
    }
  };
  walk(entries);
  return { equal, different, added, removed, errors };
}

function collectLeafEntries(entries: readonly FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  const walk = (list: readonly FolderEntry[]) => {
    for (const e of list) {
      if (!e.is_directory) out.push(e);
      if (e.children.length > 0) walk(e.children);
    }
  };
  walk(entries);
  return out;
}

function checkAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new RecipeExecutionError("ECANCELED", "cancelled", "Recipe execution was cancelled.");
  }
}

function buildCompareFolderOptions(
  recipe: Recipe,
  step: CompareStep,
  rules: ComparisonRules
): FolderCompareOptions {
  const excludes = [
    ...(recipe.defaults?.ignore ?? []),
    ...(recipe.defaults?.exclude ?? []),
    ...(step.ignore ?? []),
    ...(step.exclude ?? []),
    ...(step.filters?.exclude ?? []),
  ].filter(Boolean);

  const includes = [...(step.filters?.include ?? [])].filter(Boolean);

  const requestedContent = step.content ?? "auto";
  let contentTest: ContentTest = "auto";
  if (requestedContent === "size") contentTest = "none";
  else if (requestedContent === "none") contentTest = "none";
  else if (requestedContent === "crc32") contentTest = "crc32";
  else if (requestedContent === "binary") contentTest = "binary";
  else if (requestedContent === "rules") contentTest = "rules";
  else if (requestedContent === "structure") contentTest = "structure";

  const criteria: FolderCriteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
    quick: {
      size: true,
      mtime: { enabled: requestedContent === "size" || requestedContent === "none" },
      caseSensitiveNames: step.ignoreCase ? false : undefined,
    },
    content: contentTest,
    // Structure: reformatted JSON/YAML differs in size, so always parse and let the data decide.
    contentWhen:
      requestedContent === "none" ? "always" : contentTest === "structure" ? "always" : "if-quick-same",
    ...(contentTest === "structure" ? { overrideQuick: true } : {}),
  });

  return {
    compare_contents: requestedContent !== "none" && requestedContent !== "size",
    content: contentTest,
    criteria,
    rules,
    include_hidden: false,
    include_subfolders: step.recursive ?? recipe.defaults?.recursive ?? true,
    file_filter: includes.join(";"),
    exclude_filter: excludes.join(";"),
    respect_case: !step.ignoreCase,
    respect_gitignore: true,
  };
}

function classifySyncEntry(
  entry: FolderEntry,
  preset: RecipeSyncPreset
): "copy-lr" | "copy-rl" | "delete-left" | "delete-right" | "conflict" | "skip" {
  const st = entry.status;
  if (st === "equal" || st === "link" || st === "unknown" || st === "error") {
    return "skip";
  }
  switch (preset) {
    case "update-right":
      if (st === "right_only") return "skip";
      if (st === "right_newer") return "conflict";
      return "copy-lr";
    case "update-left":
      if (st === "left_only") return "skip";
      if (st === "left_newer") return "conflict";
      return "copy-rl";
    case "update-both":
      if (st === "left_only" || st === "left_newer") return "copy-lr";
      if (st === "right_only" || st === "right_newer") return "copy-rl";
      return "conflict";
    case "mirror-right":
      if (st === "right_only") return "delete-right";
      return "copy-lr";
    case "mirror-left":
      if (st === "left_only") return "delete-left";
      return "copy-rl";
  }
}

function filterTreeByMatchedPaths(
  entries: readonly FolderEntry[],
  matchedPaths: ReadonlySet<string>,
  ancestorPaths: ReadonlySet<string>
): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of entries) {
    if (!e.is_directory) {
      if (matchedPaths.has(e.relative_path)) {
        out.push({ ...e, children: [] });
      }
      continue;
    }
    const children = filterTreeByMatchedPaths(e.children, matchedPaths, ancestorPaths);
    if (children.length > 0 || matchedPaths.has(e.relative_path) || ancestorPaths.has(e.relative_path)) {
      out.push({ ...e, children });
    }
  }
  return out;
}

export async function runRecipe(ctx: RunContext): Promise<RecipeResult> {
  const { recipe } = ctx;
  const maxEntries = ctx.maxEntries ?? 100_000;
  const envAllowlist = new Set(recipe.envAllowlist ?? []);
  const envObj = ctx.env ?? {};
  const secretValues: string[] = [];
  for (const name of envAllowlist) {
    const val = envObj[name];
    if (val && SECRET_ENV_NAME_RE.test(name)) {
      secretValues.push(val);
    }
  }

  const vars: Record<string, ExprLiteralValue> = {
    ...(recipe.vars ?? {}),
    ...(ctx.varsOverrides ?? {}),
  };

  const exprSteps = new Map<string, Record<string, unknown>>();
  const compareSnapshots = new Map<string, InternalCompareSnapshot>();

  const makeExprCtx = (): ExpressionEvalContext => ({
    steps: exprSteps,
    run: {
      id: ctx.runId,
      date: ctx.runDateOverride ?? formatRunDate(ctx.startedAt),
      timestamp: ctx.startedAt,
      dryRun: ctx.dryRun,
    },
    recipe: {
      name: recipe.name,
      version: recipe.version,
      description: recipe.description,
    },
    env: envObj,
    envAllowlist,
    vars,
  });

  const evalText = (raw: string): string => {
    const { value, hasInterpolations } = interpolateTemplateString(raw, makeExprCtx());
    if (hasInterpolations && value.includes("\0")) {
      throw new RecipeExecutionError(
        "ERR_SECURITY",
        "security",
        "Interpolated path contains disallowed NUL bytes."
      );
    }
    return value;
  };

  const resolveRules = (stepRules?: Partial<ComparisonRules>): ComparisonRules =>
    mergeRules(DEFAULT_RULES, {
      ...(recipe.defaults?.rules ?? {}),
      ...(stepRules ?? {}),
    });

  // Acquire run lock if resolver provides it (for live runs or when declared roots exist).
  let releaseLock: (() => Promise<void>) | null = null;
  if (!ctx.dryRun && ctx.pathResolver.acquireLock) {
    const lockRoots: string[] = [];
    if (recipe.defaults?.left) lockRoots.push(evalText(recipe.defaults.left));
    else if (recipe.defaults?.right) lockRoots.push(evalText(recipe.defaults.right));
    for (const s of recipe.steps) {
      if ("left" in s && s.left) lockRoots.push(evalText(s.left));
      if ("root" in s && s.root) lockRoots.push(evalText(s.root));
      if (lockRoots.length > 0) break;
    }
    if (lockRoots.length > 0) {
      releaseLock = await ctx.pathResolver.acquireLock(lockRoots);
    }
  }

  const results: StepResult[] = [];
  const allWarnings: string[] = [];
  let hasDifferences = false;
  let hasConflicts = false;
  let hasErrors = false;
  let abortedByStopError = false;
  let topError: { code: string; message: string } | undefined;

  const emitProgress = (ev: StepProgressEvent) => {
    ctx.logger.progress(ev);
    ctx.onStepProgress?.(ev);
  };

  try {
    for (const step of recipe.steps) {
      if (ctx.signal.aborted) {
        results.push({
          id: step.id,
          action: step.action,
          status: "cancelled",
          dryRun: ctx.dryRun || Boolean(step.dryRun),
          durationMs: 0,
          summary: {},
          data: {},
          warnings: [],
        });
        emitProgress({ event: "step", id: step.id, action: step.action, status: "cancelled" });
        continue;
      }

      const stepDryRun = ctx.dryRun || Boolean(step.dryRun);
      const stepStart = Date.now();

      // Check `when` expression before executing step
      if (step.when) {
        let shouldRun = false;
        try {
          shouldRun = evaluateConditionExpression(step.when, makeExprCtx());
        } catch (err) {
          const msg = redactSecrets(err instanceof Error ? err.message : String(err), secretValues);
          hasErrors = true;
          const failed: StepResult = {
            id: step.id,
            action: step.action,
            status: "failed",
            dryRun: stepDryRun,
            durationMs: Date.now() - stepStart,
            summary: {},
            data: {},
            warnings: [],
            error: { code: "ERR_EXPR_RUNTIME", message: msg },
          };
          results.push(failed);
          ctx.steps.set(step.id, failed);
          emitProgress({ event: "step", id: step.id, action: step.action, status: "failed", error: failed.error });
          if (!(step.continueOnError ?? recipe.onError === "continue")) {
            abortedByStopError = true;
            topError = failed.error;
            break;
          }
          continue;
        }
        if (!shouldRun) {
          const skipped: StepResult = {
            id: step.id,
            action: step.action,
            status: "skipped",
            dryRun: stepDryRun,
            durationMs: Date.now() - stepStart,
            summary: { skipped: true },
            data: { status: "skipped" },
            warnings: [],
          };
          results.push(skipped);
          ctx.steps.set(step.id, skipped);
          exprSteps.set(step.id, deepFreezeSnapshot({ id: step.id, action: step.action, status: "skipped", dryRun: stepDryRun, summary: skipped.summary }));
          emitProgress({ event: "step", id: step.id, action: step.action, status: "skipped", durationMs: skipped.durationMs });
          continue;
        }
      }

      emitProgress({ event: "step", id: step.id, action: step.action, status: "running" });

      try {
        checkAborted(ctx.signal);

        // Runtime confirmation gate for mutating steps
        if (isStepMutating(step, ctx.dryRun)) {
          const needsYes =
            step.action === "copy" ||
            step.action === "move" ||
            step.action === "delete" ||
            step.action === "sync" ||
            step.action === "patch" ||
            step.action === "merge";
          if (needsYes && !ctx.confirmDestructive) {
            throw new RecipeExecutionError(
              "ERR_CONFIRMATION_REQUIRED",
              "confirmation",
              `Mutating step "${step.id}" (${step.action}) requires runtime confirmation (--yes) or --dry-run.`
            );
          }
          if (step.action === "delete" && step.toTrash === false) {
            if (!step.confirmPermanent) {
              throw new RecipeExecutionError(
                "ERR_CONFIRMATION_REQUIRED",
                "confirmation",
                `Permanent delete in step "${step.id}" requires confirmPermanent: true in the recipe.`
              );
            }
            if (ctx.confirmPermanentDelete === false) {
              throw new RecipeExecutionError(
                "ERR_CONFIRMATION_REQUIRED",
                "confirmation",
                `Permanent delete in step "${step.id}" requires permanent delete confirmation.`
              );
            }
          }
        }

        const stepWarnings: string[] = [];
        let summary: Record<string, unknown> = {};
        let data: Record<string, unknown> = {};

        switch (step.action) {
          case "compare": {
            const out = await executeCompareStep(step, recipe, evalText, resolveRules, maxEntries, ctx);
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            compareSnapshots.set(step.id, out.snapshot);
            if (
              Number(summary.different ?? 0) +
                Number(summary.added ?? 0) +
                Number(summary.removed ?? 0) >
              0
            ) {
              hasDifferences = true;
            }
            if (Number(summary.errors ?? 0) > 0) hasErrors = true;
            break;
          }

          case "filter": {
            const sourceSnap = compareSnapshots.get(step.from);
            if (!sourceSnap || !sourceSnap.folderEntries) {
              throw new RecipeExecutionError(
                "ERR_BAD_REF",
                "usage",
                `Filter step "${step.id}" requires "${step.from}" to be a folder compare or filter step.`
              );
            }
            const out = executeFilterStep(step, sourceSnap, ctx);
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            compareSnapshots.set(step.id, out.snapshot);
            break;
          }

          case "copy":
          case "move": {
            const out = await executeCopyMoveStep(
              step,
              recipe,
              stepDryRun,
              evalText,
              compareSnapshots,
              ctx
            );
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            if (Number(summary.failed ?? 0) > 0) hasErrors = true;
            if (Number(summary.conflicts ?? 0) > 0) hasConflicts = true;
            break;
          }

          case "delete": {
            const out = await executeDeleteStep(
              step,
              recipe,
              stepDryRun,
              evalText,
              compareSnapshots,
              ctx
            );
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            if (Number(summary.failed ?? 0) > 0) hasErrors = true;
            break;
          }

          case "sync": {
            const out = await executeSyncStep(
              step,
              recipe,
              stepDryRun,
              evalText,
              resolveRules,
              compareSnapshots,
              ctx
            );
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            if (Number(summary.conflicts ?? 0) > 0) hasConflicts = true;
            if (Number(summary.failed ?? 0) > 0) hasErrors = true;
            break;
          }

          case "merge": {
            const out = await executeMergeStep(
              step,
              recipe,
              stepDryRun,
              evalText,
              resolveRules,
              ctx
            );
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            if (Number(summary.conflicts ?? 0) > 0) hasConflicts = true;
            break;
          }

          case "snapshot": {
            const out = await executeSnapshotStep(step, recipe, stepDryRun, evalText, maxEntries, ctx);
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            if (out.drifted) hasDifferences = true;
            if (Number(summary.errors ?? 0) > 0) hasErrors = true;
            break;
          }

          case "patch": {
            const out = await executePatchStep(step, recipe, stepDryRun, evalText, maxEntries, ctx);
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            if (Number(summary.rejected ?? 0) > 0) hasConflicts = true;
            if (Number(summary.errors ?? 0) > 0) hasErrors = true;
            break;
          }

          case "report": {
            const out = await executeReportStep(
              step,
              recipe,
              stepDryRun,
              evalText,
              resolveRules,
              maxEntries,
              compareSnapshots,
              ctx
            );
            summary = out.summary;
            data = out.data;
            stepWarnings.push(...out.warnings);
            break;
          }
        }

        const sanitizedWarnings = stepWarnings.map((w) => redactSecrets(w, secretValues));
        allWarnings.push(...sanitizedWarnings);

        const frozenSummary = deepFreezeSnapshot(summary);
        const frozenData = deepFreezeSnapshot(data);
        const durationMs = Math.max(0, Date.now() - stepStart);

        const res: StepResult = {
          id: step.id,
          action: step.action,
          status: "done",
          dryRun: stepDryRun,
          durationMs,
          summary: frozenSummary,
          data: frozenData,
          warnings: sanitizedWarnings,
        };
        results.push(res);
        ctx.steps.set(step.id, res);
        exprSteps.set(
          step.id,
          deepFreezeSnapshot({
            id: step.id,
            action: step.action,
            status: "done",
            dryRun: stepDryRun,
            durationMs,
            summary: frozenSummary,
            warnings: sanitizedWarnings,
            ...frozenData,
          })
        );
        emitProgress({
          event: "step",
          id: step.id,
          action: step.action,
          status: "done",
          durationMs,
          summary: frozenSummary,
        });
      } catch (err) {
        if (ctx.signal.aborted || (err instanceof RecipeExecutionError && err.category === "cancelled")) {
          const cancelledRes: StepResult = {
            id: step.id,
            action: step.action,
            status: "cancelled",
            dryRun: stepDryRun,
            durationMs: Math.max(0, Date.now() - stepStart),
            summary: {},
            data: {},
            warnings: [],
          };
          results.push(cancelledRes);
          ctx.steps.set(step.id, cancelledRes);
          emitProgress({
            event: "step",
            id: step.id,
            action: step.action,
            status: "cancelled",
            durationMs: cancelledRes.durationMs,
          });
          continue;
        }

        const rawMsg = err instanceof Error ? err.message : String(err);
        const message = redactSecrets(rawMsg, secretValues);
        const code =
          err instanceof RecipeExecutionError || err instanceof FsError
            ? err.code
            : "ERR_STEP_FAILED";

        hasErrors = true;
        const failedRes: StepResult = {
          id: step.id,
          action: step.action,
          status: "failed",
          dryRun: stepDryRun,
          durationMs: Math.max(0, Date.now() - stepStart),
          summary: {},
          data: {},
          warnings: [],
          error: { code, message },
        };
        results.push(failedRes);
        ctx.steps.set(step.id, failedRes);
        exprSteps.set(
          step.id,
          deepFreezeSnapshot({
            id: step.id,
            action: step.action,
            status: "failed",
            dryRun: stepDryRun,
            durationMs: failedRes.durationMs,
            summary: {},
            error: failedRes.error,
          })
        );
        ctx.logger.error(`Step "${step.id}" failed [${code}]: ${message}`);
        emitProgress({
          event: "step",
          id: step.id,
          action: step.action,
          status: "failed",
          durationMs: failedRes.durationMs,
          error: failedRes.error,
        });

        const keepGoing = step.continueOnError ?? recipe.onError === "continue";
        if (!keepGoing) {
          abortedByStopError = true;
          topError = failedRes.error;
          break;
        }
      }
    }
  } finally {
    if (releaseLock) {
      await releaseLock().catch(() => {});
    }
  }

  const finishedAt = Date.now();
  const completed = results.filter((r) => r.status === "done").length;
  const skipped = results.filter((r) => r.status === "skipped").length;
  const failed = results.filter((r) => r.status === "failed").length;
  const cancelled = results.filter((r) => r.status === "cancelled").length;

  const status: RecipeResult["status"] =
    ctx.signal.aborted || cancelled > 0
      ? "cancelled"
      : abortedByStopError
        ? "failed"
        : failed > 0
          ? "partial"
          : "succeeded";

  return {
    runId: ctx.runId,
    recipeName: recipe.name,
    recipeVersion: recipe.version,
    dryRun: ctx.dryRun,
    status,
    startedAt: ctx.startedAt,
    finishedAt,
    durationMs: Math.max(0, finishedAt - ctx.startedAt),
    steps: results,
    summary: {
      totalSteps: recipe.steps.length,
      completed,
      skipped,
      failed,
      cancelled,
      hasDifferences,
      hasConflicts,
      hasErrors,
    },
    warnings: allWarnings,
    ...(topError ? { error: topError } : {}),
  };
}

async function executeCompareStep(
  step: CompareStep,
  recipe: Recipe,
  evalText: (s: string) => string,
  resolveRules: (r?: Partial<ComparisonRules>) => ComparisonRules,
  maxEntries: number,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
  snapshot: InternalCompareSnapshot;
}> {
  const leftRaw = evalText(step.left ?? recipe.defaults?.left ?? "");
  const rules = resolveRules(step.rules);
  const warnings: string[] = [];

  if (step.baseline) {
    const baselineRaw = evalText(step.baseline);
    const snapReg = await ctx.pathResolver.resolveInput(baselineRaw, "file");
    const liveReg = await ctx.pathResolver.resolveInput(leftRaw, "dir");
    const reader = await openSnapshotFromPath(snapReg.fsPath, {
      registry: ctx.registry,
      signal: ctx.signal,
    });
    const cmpRes = await compareSnapshotWithLive(reader, liveReg.fsPath, {
      verifyContent: Boolean(reader.header.options.includeCrc32),
      maxCollectedDiffs: maxEntries,
      registry: ctx.registry,
      signal: ctx.signal,
    });
    const summary = {
      equal: cmpRes.summary.unchanged,
      different: cmpRes.summary.modified + cmpRes.summary.metadataChanged + cmpRes.summary.typeChanged,
      added: cmpRes.summary.added,
      removed: cmpRes.summary.deleted,
      errors: cmpRes.summary.errors,
    };
    const records = cmpRes.diffs.map((d) => ({
      relativePath: d.path,
      isDirectory: d.snapshot?.kind === "dir" || d.live?.kind === "dir",
      status: d.status,
      leftSize: d.snapshot?.size ?? null,
      rightSize: d.live?.size ?? null,
      leftModified: d.snapshot?.mtimeMs ?? null,
      rightModified: d.live?.mtimeMs ?? null,
    }));
    const isTruncated = Boolean(cmpRes.summary.truncatedDiffs);
    return {
      summary,
      data: {
        mode: "folder",
        left: leftRaw,
        right: baselineRaw,
        entries: records,
        formats: ["snapshot"],
        totalEntries: records.length,
        truncated: isTruncated,
      },
      warnings,
      snapshot: {
        leftRaw,
        rightRaw: baselineRaw,
        leftFsPath: liveReg.fsPath,
        rightFsPath: snapReg.fsPath,
        caseSensitive: liveReg.caseSensitive,
        formats: ["snapshot"],
        reportData: {
          mode: "folder",
          summary,
          truncated: isTruncated,
          folderRecords: records,
        },
      },
    };
  }

  const rightRaw = evalText(step.right ?? recipe.defaults?.right ?? "");
  const [leftReg, rightReg] = await Promise.all([
    ctx.pathResolver.resolveInput(leftRaw),
    ctx.pathResolver.resolveInput(rightRaw),
  ]);

  if (leftReg.kind !== rightReg.kind) {
    throw new RecipeExecutionError(
      "ERR_KIND_MISMATCH",
      "usage",
      `Cannot compare a ${leftReg.kind} ("${leftRaw}") with a ${rightReg.kind} ("${rightRaw}").`
    );
  }

  if (leftReg.kind === "dir") {
    const effectiveRules = mergeRules(rules, {
      ...(step.ignoreWhitespace ? { whitespace: "ignore-all" } : {}),
      ...(step.ignoreCase ? { case: "insensitive" } : {}),
      ...(step.ignoreBlankLines ? { blankLines: "ignore" } : {}),
      ...(step.ignoreComments ? { comments: "ignore" } : {}),
    });
    const folderOpts = buildCompareFolderOptions(recipe, step, effectiveRules);
    const handle = startFolderScanJob({
      leftKey: leftReg.fsPath,
      rightKey: rightReg.fsPath,
      options: folderOpts,
      manager: ctx.jobManager,
      registry: ctx.registry,
      bypassCache: true,
      inline: true,
    });
    const onAbort = () => handle.cancel();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let folderResult;
    try {
      folderResult = await handle.promise;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }

    const summary = summarizeFolderEntries(folderResult.entries);
    const allRecords = flattenFolderRecords(folderResult.entries);
    const truncated = allRecords.length > maxEntries;
    const boundedRecords = truncated ? allRecords.slice(0, maxEntries) : allRecords;
    const formatsSet = new Set<string>();
    const walkFmt = (list: FolderEntry[]) => {
      for (const e of list) {
        if (!e.is_directory) {
          const fmt = resolveFormat({ path: e.name });
          formatsSet.add(fmt.id);
        }
        if (e.children.length > 0) walkFmt(e.children);
      }
    };
    walkFmt(folderResult.entries);
    const formats = Array.from(formatsSet);

    return {
      summary,
      data: {
        mode: "folder",
        left: leftRaw,
        right: rightRaw,
        entries: boundedRecords,
        formats,
        totalEntries: allRecords.length,
        truncated,
      },
      warnings,
      snapshot: {
        leftRaw,
        rightRaw,
        leftFsPath: leftReg.fsPath,
        rightFsPath: rightReg.fsPath,
        caseSensitive: leftReg.caseSensitive && rightReg.caseSensitive,
        folderEntries: folderResult.entries,
        formats,
        reportData: {
          mode: "folder",
          summary,
          truncated,
          folderRecords: boundedRecords,
        },
      },
    };
  }

  // File comparison
  const [leftSample, rightSample] = await Promise.all([
    readPathSample(leftReg.fsPath, 8192, { signal: ctx.signal }, ctx.registry),
    readPathSample(rightReg.fsPath, 8192, { signal: ctx.signal }, ctx.registry),
  ]);
  const leftFmt = resolveFormat({ path: leftReg.displayPath, sample: leftSample });
  const rightFmt = resolveFormat({ path: rightReg.displayPath, sample: rightSample });
  let chosenView: ViewKind;
  if (step.view && step.view !== "auto") {
    chosenView = step.view;
  } else if (leftFmt.view === "hex" || rightFmt.view === "hex") {
    chosenView = "hex";
  } else if (leftFmt.view === "picture" || rightFmt.view === "picture") {
    chosenView = "picture";
  } else if (leftFmt.view === "table" || rightFmt.view === "table") {
    chosenView = "table";
  } else {
    chosenView = "text";
  }
  const formats = Array.from(new Set([leftFmt.id, rightFmt.id]));

  if (chosenView === "table") {
    const handle = startTableDiffJob({
      leftKey: leftReg.fsPath,
      rightKey: rightReg.fsPath,
      leftPath: leftReg.displayPath,
      rightPath: rightReg.displayPath,
      timeoutMs: ctx.timeoutMs,
      manager: ctx.jobManager,
      registry: ctx.registry,
      bypassCache: true,
      inline: true,
    });
    const onAbort = () => handle.cancel();
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    let tableRes: TableDiffResult;
    try {
      tableRes = await handle.promise;
    } finally {
      ctx.signal.removeEventListener("abort", onAbort);
    }
    const summary = {
      equal: tableRes.stats.equal,
      different: tableRes.stats.modified,
      added: tableRes.stats.rightOnly,
      removed: tableRes.stats.leftOnly,
      errors: 0,
    };
    const truncated = tableRes.rows.length > maxEntries;
    const trimmed: TableDiffResult = {
      ...tableRes,
      rows: truncated ? tableRes.rows.slice(0, maxEntries) : tableRes.rows,
    };
    return {
      summary,
      data: {
        mode: "table",
        left: leftRaw,
        right: rightRaw,
        entries: trimmed.rows,
        formats,
        totalEntries: tableRes.rows.length,
        truncated,
      },
      warnings: [...tableRes.warnings],
      snapshot: {
        leftRaw,
        rightRaw,
        leftFsPath: leftReg.fsPath,
        rightFsPath: rightReg.fsPath,
        caseSensitive: leftReg.caseSensitive && rightReg.caseSensitive,
        formats,
        reportData: {
          mode: "table",
          summary,
          truncated,
          tableResult: trimmed,
        },
      },
    };
  }

  if (chosenView === "hex") {
    const [leftBytes, rightBytes] = await Promise.all([
      readPathBytes(leftReg.fsPath, { signal: ctx.signal }, ctx.registry),
      readPathBytes(rightReg.fsPath, { signal: ctx.signal }, ctx.registry),
    ]);
    const hexRes = await diffHexSources(
      new BufferHexSource(leftBytes),
      new BufferHexSource(rightBytes),
      {},
      {
        checkCancelled: () => checkAborted(ctx.signal),
        timeoutMs: ctx.timeoutMs,
      }
    );
    const summary = {
      equal: hexRes.identicalBytes,
      different: hexRes.differentBytes,
      added: Math.max(0, rightBytes.byteLength - leftBytes.byteLength),
      removed: Math.max(0, leftBytes.byteLength - rightBytes.byteLength),
      errors: 0,
    };
    const truncated = hexRes.differences.length > maxEntries;
    const diffs = truncated ? hexRes.differences.slice(0, maxEntries) : hexRes.differences;
    return {
      summary,
      data: {
        mode: "hex",
        left: leftRaw,
        right: rightRaw,
        entries: diffs,
        formats,
        totalEntries: hexRes.differences.length,
        truncated,
      },
      warnings,
      snapshot: {
        leftRaw,
        rightRaw,
        leftFsPath: leftReg.fsPath,
        rightFsPath: rightReg.fsPath,
        caseSensitive: leftReg.caseSensitive && rightReg.caseSensitive,
        formats,
        reportData: {
          mode: "hex",
          summary,
          truncated,
          hexResult: { differences: diffs },
        },
      },
    };
  }

  if (chosenView === "picture" && ctx.decodePicture) {
    const [leftBytes, rightBytes] = await Promise.all([
      readPathBytes(leftReg.fsPath, { signal: ctx.signal }, ctx.registry),
      readPathBytes(rightReg.fsPath, { signal: ctx.signal }, ctx.registry),
    ]);
    const leftPic = ctx.decodePicture(leftBytes, leftReg.displayPath);
    const rightPic = ctx.decodePicture(rightBytes, rightReg.displayPath);
    const metadataDiffs = diffImageMetadata(leftPic.metadata, rightPic.metadata, {
      leftPath: leftRaw,
      rightPath: rightRaw,
    });
    if (leftPic.decoded && rightPic.decoded) {
      const picDiff = await computePictureDiffAsync(leftPic.decoded, rightPic.decoded, undefined, {
        checkCancelled: () => checkAborted(ctx.signal),
      });
      const summary = {
        equal: picDiff.totalPixels - picDiff.differentPixels,
        different: picDiff.differentPixels,
        added: 0,
        removed: 0,
        errors: 0,
      };
      const { mask: _m, heatmap: _h, ...serializable } = picDiff;
      return {
        summary,
        data: {
          mode: "picture",
          left: leftRaw,
          right: rightRaw,
          entries: metadataDiffs,
          formats,
          totalEntries: metadataDiffs.length,
          truncated: false,
        },
        warnings,
        snapshot: {
          leftRaw,
          rightRaw,
          leftFsPath: leftReg.fsPath,
          rightFsPath: rightReg.fsPath,
          caseSensitive: leftReg.caseSensitive && rightReg.caseSensitive,
          formats,
          reportData: {
            mode: "picture",
            summary,
            truncated: false,
            pictureResult: { metadataDiffs, pixelDiff: serializable },
          },
        },
      };
    }
  }

  // Default text comparison
  const effectiveRules = mergeRules(rules, {
    ...(step.ignoreWhitespace ? { whitespace: "ignore-all" } : {}),
    ...(step.ignoreCase ? { case: "insensitive" } : {}),
    ...(step.ignoreBlankLines ? { blankLines: "ignore" } : {}),
    ...(step.ignoreComments ? { comments: "ignore" } : {}),
  });
  const handle = startTextCompareJob({
    leftKey: leftReg.fsPath,
    rightKey: rightReg.fsPath,
    rules: effectiveRules,
    options: {
      formatId: leftFmt.id,
      grammarId: leftFmt.grammarId,
      timeoutMs: ctx.timeoutMs,
    },
    manager: ctx.jobManager,
    registry: ctx.registry,
    bypassCache: true,
    inline: true,
  });
  const onAbort = () => handle.cancel();
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  let textOut: { result: CompareResult; memoryWarning?: string };
  try {
    textOut = await handle.promise;
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
  }
  if (textOut.memoryWarning) warnings.push(textOut.memoryWarning);
  const stats = textOut.result.stats;
  const summary = {
    equal: stats.equal_lines,
    different: stats.modified_lines,
    added: stats.inserted_lines,
    removed: stats.deleted_lines,
    errors: 0,
  };
  const truncated = textOut.result.lines.length > maxEntries;
  const trimmedLines = truncated ? textOut.result.lines.slice(0, maxEntries) : textOut.result.lines;
  return {
    summary,
    data: {
      mode: "text",
      left: leftRaw,
      right: rightRaw,
      entries: trimmedLines,
      formats,
      totalEntries: textOut.result.lines.length,
      truncated,
    },
    warnings,
    snapshot: {
      leftRaw,
      rightRaw,
      leftFsPath: leftReg.fsPath,
      rightFsPath: rightReg.fsPath,
      caseSensitive: leftReg.caseSensitive && rightReg.caseSensitive,
      formats,
      reportData: {
        mode: "text",
        summary,
        truncated,
        textResult: { ...textOut.result, lines: trimmedLines },
      },
    },
  };
}

function executeFilterStep(
  step: FilterStep,
  source: InternalCompareSnapshot,
  ctx: RunContext
): {
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
  snapshot: InternalCompareSnapshot;
} {
  const entries = source.folderEntries ?? [];
  let filterState: FilterState = createDefaultFilterState();

  if (step.preset) {
    const presetObj = BUILTIN_FILTER_PRESETS.find((p) => p.id === step.preset);
    if (presetObj) {
      filterState = applyFilterPreset(presetObj);
    } else if (BUILTIN_DISPLAY_FILTERS.some((f) => f.id === step.preset)) {
      filterState.activeId = step.preset;
    }
  }

  if (step.include || step.exclude) {
    filterState.nameFilter = {
      ...createDefaultNameFilter(),
      includeFiles: step.include ?? [],
      excludeFiles: step.exclude ?? [],
    };
  }

  if (step.extensions || step.minSize !== undefined || step.maxSize !== undefined || step.newerThanDays !== undefined) {
    const minBytes = step.minSize !== undefined ? parseSizeWithUnit(step.minSize) : null;
    const maxBytes = step.maxSize !== undefined ? parseSizeWithUnit(step.maxSize) : null;
    filterState.otherFilters = {
      ...(step.extensions ? { extensions: step.extensions.map((e) => e.replace(/^\./, "").toLowerCase()) } : {}),
      ...(minBytes !== null || maxBytes !== null ? { sizeRange: { minBytes, maxBytes } } : {}),
      ...(step.newerThanDays !== undefined
        ? { dateRange: { mode: "relative", relativeDays: step.newerThanDays } }
        : {}),
    };
  }

  if (step.expression) {
    const parsed = parseFilterExpressionText(step.expression);
    if ("error" in parsed) {
      throw new RecipeExecutionError("ERR_EXPR_VALIDATION", "parse", parsed.error);
    }
    filterState.customExpression = parsed.expression;
    filterState.customExpressionText = step.expression;
    if (filterState.activeId === "all") {
      filterState.activeId = "custom";
    }
  }

  const evalRes = evaluateFolderFilters(entries, filterState, {
    nowMs: ctx.startedAt,
    checkCancelled: () => checkAborted(ctx.signal),
  });
  if (evalRes.expressionError) {
    throw new RecipeExecutionError("ERR_EXPR_VALIDATION", "parse", evalRes.expressionError);
  }

  // Optional exact status / status-group filter (supports both "left-only" and "left_only")
  const matchedPaths = new Set<string>();
  const statusFilterSet = step.status && step.status.length > 0 ? new Set<string>(step.status) : null;

  const visitMatched = (list: readonly FolderEntry[]) => {
    for (const e of list) {
      if (!e.is_directory) {
        if (evalRes.matchedPaths.has(e.relative_path)) {
          if (!statusFilterSet) {
            matchedPaths.add(e.relative_path);
          } else {
            const grp: StatusGroup = entryStatusToGroup(e.status);
            if (statusFilterSet.has(e.status) || statusFilterSet.has(grp)) {
              matchedPaths.add(e.relative_path);
            }
          }
        }
      } else {
        visitMatched(e.children);
      }
    }
  };
  visitMatched(entries);

  const filteredTree = filterTreeByMatchedPaths(entries, matchedPaths, new Set());
  const records = flattenFolderRecords(filteredTree);
  const summary = {
    ...summarizeFolderEntries(filteredTree),
    matched: matchedPaths.size,
    total: evalRes.totalFileCount,
  };

  return {
    summary,
    data: {
      left: source.leftRaw,
      right: source.rightRaw,
      entries: records,
      matched: matchedPaths.size,
      total: evalRes.totalFileCount,
    },
    warnings: [],
    snapshot: {
      ...source,
      folderEntries: filteredTree,
      reportData: {
        mode: "folder",
        summary: {
          equal: summary.equal,
          different: summary.different,
          added: summary.added,
          removed: summary.removed,
          errors: summary.errors,
        },
        truncated: false,
        folderRecords: records,
      },
    },
  };
}

async function resolvePairRoots(
  step: { from?: string; left?: string; right?: string },
  recipe: Recipe,
  evalText: (s: string) => string,
  compareSnapshots: ReadonlyMap<string, InternalCompareSnapshot>,
  ctx: RunContext
): Promise<{
  leftFsPath: FsPath;
  rightFsPath: FsPath;
  caseSensitive: boolean;
  sourceSnap?: InternalCompareSnapshot;
}> {
  const sourceSnap = step.from ? compareSnapshots.get(step.from) : undefined;
  const leftRaw = step.left ? evalText(step.left) : sourceSnap?.leftRaw ?? (recipe.defaults?.left ? evalText(recipe.defaults.left) : "");
  const rightRaw = step.right ? evalText(step.right) : sourceSnap?.rightRaw ?? (recipe.defaults?.right ? evalText(recipe.defaults.right) : "");

  if (sourceSnap && !step.left && !step.right) {
    return {
      leftFsPath: sourceSnap.leftFsPath,
      rightFsPath: sourceSnap.rightFsPath,
      caseSensitive: sourceSnap.caseSensitive,
      sourceSnap,
    };
  }

  if (!leftRaw || !rightRaw) {
    throw new RecipeExecutionError(
      "ERR_USAGE",
      "usage",
      "Step requires both left and right roots (via step, 'from', or defaults)."
    );
  }

  const [leftReg, rightReg] = await Promise.all([
    ctx.pathResolver.resolveInput(leftRaw, "dir"),
    ctx.pathResolver.resolveInput(rightRaw, "dir"),
  ]);

  return {
    leftFsPath: leftReg.fsPath,
    rightFsPath: rightReg.fsPath,
    caseSensitive: leftReg.caseSensitive && rightReg.caseSensitive,
    sourceSnap,
  };
}

async function executeCopyMoveStep(
  step: CopyMoveStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  compareSnapshots: ReadonlyMap<string, InternalCompareSnapshot>,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
}> {
  const direction = step.direction ?? "left-to-right";
  const warnings: string[] = [];
  let srcRootFs: FsPath;
  let dstRootFs: FsPath;
  let caseSensitive: boolean;
  let relItems: Array<{ srcRel: string; dstRel: string }> = [];

  if (step.to && !step.direction) {
    const srcRaw = step.left ? evalText(step.left) : step.from ? compareSnapshots.get(step.from)?.leftRaw ?? "" : recipe.defaults?.left ? evalText(recipe.defaults.left) : "";
    const dstRaw = evalText(step.to);
    if (!srcRaw || !dstRaw) {
      throw new RecipeExecutionError("ERR_USAGE", "usage", `Step "${step.id}" requires source and destination roots.`);
    }
    const [srcReg, dstReg] = await Promise.all([
      ctx.pathResolver.resolveInput(srcRaw, "dir"),
      ctx.pathResolver.resolveInput(dstRaw, "dir"),
    ]);
    srcRootFs = srcReg.fsPath;
    dstRootFs = dstReg.fsPath;
    caseSensitive = srcReg.caseSensitive && dstReg.caseSensitive;
    const snap = step.from ? compareSnapshots.get(step.from) : undefined;
    if (step.paths && step.paths.length > 0) {
      relItems = step.paths.map((p) => ({ srcRel: p, dstRel: p }));
    } else if (snap?.folderEntries) {
      relItems = collectLeafEntries(snap.folderEntries)
        .filter((e) => e.status !== "right_only")
        .map((e) => ({ srcRel: e.left_path ?? e.relative_path, dstRel: e.relative_path }));
    }
  } else {
    const pair = await resolvePairRoots(step, recipe, evalText, compareSnapshots, ctx);
    caseSensitive = pair.caseSensitive;
    srcRootFs = direction === "left-to-right" ? pair.leftFsPath : pair.rightFsPath;
    dstRootFs = direction === "left-to-right" ? pair.rightFsPath : pair.leftFsPath;
    if (step.paths && step.paths.length > 0) {
      relItems = step.paths.map((p) => ({ srcRel: p, dstRel: p }));
    } else if (pair.sourceSnap?.folderEntries) {
      relItems = collectLeafEntries(pair.sourceSnap.folderEntries)
        .filter((e) =>
          direction === "left-to-right" ? e.status !== "right_only" : e.status !== "left_only"
        )
        .map((e) => ({
          srcRel:
            direction === "left-to-right"
              ? e.left_path ?? e.relative_path
              : e.right_path ?? e.relative_path,
          dstRel: e.relative_path,
        }));
    }
  }

  let policy: OverwritePolicy = step.overwrite ?? "ask";
  if (policy === "ask") {
    // Non-interactive rule: ask becomes skip unless explicitly confirmed.
    policy = "skip";
  }

  const operations: FolderOperation[] = relItems.map((item) => ({
    kind: step.action,
    from: joinFsPath(srcRootFs, item.srcRel),
    to: joinFsPath(dstRootFs, item.dstRel),
    overwrite: policy,
  }));

  const plan = await planOperations(operations, {
    roots: [srcRootFs, dstRootFs],
    caseSensitive,
    locked: false,
    registry: ctx.registry,
    signal: ctx.signal,
  });
  warnings.push(...plan.warnings);
  if (plan.errors.length > 0) {
    throw new RecipeExecutionError("ERR_PLAN_FAILED", "io", plan.errors.join("; "));
  }

  if (stepDryRun || operations.length === 0) {
    const summary = {
      planned: operations.length,
      done: 0,
      skipped: 0,
      failed: 0,
      conflicts: plan.conflicts.length,
      bytesTransferred: plan.summary.bytes ?? 0,
      dryRun: stepDryRun,
    };
    return {
      summary,
      data: {
        direction,
        planned: operations.length,
        operations: operations.map((op) => ({
          kind: op.kind,
          from: "from" in op ? op.from : "",
          to: "to" in op ? op.to : "",
          overwrite: "overwrite" in op ? op.overwrite : policy,
        })),
      },
      warnings,
    };
  }

  const execRes = await executeOperations(operations, {
    roots: [srcRootFs, dstRootFs],
    caseSensitive,
    locked: false,
    registry: ctx.registry,
    signal: ctx.signal,
    trashMode: "local",
    batchLabel: `recipe:${recipe.name}:${step.id}`,
  });

  if (execRes.cancelled) {
    throw new RecipeExecutionError("ECANCELED", "cancelled", `Step "${step.id}" was cancelled.`);
  }

  const summary = {
    planned: operations.length,
    done: execRes.summary.done,
    skipped: execRes.summary.skipped,
    failed: execRes.summary.failed,
    conflicts: plan.conflicts.length,
    bytesTransferred: execRes.summary.bytesTransferred,
    dryRun: false,
  };

  return {
    summary,
    data: {
      direction,
      planned: operations.length,
      operations: execRes.results.map((r) => ({
        kind: r.operation.kind,
        status: r.status,
        from: "from" in r.operation ? r.operation.from : "",
        to: "to" in r.operation ? r.operation.to : "",
        ...(r.error ? { error: r.error.message } : {}),
      })),
    },
    warnings,
  };
}

async function executeDeleteStep(
  step: DeleteStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  compareSnapshots: ReadonlyMap<string, InternalCompareSnapshot>,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
}> {
  const sourceSnap = step.from ? compareSnapshots.get(step.from) : undefined;
  let targetRootFs: FsPath;
  let caseSensitive: boolean;

  if (step.side === "left") {
    const raw = step.left ? evalText(step.left) : sourceSnap?.leftRaw ?? (recipe.defaults?.left ? evalText(recipe.defaults.left) : "");
    if (!raw) throw new RecipeExecutionError("ERR_USAGE", "usage", `Delete step "${step.id}" missing left root.`);
    const reg = await ctx.pathResolver.resolveInput(raw, "dir");
    targetRootFs = reg.fsPath;
    caseSensitive = reg.caseSensitive;
  } else {
    const raw = step.right ? evalText(step.right) : sourceSnap?.rightRaw ?? (recipe.defaults?.right ? evalText(recipe.defaults.right) : "");
    if (!raw) throw new RecipeExecutionError("ERR_USAGE", "usage", `Delete step "${step.id}" missing right root.`);
    const reg = await ctx.pathResolver.resolveInput(raw, "dir");
    targetRootFs = reg.fsPath;
    caseSensitive = reg.caseSensitive;
  }

  let relPaths: string[] = [];
  if (step.paths && step.paths.length > 0) {
    relPaths = step.paths;
  } else if (sourceSnap?.folderEntries) {
    relPaths = collectLeafEntries(sourceSnap.folderEntries)
      .filter((e) => (step.side === "left" ? e.status !== "right_only" : e.status !== "left_only"))
      .map((e) => (step.side === "left" ? e.left_path ?? e.relative_path : e.right_path ?? e.relative_path));
  }

  const toTrash = step.toTrash !== false;
  const operations: FolderOperation[] = relPaths.map((p) => ({
    kind: "delete",
    path: joinFsPath(targetRootFs, p),
    recursive: false,
    toTrash,
  }));

  const plan = await planOperations(operations, {
    roots: [targetRootFs],
    caseSensitive,
    locked: false,
    registry: ctx.registry,
    signal: ctx.signal,
  });
  if (plan.errors.length > 0) {
    throw new RecipeExecutionError("ERR_PLAN_FAILED", "io", plan.errors.join("; "));
  }

  if (stepDryRun || operations.length === 0) {
    return {
      summary: {
        planned: operations.length,
        done: 0,
        skipped: 0,
        failed: 0,
        toTrash,
        dryRun: stepDryRun,
      },
      data: {
        side: step.side,
        planned: operations.length,
        operations: operations.map((op) => ({
          kind: op.kind,
          path: "path" in op ? op.path : "",
          toTrash,
        })),
      },
      warnings: plan.warnings,
    };
  }

  const execRes = await executeOperations(operations, {
    roots: [targetRootFs],
    caseSensitive,
    locked: false,
    registry: ctx.registry,
    signal: ctx.signal,
    trashMode: "local",
    confirmPermanentDelete: !toTrash && Boolean(step.confirmPermanent) && Boolean(ctx.confirmDestructive),
    batchLabel: `recipe:${recipe.name}:${step.id}`,
  });

  if (execRes.cancelled) {
    throw new RecipeExecutionError("ECANCELED", "cancelled", `Delete step "${step.id}" was cancelled.`);
  }

  return {
    summary: {
      planned: operations.length,
      done: execRes.summary.done,
      skipped: execRes.summary.skipped,
      failed: execRes.summary.failed,
      toTrash,
      dryRun: false,
    },
    data: {
      side: step.side,
      planned: operations.length,
      operations: execRes.results.map((r) => ({
        kind: r.operation.kind,
        status: r.status,
        path: "path" in r.operation ? r.operation.path : "",
        ...(r.trashPath ? { trashPath: r.trashPath } : {}),
        ...(r.error ? { error: r.error.message } : {}),
      })),
    },
    warnings: plan.warnings,
  };
}

async function executeSyncStep(
  step: SyncStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  resolveRules: (r?: Partial<ComparisonRules>) => ComparisonRules,
  compareSnapshots: ReadonlyMap<string, InternalCompareSnapshot>,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
}> {
  const pair = await resolvePairRoots(step, recipe, evalText, compareSnapshots, ctx);
  const folderOpts: FolderCompareOptions = {
    compare_contents: true,
    content: "binary",
    criteria: DEFAULT_FOLDER_CRITERIA,
    rules: resolveRules(),
    include_hidden: false,
    include_subfolders: recipe.defaults?.recursive ?? true,
    file_filter: "",
    exclude_filter: [...(recipe.defaults?.ignore ?? []), ...(recipe.defaults?.exclude ?? [])].join(";"),
    respect_case: pair.caseSensitive,
    respect_gitignore: true,
  };

  const entries =
    pair.sourceSnap?.folderEntries ??
    (await compareFolders(pair.leftFsPath, pair.rightFsPath, folderOpts, {
      registry: ctx.registry,
      signal: ctx.signal,
      bypassCache: true,
    })).entries;

  const leaves = collectLeafEntries(entries);
  const toTrash = step.deleteToTrash !== false;
  const operations: FolderOperation[] = [];
  const planItems: Array<{ action: string; relativePath: string; status: string }> = [];
  let plannedCopy = 0;
  let plannedDelete = 0;
  let conflicts = 0;

  for (const entry of leaves) {
    const override = step.overrides?.[entry.relative_path];
    const action = override ?? classifySyncEntry(entry, step.preset);
    if (action === "skip") continue;

    planItems.push({ action, relativePath: entry.relative_path, status: entry.status });
    const leftPath = joinFsPath(pair.leftFsPath, entry.left_path ?? entry.relative_path);
    const rightPath = joinFsPath(pair.rightFsPath, entry.right_path ?? entry.relative_path);

    if (action === "copy-lr") {
      plannedCopy += 1;
      operations.push({
        kind: "copy",
        from: leftPath,
        to: joinFsPath(pair.rightFsPath, entry.relative_path),
        overwrite: "replace",
      });
    } else if (action === "copy-rl") {
      plannedCopy += 1;
      operations.push({
        kind: "copy",
        from: rightPath,
        to: joinFsPath(pair.leftFsPath, entry.relative_path),
        overwrite: "replace",
      });
    } else if (action === "delete-right") {
      plannedDelete += 1;
      operations.push({
        kind: "delete",
        path: rightPath,
        recursive: false,
        toTrash,
      });
    } else if (action === "delete-left") {
      plannedDelete += 1;
      operations.push({
        kind: "delete",
        path: leftPath,
        recursive: false,
        toTrash,
      });
    } else if (action === "conflict") {
      conflicts += 1;
    }
  }

  const warnings: string[] = [];
  const shouldExecute = Boolean(step.execute) && !stepDryRun;

  let done = 0;
  let failed = 0;
  let bytesTransferred = 0;

  if (shouldExecute && operations.length > 0) {
    const execRes = await executeOperations(operations, {
      roots: [pair.leftFsPath, pair.rightFsPath],
      caseSensitive: pair.caseSensitive,
      locked: false,
      registry: ctx.registry,
      signal: ctx.signal,
      trashMode: "local",
      confirmPermanentDelete: !toTrash && Boolean(step.confirmPermanent) && Boolean(ctx.confirmDestructive),
      batchLabel: `recipe:${recipe.name}:${step.id}`,
    });
    if (execRes.cancelled) {
      throw new RecipeExecutionError("ECANCELED", "cancelled", `Sync step "${step.id}" was cancelled.`);
    }
    done = execRes.summary.done;
    failed = execRes.summary.failed;
    bytesTransferred = execRes.summary.bytesTransferred;
  }

  let verifyDrift = 0;
  if (shouldExecute && step.verify && failed === 0) {
    const postScan = await compareFolders(pair.leftFsPath, pair.rightFsPath, folderOpts, {
      registry: ctx.registry,
      signal: ctx.signal,
      bypassCache: true,
    });
    for (const entry of collectLeafEntries(postScan.entries)) {
      const action = classifySyncEntry(entry, step.preset);
      if (action !== "skip" && action !== "conflict") verifyDrift += 1;
    }
    if (verifyDrift > 0) {
      warnings.push(`Post-sync verification detected ${verifyDrift} remaining difference(s).`);
    }
  }

  return {
    summary: {
      plannedCopy,
      plannedDelete,
      conflicts,
      executed: shouldExecute,
      done,
      failed,
      bytesTransferred,
      verifyDrift,
    },
    data: {
      preset: step.preset,
      executed: shouldExecute,
      plan: planItems,
      operations: planItems,
      verifyDrift,
    },
    warnings,
  };
}

async function executeMergeStep(
  step: MergeStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  resolveRules: (r?: Partial<ComparisonRules>) => ComparisonRules,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
}> {
  const leftRaw = evalText(step.left ?? recipe.defaults?.left ?? "");
  const baseRaw = evalText(step.base ?? recipe.defaults?.base ?? "");
  const rightRaw = evalText(step.right ?? recipe.defaults?.right ?? "");
  const [leftReg, baseReg, rightReg] = await Promise.all([
    ctx.pathResolver.resolveInput(leftRaw, "file"),
    ctx.pathResolver.resolveInput(baseRaw, "file"),
    ctx.pathResolver.resolveInput(rightRaw, "file"),
  ]);

  const handle = startMerge3Job({
    leftKey: leftReg.fsPath,
    baseKey: baseReg.fsPath,
    rightKey: rightReg.fsPath,
    rules: resolveRules(step.rules),
    timeoutMs: ctx.timeoutMs,
    manager: ctx.jobManager,
    registry: ctx.registry,
    bypassCache: true,
    inline: true,
  });
  const onAbort = () => handle.cancel();
  ctx.signal.addEventListener("abort", onAbort, { once: true });
  let mergeResult: MergeResult;
  try {
    mergeResult = await handle.promise;
  } finally {
    ctx.signal.removeEventListener("abort", onAbort);
  }

  const warnings: string[] = [];
  if (mergeResult.degraded) {
    warnings.push("Three-way merge timed out and fell back to coarse prefix/suffix diff.");
  }

  const finalSegments: MergeSegment[] = mergeResult.segments.map((seg) => {
    if (!seg.resolved && step.favor) {
      return { ...seg, resolved: true, output: resolveSegment(seg, step.favor) };
    }
    return seg;
  });

  const unresolved = finalSegments.filter((s) => !s.resolved).length;
  const stable = finalSegments.filter((s) => s.change_type === "stable").length;
  const resolved = finalSegments.filter((s) => s.change_type !== "stable" && s.resolved).length;
  const conflictPolicy = step.conflicts ?? "fail";

  if (unresolved > 0 && conflictPolicy === "fail" && !stepDryRun) {
    throw new RecipeExecutionError(
      "ERR_MERGE_CONFLICT",
      "conflict",
      `Merge step "${step.id}" has ${unresolved} unresolved conflict(s).`
    );
  }

  let wroteOutput = false;
  let outputDisplay: string | null = null;

  if (step.output) {
    const outputRaw = evalText(step.output);
    outputDisplay = outputRaw;
    if (!stepDryRun && (unresolved === 0 || conflictPolicy === "markers")) {
      const outputLines: string[] = [];
      for (const seg of finalSegments) {
        if (seg.resolved) {
          outputLines.push(...seg.output);
        } else {
          outputLines.push(
            ...formatConflictMarkers(seg, {
              left: leftReg.displayPath,
              base: baseReg.displayPath,
              right: rightReg.displayPath,
              includeBase: true,
            })
          );
        }
      }
      const baseBytes = await readPathBytes(baseReg.fsPath, { signal: ctx.signal }, ctx.registry);
      const encoding = detectMergeEncoding(baseBytes);
      const decodedRaw = new TextDecoder("utf-8", { fatal: false }).decode(baseBytes);
      const eol = detectMergeLineEnding(decodedRaw);
      const joined =
        outputLines.join("\n") +
        (mergeResult.trailing_newline && outputLines.length > 0 ? "\n" : "");
      const encoded = encodeTextWithEncoding(applyLineEndings(joined, eol), encoding);
      const outReg = await ctx.pathResolver.resolveOutput(outputRaw);
      const { provider, path: target } = ctx.registry.resolve(outReg.fsPath);
      if (!provider.write) {
        throw new RecipeExecutionError("EPERM", "io", `Output provider "${provider.label}" is read-only.`);
      }
      await provider.write(target, encoded, { signal: ctx.signal });
      wroteOutput = true;
    } else if (unresolved > 0 && conflictPolicy === "skip") {
      warnings.push(`Merge skipped writing "${outputRaw}" due to ${unresolved} unresolved conflict(s).`);
    }
  }

  return {
    summary: {
      equal: stable,
      different: resolved,
      conflicts: unresolved,
      wroteOutput,
      errors: 0,
    },
    data: {
      outputPath: outputDisplay,
      wroteOutput,
      degraded: Boolean(mergeResult.degraded),
    },
    warnings,
  };
}

async function executeSnapshotStep(
  step: SnapshotStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  maxEntries: number,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
  drifted: boolean;
}> {
  const rootRaw = evalText(step.root ?? recipe.defaults?.left ?? "");
  const rootReg = await ctx.pathResolver.resolveInput(rootRaw, "dir");

  if (step.operation === "create") {
    const outRaw = evalText(step.output ?? "");
    if (stepDryRun) {
      const cap = await captureSnapshotBlob(rootReg.fsPath, {
        includeCrc32: Boolean(step.crc32),
        followSymlinks: Boolean(step.followSymlinks),
        includeEmptyDirs: Boolean(step.emptyDirs),
        includeHidden: step.includeHidden ?? true,
        tool: "twincraft-recipe",
        registry: ctx.registry,
        signal: ctx.signal,
      });
      return {
        summary: { ...cap.summary, dryRun: true },
        data: { operation: "create", outputPath: outRaw, summary: cap.summary },
        warnings: [],
        drifted: false,
      };
    }

    const outReg = await ctx.pathResolver.resolveOutput(outRaw);
    const saved = await saveSnapshotToPath(rootReg.fsPath, outReg.fsPath, {
      includeCrc32: Boolean(step.crc32),
      followSymlinks: Boolean(step.followSymlinks),
      includeEmptyDirs: Boolean(step.emptyDirs),
      includeHidden: step.includeHidden ?? true,
      tool: "twincraft-recipe",
      locked: false,
      registry: ctx.registry,
      signal: ctx.signal,
    });
    return {
      summary: { ...saved.summary, dryRun: false },
      data: {
        operation: "create",
        outputPath: outReg.displayPath,
        summary: saved.summary,
      },
      warnings: [],
      drifted: false,
    };
  }

  const snapRaw = evalText(step.snapshot ?? "");
  const snapReg = await ctx.pathResolver.resolveInput(snapRaw, "file");
  const reader = await openSnapshotFromPath(snapReg.fsPath, {
    registry: ctx.registry,
    signal: ctx.signal,
  });
  const verifyContent = step.crc32 !== undefined ? step.crc32 : Boolean(reader.header.options.includeCrc32);
  const verified = await verifySnapshot(reader, rootReg.fsPath, {
    verifyContent,
    followSymlinks: step.followSymlinks,
    includeEmptyDirs: step.emptyDirs,
    includeHidden: step.includeHidden,
    maxCollectedDiffs: maxEntries,
    failOnDifference: true,
    registry: ctx.registry,
    signal: ctx.signal,
  });
  const warnings: string[] = [];
  if (step.crc32 && !reader.header.options.includeCrc32) {
    warnings.push("Snapshot was created without CRC-32 digests; verification used metadata only.");
  }
  const summary = {
    equal: verified.summary.unchanged,
    different:
      verified.summary.modified +
      verified.summary.metadataChanged +
      verified.summary.typeChanged,
    added: verified.summary.added,
    removed: verified.summary.deleted,
    errors: verified.summary.errors,
    drifted: verified.drifted,
  };
  return {
    summary,
    data: {
      operation: "verify",
      drifted: verified.drifted,
      ok: verified.ok,
      summary: verified.summary,
      diffs: verified.diffs,
    },
    warnings,
    drifted: verified.drifted,
  };
}

async function executePatchStep(
  step: PatchStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  maxEntries: number,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
}> {
  const patchRaw = evalText(step.patchFile);
  const rootRaw = evalText(step.root ?? recipe.defaults?.left ?? "");
  const [patchReg, rootReg] = await Promise.all([
    ctx.pathResolver.resolveInput(patchRaw, "file"),
    ctx.pathResolver.resolveInput(rootRaw, "dir"),
  ]);

  const patchText = await readPathText(patchReg.fsPath, { signal: ctx.signal }, ctx.registry);
  const patchSet = parsePatch(patchText);
  const allDiags = [...patchSet.errors, ...patchSet.files.flatMap((f) => f.errors)];
  const errDiags = allDiags.filter((d) => d.severity === "error");
  if (patchSet.files.length === 0 || errDiags.length > 0) {
    throw new RecipeExecutionError(
      "ERR_INVALID_PATCH",
      "parse",
      errDiags[0]?.message ?? "Invalid patch file."
    );
  }

  const strip = step.strip !== undefined ? step.strip : defaultStrip(patchSet);
  const plan = await planPatchApply(
    patchSet,
    rootReg.fsPath,
    {
      strip,
      offset: step.offset,
      fuzzWhitespace: Boolean(step.fuzz),
      reverse: Boolean(step.reverse),
      keepGoing: step.keepGoing !== false,
      applyRenames: Boolean(step.applyRenames),
      signal: ctx.signal,
    },
    ctx.registry
  );

  const secErr = plan.files.find((f) => f.status === "security-error");
  if (secErr) {
    throw new RecipeExecutionError(
      "EACCES",
      "security",
      secErr.error || "Patch target escapes authorized root."
    );
  }

  const commitSummary = stepDryRun
    ? null
    : await commitPatchPlan(
        plan,
        {
          locked: false,
          confirmCreate: true,
          confirmDelete: true,
          signal: ctx.signal,
        },
        ctx.registry
      );

  const hunksApplied = commitSummary ? commitSummary.stats.hunksApplied : plan.stats.hunksApplied;
  const hunksRejected = commitSummary ? commitSummary.stats.hunksRejected : plan.stats.hunksRejected;
  const hunksAlreadyApplied = commitSummary
    ? commitSummary.stats.hunksAlreadyApplied
    : plan.stats.hunksAlreadyApplied;

  const files = plan.files.slice(0, maxEntries).map((f) => ({
    action: f.action,
    status: f.status,
    path: f.resolvedPath ?? f.file.newPath ?? f.file.oldPath,
    hunksApplied: f.applyResult?.stats.applied ?? 0,
    hunksRejected: f.applyResult?.stats.rejected ?? 0,
  }));

  return {
    summary: {
      equal: hunksAlreadyApplied,
      different: hunksApplied,
      rejected: hunksRejected,
      errors: plan.stats.errors + plan.stats.rejected,
      dryRun: stepDryRun,
    },
    data: {
      strip,
      files,
      rejects: plan.combinedRejects?.text ?? null,
    },
    warnings: hunksRejected > 0 ? [`${hunksRejected} hunk(s) were rejected.`] : [],
  };
}

async function executeReportStep(
  step: ReportStep,
  recipe: Recipe,
  stepDryRun: boolean,
  evalText: (s: string) => string,
  resolveRules: (r?: Partial<ComparisonRules>) => ComparisonRules,
  maxEntries: number,
  compareSnapshots: ReadonlyMap<string, InternalCompareSnapshot>,
  ctx: RunContext
): Promise<{
  summary: Record<string, unknown>;
  data: Record<string, unknown>;
  warnings: string[];
}> {
  const outputRaw = step.output ? evalText(step.output) : undefined;
  const format: ReportFormat = step.format ?? inferReportFormatFromPath(outputRaw);
  const include: ReportInclude = step.include ?? "all";
  const context = step.context ?? 3;

  let snap = step.from ? compareSnapshots.get(step.from) : undefined;
  const warnings: string[] = [];

  if (!snap) {
    const cmpOut = await executeCompareStep(
      {
        id: `${step.id}:compare`,
        action: "compare",
        left: step.left,
        right: step.right,
      },
      recipe,
      evalText,
      resolveRules,
      maxEntries,
      ctx
    );
    snap = cmpOut.snapshot;
    warnings.push(...cmpOut.warnings);
  }

  const payload = buildComparisonReportPayload(
    snap.reportData,
    { left: snap.leftRaw, right: snap.rightRaw },
    include,
    context,
    maxEntries
  );
  const rendered = renderComparisonReportText(format, payload);

  let outputPath: string | null = null;
  if (outputRaw) {
    if (!stepDryRun) {
      const outReg = await ctx.pathResolver.resolveOutput(outputRaw);
      const { provider, path: target } = ctx.registry.resolve(outReg.fsPath);
      if (!provider.write) {
        throw new RecipeExecutionError("EPERM", "io", `Output provider "${provider.label}" is read-only.`);
      }
      await provider.write(target, new TextEncoder().encode(rendered), { signal: ctx.signal });
      outputPath = outReg.displayPath;
    } else {
      outputPath = outputRaw;
    }
  }

  return {
    summary: { ...payload.summary, dryRun: stepDryRun },
    data: {
      format,
      include,
      outputPath,
      summary: payload.summary,
      content: rendered,
    },
    warnings,
  };
}

/**
 * Helper to create a `RecipePathResolver` directly over an already-registered
 * `ProviderRegistry` (used by Browser/Electron UI and `MemoryProvider` tests).
 */
export function createProviderPathResolver(registry: ProviderRegistry): RecipePathResolver {
  return {
    async resolveInput(rawPath, expectedKind) {
      const { provider, path: canonical } = registry.resolve(rawPath);
      const st = await provider.stat(canonical);
      const kind: "file" | "dir" = st.kind === "dir" ? "dir" : "file";
      if (expectedKind && expectedKind !== kind) {
        throw new FsError(
          kind === "dir" ? "EISDIR" : "ENOTDIR",
          `Expected a ${expectedKind} for "${rawPath}".`,
          { path: rawPath }
        );
      }
      return {
        fsPath: canonical,
        displayPath: rawPath,
        kind,
        caseSensitive: true,
      };
    },
    async resolveOutput(rawPath) {
      const { path: canonical } = registry.resolve(rawPath);
      return {
        fsPath: canonical,
        displayPath: rawPath,
        parentRootFsPath: canonical,
        caseSensitive: true,
      };
    },
  };
}
