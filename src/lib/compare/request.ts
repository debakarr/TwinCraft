import { DEFAULT_RULES, mergeRules, type ComparisonRules } from "@/lib/compare/rules";
import { displayName as storedDisplayName, isDeadKey, isStoredKey } from "@/lib/fileStore";
import {
  getFormat,
  isBinarySample,
  listFormats,
  resolveFormat,
  type FileFormat,
  type FormatOverride,
} from "@/lib/formats";
import {
  FsError,
  basenameFsPath,
  fsRegistry,
  isFsError,
  isProviderPath,
  joinFsPath,
  parentFsPath,
  parseFsPath,
  readPathSample,
  statPath,
  type FsStat,
  type ProviderRegistry,
} from "@/lib/fs";
import { t } from "@/lib/settings/i18n";
import {
  createSession,
  getView,
  inferInputKind,
  makeSessionInput,
  resolveView,
  type InputSlot,
  type SessionDescriptor,
  type SessionInput,
  type ViewKind,
} from "@/lib/views";

export type CompareMode = "files" | "folders" | "merge";
export type CompareSlot = "left" | "right" | "base";
export type OpenTarget = "current" | "tab" | "window";

export type InputRef =
  | { kind: "path"; path: string; provider?: string }
  | { kind: "stored"; key: string; displayName: string }
  | { kind: "sample"; sampleId: string };

export interface CompareRequest {
  mode: CompareMode;
  left: InputRef | null;
  right: InputRef | null;
  base?: InputRef | null;
  /** Optional per-session overrides; defaults come from #1/#30. */
  formatId?: string;
  viewOverride?: ViewKind;
  encoding?: string;
  rules?: Partial<ComparisonRules>;
  openIn?: OpenTarget;
  /** Explicit user override to open an unsupported text-like file as plain text. */
  overrideUnsupportedAsText?: boolean;
}

export type ValidationCode =
  | "required"
  | "not-found"
  | "unreadable"
  | "wrong-kind"
  | "same-path"
  | "base-equals-side"
  | "merge-needs-base"
  | "unsupported"
  | "permission"
  | "cycle";

export type ValidationSeverity = "error" | "warning";

export interface ValidationIssue {
  slot: CompareSlot;
  code: ValidationCode;
  severity: ValidationSeverity;
  messageKey: string;
  values?: Record<string, string | number | boolean>;
}

export interface SlotDetection {
  slot: CompareSlot;
  path: string;
  canonicalPath: string;
  displayName: string;
  provider: string;
  kind: "file" | "folder" | "unknown";
  size: number | null;
  format: FileFormat | null;
  view: ViewKind | null;
  badgeLabel: string;
  likelyText: boolean;
  hasNulBytes: boolean;
  sampleBytesRead: number;
  deadStoredKey?: boolean;
}

export interface CompareValidationResult {
  valid: boolean;
  issues: ValidationIssue[];
  blockingIssues: ValidationIssue[];
  warningIssues: ValidationIssue[];
  slots: Partial<Record<CompareSlot, SlotDetection>>;
  resolvedView: ViewKind | null;
  resolvedFormat: FileFormat | null;
}

export interface SampleDefinition {
  id: string;
  label: string;
  description: string;
  mode: CompareMode;
  leftPath: string;
  rightPath: string;
  basePath?: string;
}

/** Maximum header bytes read for validation and format sniffing (8 KiB). */
export const VALIDATION_HEADER_BYTES = 8192;

export const COMPARE_DEFAULT_MESSAGES: Readonly<Record<string, string>> = {
  "compare.validation.required.file": "Choose a file for the {slot} side.",
  "compare.validation.required.folder": "Choose a folder for the {slot} side.",
  "compare.validation.mergeNeedsBase": "Choose a base file for three-way merge.",
  "compare.validation.notFound": "Path \"{name}\" could not be found.",
  "compare.validation.deadStoredKey": "\"{name}\" is from a previous session and must be picked again.",
  "compare.validation.unreadable": "Cannot read \"{name}\": {reason}",
  "compare.validation.invalidPath": "Path contains invalid control characters.",
  "compare.validation.wrongKind.expectFile": "Choose a file for the {slot} side (\"{name}\" is a folder).",
  "compare.validation.wrongKind.expectFolder": "Choose a folder for the {slot} side (\"{name}\" is a file).",
  "compare.validation.samePath.file": "Left and right point to the same file.",
  "compare.validation.samePath.folder": "Cannot compare a folder with itself. Choose two different folders.",
  "compare.validation.baseEqualsSide": "Base matches the {slot} side.",
  "compare.validation.unsupported.text": "This file type is not supported yet. Compare as text?",
  "compare.validation.unsupported.binary": "This file type is not supported in this mode and contains binary data.",
  "compare.validation.permission": "Permission denied reading \"{name}\". Choose another file or grant access.",
  "compare.validation.cycle": "Too many symbolic links encountered while resolving \"{name}\".",
  "compare.modeSwitch.cleared": "Cleared {count} incompatible path(s) when switching to {mode}.",
  "compare.error.changedBeforeOpen": "Input changed or became unavailable before opening. Review highlighted fields.",
  "compare.action.compareAsTextRisk": "Compare as text (may display garbled characters if not plain text)",
  "compare.action.compareFoldersInstead": "Compare folders instead",
  "compare.action.pickAgain": "Pick this file again",
  "compare.action.chooseAnother": "Choose another file",
};

/** Resolve a localized compare message with template interpolation. */
export function formatCompareMessage(
  messageKey: string,
  values?: Record<string, string | number | boolean>
): string {
  const stringParams: Record<string, string | number> | undefined = values
    ? Object.fromEntries(
        Object.entries(values).map(([k, v]) => [k, typeof v === "boolean" ? String(v) : v])
      )
    : undefined;
  const fallback = COMPARE_DEFAULT_MESSAGES[messageKey] ?? messageKey;
  return t(messageKey, fallback, stringParams);
}

/** Extract the raw path/key string from an InputRef. */
export function inputRefToPath(ref: InputRef | null | undefined): string {
  if (!ref) return "";
  switch (ref.kind) {
    case "path":
      return ref.path;
    case "stored":
      return ref.key;
    case "sample":
      return `sample://${ref.sampleId}`;
  }
}

/** Convert a raw path string into an InputRef. */
export function pathToInputRef(rawPath: string | null | undefined, customDisplayName?: string): InputRef | null {
  if (!rawPath) return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("sample://")) {
    return { kind: "sample", sampleId: trimmed.slice("sample://".length) };
  }
  if (isStoredKey(trimmed)) {
    return {
      kind: "stored",
      key: trimmed,
      displayName: customDisplayName || storedDisplayName(trimmed),
    };
  }
  if (isProviderPath(trimmed)) {
    try {
      const parsed = parseFsPath(trimmed);
      return { kind: "path", path: trimmed, provider: parsed.providerId };
    } catch {
      return { kind: "path", path: trimmed };
    }
  }
  return { kind: "path", path: trimmed };
}

/** Human-readable display label for an InputRef. */
export function inputRefDisplayName(ref: InputRef | null | undefined): string {
  if (!ref) return "";
  switch (ref.kind) {
    case "stored":
      return ref.displayName || storedDisplayName(ref.key);
    case "sample":
      return ref.sampleId;
    case "path": {
      if (isProviderPath(ref.path)) {
        try {
          return basenameFsPath(ref.path) || ref.path;
        } catch {
          return ref.path;
        }
      }
      const norm = ref.path.replace(/\\/g, "/").replace(/\/+$/, "");
      const idx = norm.lastIndexOf("/");
      return idx >= 0 ? norm.slice(idx + 1) || norm : norm;
    }
  }
}

/** Extract provider scheme name from a raw path. */
export function providerOfPath(rawPath: string): string {
  if (!rawPath) return "none";
  if (isProviderPath(rawPath)) {
    try {
      return parseFsPath(rawPath).providerId;
    } catch {
      // fall through
    }
  }
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(rawPath);
  if (m) return m[1].toLowerCase();
  return "local";
}

/**
 * Normalize a path into a canonical key for equality checks (same-path, dedupe).
 * Never mutates provider authority boundaries.
 */
export function normalizeComparablePath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return "";
  if (isProviderPath(trimmed)) {
    try {
      const { providerId, inner } = parseFsPath(trimmed);
      return `${providerId}://${inner}`;
    } catch {
      return trimmed;
    }
  }
  const unified = trimmed.replace(/\\/g, "/");
  // Strip trailing slashes except root "/" or drive root "C:/".
  if (unified.length > 1 && !/^[a-zA-Z]:\/$/.test(unified)) {
    return unified.replace(/\/+$/, "");
  }
  return unified;
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function expectedKindForMode(mode: CompareMode): "file" | "folder" {
  return mode === "folders" ? "folder" : "file";
}

export function slotsForMode(mode: CompareMode): readonly CompareSlot[] {
  return mode === "merge" ? (["left", "base", "right"] as const) : (["left", "right"] as const);
}

export function modeToDefaultView(mode: CompareMode): ViewKind {
  switch (mode) {
    case "folders":
      return "folder";
    case "merge":
      return "merge";
    case "files":
      return "text";
  }
}

export function viewToCompareMode(view: ViewKind): CompareMode {
  if (view === "folder" || view === "folder-merge" || view === "sync") return "folders";
  if (view === "merge") return "merge";
  return "files";
}

function buildBadgeLabel(kind: "file" | "folder" | "unknown", format: FileFormat | null): string {
  if (kind === "folder") return "Folder";
  if (!format) return "Unknown · binary";
  const viewLabel = format.view === "hex" ? "binary" : format.view;
  if (format.id === "hex.binary") return "Unknown · binary";
  return `${format.label} · ${viewLabel}`;
}

function inferKindSync(ref: InputRef | null): "file" | "folder" | "unknown" {
  if (!ref) return "unknown";
  const raw = inputRefToPath(ref);
  if (!raw) return "unknown";
  const inferred = inferInputKind({
    slot: "left",
    path: raw,
    displayName: inputRefDisplayName(ref),
  });
  return inferred ?? "unknown";
}

function getSlotRef(req: CompareRequest, slot: CompareSlot): InputRef | null {
  if (slot === "left") return req.left ?? null;
  if (slot === "right") return req.right ?? null;
  return req.base ?? null;
}

/**
 * Pure, synchronous validation for required slots, merge base requirement,
 * control characters, obvious kind mismatches, and duplicate paths.
 */
export function validateCompareRequestSync(request: CompareRequest): CompareValidationResult {
  const issues: ValidationIssue[] = [];
  const slots: Partial<Record<CompareSlot, SlotDetection>> = {};
  const expectedKind = expectedKindForMode(request.mode);
  const activeSlots = slotsForMode(request.mode);

  const canonicals: Partial<Record<CompareSlot, string>> = {};

  for (const slot of activeSlots) {
    const ref = getSlotRef(request, slot);
    const raw = inputRefToPath(ref).trim();

    if (!ref || !raw) {
      if (slot === "base" && request.mode === "merge") {
        issues.push({
          slot: "base",
          code: "merge-needs-base",
          severity: "error",
          messageKey: "compare.validation.mergeNeedsBase",
        });
      } else {
        issues.push({
          slot,
          code: "required",
          severity: "error",
          messageKey:
            expectedKind === "folder"
              ? "compare.validation.required.folder"
              : "compare.validation.required.file",
          values: { slot },
        });
      }
      continue;
    }

    if (hasControlChars(raw)) {
      issues.push({
        slot,
        code: "unreadable",
        severity: "error",
        messageKey: "compare.validation.invalidPath",
      });
      continue;
    }

    const name = inputRefDisplayName(ref);
    const canonical = normalizeComparablePath(raw);
    canonicals[slot] = canonical;
    const syncKind = inferKindSync(ref);

    if (syncKind !== "unknown" && syncKind !== expectedKind) {
      issues.push({
        slot,
        code: "wrong-kind",
        severity: "error",
        messageKey:
          expectedKind === "folder"
            ? "compare.validation.wrongKind.expectFolder"
            : "compare.validation.wrongKind.expectFile",
        values: { slot, name },
      });
    }

    const override: FormatOverride | undefined = request.formatId
      ? { formatId: request.formatId }
      : undefined;
    const format =
      syncKind === "folder" || expectedKind === "folder"
        ? null
        : resolveFormat({ path: name || raw, override });

    slots[slot] = {
      slot,
      path: raw,
      canonicalPath: canonical,
      displayName: name,
      provider: providerOfPath(raw),
      kind: syncKind,
      size: null,
      format,
      view: syncKind === "folder" ? "folder" : format?.view ?? null,
      badgeLabel: buildBadgeLabel(syncKind === "unknown" && expectedKind === "folder" ? "folder" : syncKind, format),
      likelyText: format ? format.view !== "hex" && format.view !== "picture" && format.view !== "archive" : false,
      hasNulBytes: false,
      sampleBytesRead: 0,
    };
  }

  // Same-path checks
  if (canonicals.left && canonicals.right && canonicals.left === canonicals.right) {
    issues.push({
      slot: "right",
      code: "same-path",
      severity: request.mode === "folders" ? "error" : "warning",
      messageKey:
        request.mode === "folders"
          ? "compare.validation.samePath.folder"
          : "compare.validation.samePath.file",
    });
  }

  if (request.mode === "merge" && canonicals.base) {
    if (canonicals.left && canonicals.base === canonicals.left) {
      issues.push({
        slot: "base",
        code: "base-equals-side",
        severity: "warning",
        messageKey: "compare.validation.baseEqualsSide",
        values: { slot: "left" },
      });
    } else if (canonicals.right && canonicals.base === canonicals.right) {
      issues.push({
        slot: "base",
        code: "base-equals-side",
        severity: "warning",
        messageKey: "compare.validation.baseEqualsSide",
        values: { slot: "right" },
      });
    }
  }

  const blockingIssues = issues.filter((i) => i.severity === "error");
  const warningIssues = issues.filter((i) => i.severity === "warning");

  const resolvedFormat = pickResolvedFormat(request, slots);
  const resolvedView = computeResolvedView(request, slots, resolvedFormat);

  return {
    valid: blockingIssues.length === 0,
    issues,
    blockingIssues,
    warningIssues,
    slots,
    resolvedView,
    resolvedFormat,
  };
}

function pickResolvedFormat(
  request: CompareRequest,
  slots: Partial<Record<CompareSlot, SlotDetection>>
): FileFormat | null {
  if (request.mode === "folders") return null;
  if (request.overrideUnsupportedAsText) {
    return getFormat("text.plain") ?? null;
  }
  if (request.formatId) {
    const explicit = getFormat(request.formatId);
    if (explicit) return explicit;
  }
  const detected: FileFormat[] = [];
  for (const slot of slotsForMode(request.mode)) {
    const f = slots[slot]?.format;
    if (f) detected.push(f);
  }
  if (detected.length === 0) return null;
  const binary = detected.find((f) => f.id === "hex.binary" || f.view === "hex");
  if (binary) return binary;
  const specific = detected.find((f) => f.id !== "text.plain");
  return specific ?? detected[0];
}

function computeResolvedView(
  request: CompareRequest,
  slots: Partial<Record<CompareSlot, SlotDetection>>,
  resolvedFormat: FileFormat | null
): ViewKind | null {
  if (request.mode === "folders") return "folder";
  if (request.mode === "merge") return "merge";
  if (request.overrideUnsupportedAsText) return "text";
  if (request.viewOverride) return request.viewOverride;
  if (resolvedFormat) {
    const viewDef = getView(resolvedFormat.view);
    if (viewDef) return viewDef.kind;
  }
  const leftView = slots.left?.view;
  if (leftView && getView(leftView)) return leftView;
  const rightView = slots.right?.view;
  if (rightView && getView(rightView)) return rightView;
  return "text";
}

/** Check if a file extension / format indicates an unsupported format or disabled view. */
const KNOWN_UNSUPPORTED_EXTENSIONS = new Set([
  ".exe", ".dll", ".so", ".dylib", ".dmg", ".iso", ".bin", ".dat",
  ".mp3", ".mp4", ".mov", ".avi", ".mkv", ".wav", ".flac", ".ogg",
  ".wasm", ".class", ".pyc", ".o", ".a", ".obj", ".sqlite", ".db",
  ".ttf", ".otf", ".woff", ".woff2", ".psd", ".ai", ".fig",
  ".7z", ".rar",
]);

function hasUnsupportedExtension(name: string): boolean {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return false;
  return KNOWN_UNSUPPORTED_EXTENSIONS.has(lower.slice(dot));
}

function mapFsErrorToValidation(
  slot: CompareSlot,
  err: unknown,
  name: string,
  expectedKind: "file" | "folder",
  rawPath: string
): ValidationIssue {
  const fsErr = isFsError(err) ? err : null;
  const code = fsErr?.code;

  if (code === "ENOENT") {
    if (isStoredKey(rawPath) && isDeadKey(rawPath)) {
      return {
        slot,
        code: "not-found",
        severity: "error",
        messageKey: "compare.validation.deadStoredKey",
        values: { name, deadStoredKey: true },
      };
    }
    return {
      slot,
      code: "not-found",
      severity: "error",
      messageKey: "compare.validation.notFound",
      values: { name },
    };
  }
  if (code === "EACCES" || code === "EPERM") {
    return {
      slot,
      code: "permission",
      severity: "error",
      messageKey: "compare.validation.permission",
      values: { name },
    };
  }
  if (code === "ELOOP") {
    return {
      slot,
      code: "cycle",
      severity: "error",
      messageKey: "compare.validation.cycle",
      values: { name },
    };
  }
  if (code === "EISDIR" || code === "ENOTDIR") {
    return {
      slot,
      code: "wrong-kind",
      severity: "error",
      messageKey:
        expectedKind === "folder"
          ? "compare.validation.wrongKind.expectFolder"
          : "compare.validation.wrongKind.expectFile",
      values: { slot, name },
    };
  }
  const reason = err instanceof Error ? err.message.split("\n")[0] : String(err);
  return {
    slot,
    code: "unreadable",
    severity: "error",
    messageKey: "compare.validation.unreadable",
    values: { name, reason },
  };
}

export interface ValidateCompareOptions {
  registry?: ProviderRegistry;
  signal?: AbortSignal;
  /** Maximum header bytes read for format sniffing (clamped to <= 8192). */
  headerBytes?: number;
}

/**
 * Full async validation for a CompareRequest using `@/lib/fs`.
 *
 * Guarantees:
 * - Never reads entire files: uses `statPath` plus a bounded header read
 *   (`<= 8 KiB`) via `readPathSample`.
 * - Resolves format via `@/lib/formats` and view via `@/lib/views`.
 * - Returns actionable typed `ValidationIssue` entries.
 */
export async function validateCompareRequest(
  request: CompareRequest,
  opts?: ValidateCompareOptions
): Promise<CompareValidationResult> {
  const registry = opts?.registry ?? fsRegistry;
  const headerBytes = Math.min(VALIDATION_HEADER_BYTES, Math.max(64, opts?.headerBytes ?? VALIDATION_HEADER_BYTES));
  const syncResult = validateCompareRequestSync(request);
  const expectedKind = expectedKindForMode(request.mode);
  const activeSlots = slotsForMode(request.mode);

  // Start with synchronous issues that don't depend on async FS probing.
  const issues: ValidationIssue[] = [...syncResult.issues];
  const slots: Partial<Record<CompareSlot, SlotDetection>> = { ...syncResult.slots };

  const removeSlotIssues = (slot: CompareSlot, codes: readonly ValidationCode[]) => {
    for (let i = issues.length - 1; i >= 0; i--) {
      if (issues[i].slot === slot && codes.includes(issues[i].code)) {
        issues.splice(i, 1);
      }
    }
  };

  await Promise.all(
    activeSlots.map(async (slot) => {
      if (opts?.signal?.aborted) return;
      const ref = getSlotRef(request, slot);
      const raw = inputRefToPath(ref).trim();
      if (!ref || !raw) return;
      if (hasControlChars(raw)) return;

      const name = inputRefDisplayName(ref);

      // Non-provider paths (e.g. raw typed paths without a scheme in browser mode)
      // cannot be accessed without a registered provider.
      if (!isProviderPath(raw)) {
        issues.push({
          slot,
          code: "not-found",
          severity: "error",
          messageKey: "compare.validation.notFound",
          values: { name },
        });
        return;
      }

      // Check dead stored keys before hitting provider stat so the recovery hint is exact.
      if (isStoredKey(raw) && isDeadKey(raw)) {
        const existing = slots[slot];
        if (existing) existing.deadStoredKey = true;
        issues.push({
          slot,
          code: "not-found",
          severity: "error",
          messageKey: "compare.validation.deadStoredKey",
          values: { name, deadStoredKey: true },
        });
        return;
      }

      let st: FsStat;
      try {
        st = await statPath(raw, { followSymlinks: true, signal: opts?.signal }, registry);
      } catch (err) {
        if (opts?.signal?.aborted) return;
        if (isFsError(err) && err.code === "ECANCELED") return;
        issues.push(mapFsErrorToValidation(slot, err, name, expectedKind, raw));
        return;
      }

      if (opts?.signal?.aborted) return;

      const actualKind: "file" | "folder" | "unknown" =
        st.kind === "dir" ? "folder" : st.kind === "file" ? "file" : "unknown";

      // Replace any heuristic sync wrong-kind with authoritative stat result.
      removeSlotIssues(slot, ["wrong-kind"]);
      if (actualKind !== "unknown" && actualKind !== expectedKind) {
        issues.push({
          slot,
          code: "wrong-kind",
          severity: "error",
          messageKey:
            expectedKind === "folder"
              ? "compare.validation.wrongKind.expectFolder"
              : "compare.validation.wrongKind.expectFile",
          values: { slot, name: st.name || name },
        });
      }

      if (!st.readable) {
        issues.push({
          slot,
          code: "permission",
          severity: "error",
          messageKey: "compare.validation.permission",
          values: { name: st.name || name },
        });
      }

      // Bounded header read ONLY for files (never for folders, never entire file).
      let sample: Uint8Array | undefined;
      if (actualKind === "file" && st.readable && st.size > 0) {
        try {
          sample = await readPathSample(raw, headerBytes, { signal: opts?.signal }, registry);
        } catch (err) {
          if (opts?.signal?.aborted) return;
          if (isFsError(err) && err.code === "ECANCELED") return;
          issues.push(mapFsErrorToValidation(slot, err, st.name || name, expectedKind, raw));
          return;
        }
      } else if (actualKind === "file") {
        sample = new Uint8Array(0);
      }

      if (opts?.signal?.aborted) return;

      const hasNulBytes = sample ? isBinarySample(sample) : false;
      const likelyText = actualKind === "file" ? !hasNulBytes : false;

      const override: FormatOverride | undefined = request.overrideUnsupportedAsText
        ? { formatId: "text.plain" }
        : request.formatId
          ? { formatId: request.formatId }
          : undefined;

      let format =
        actualKind === "file"
          ? resolveFormat({ path: st.name || name || raw, sample, override })
          : null;

      // Legacy 8-bit text encodings (e.g. Windows-1252, Latin-1, Shift-JIS) contain
      // non-UTF-8 bytes without NUL bytes; do not misclassify common text files as binary hex.
      if (
        actualKind === "file" &&
        !override &&
        !hasNulBytes &&
        format?.id === "hex.binary" &&
        /\.(?:txt|log|ini|cfg|conf|env|properties|srt|sub|vtt)$/i.test(st.name || name)
      ) {
        format = getFormat("text.plain") ?? format;
      }

      let slotView: ViewKind | null = actualKind === "folder" ? "folder" : format?.view ?? null;
      if (actualKind === "file" && format && !request.formatId && !request.overrideUnsupportedAsText) {
        try {
          slotView = resolveView({
            inputs: {
              [slot]: makeSessionInput(slot, st.path, st.name || name, "file"),
            },
            formats: { [slot]: format },
            sample,
          });
        } catch {
          slotView = format.view;
        }
      }

      const viewDef = slotView ? getView(slotView) : undefined;
      const isUnsupportedExt = actualKind === "file" && hasUnsupportedExtension(st.name || name);
      const isMergeBinary =
        request.mode === "merge" &&
        actualKind === "file" &&
        !request.overrideUnsupportedAsText &&
        (hasNulBytes || format?.view === "hex" || format?.view === "picture" || format?.view === "archive");
      const isDisabledView = Boolean(slotView && !viewDef);

      if (
        actualKind === "file" &&
        !request.overrideUnsupportedAsText &&
        !request.formatId &&
        (isUnsupportedExt || isMergeBinary || isDisabledView)
      ) {
        issues.push({
          slot,
          code: "unsupported",
          severity: isMergeBinary && !likelyText ? "error" : "warning",
          messageKey: likelyText
            ? "compare.validation.unsupported.text"
            : "compare.validation.unsupported.binary",
          values: {
            name: st.name || name,
            likelyText,
          },
        });
      }

      slots[slot] = {
        slot,
        path: st.path,
        canonicalPath: normalizeComparablePath(st.path),
        displayName: st.name || name,
        provider: providerOfPath(st.path),
        kind: actualKind,
        size: actualKind === "file" ? st.size : null,
        format,
        view: slotView,
        badgeLabel: buildBadgeLabel(actualKind, format),
        likelyText,
        hasNulBytes,
        sampleBytesRead: sample?.byteLength ?? 0,
      };
    })
  );

  // Re-evaluate canonical same-path using authoritative stat paths if resolved.
  const leftCanon = slots.left?.canonicalPath;
  const rightCanon = slots.right?.canonicalPath;
  if (leftCanon && rightCanon && leftCanon === rightCanon) {
    if (!issues.some((i) => i.code === "same-path")) {
      issues.push({
        slot: "right",
        code: "same-path",
        severity: request.mode === "folders" ? "error" : "warning",
        messageKey:
          request.mode === "folders"
            ? "compare.validation.samePath.folder"
            : "compare.validation.samePath.file",
      });
    }
  }

  const blockingIssues = issues.filter((i) => i.severity === "error");
  const warningIssues = issues.filter((i) => i.severity === "warning");
  const resolvedFormat = pickResolvedFormat(request, slots);
  const resolvedView = computeResolvedView(request, slots, resolvedFormat);

  return {
    valid: blockingIssues.length === 0,
    issues,
    blockingIssues,
    warningIssues,
    slots,
    resolvedView,
    resolvedFormat,
  };
}

/**
 * Switch compare mode while preserving compatible inputs and clearing incompatible
 * ones with an explanatory note.
 */
export function switchCompareMode(
  request: CompareRequest,
  nextMode: CompareMode,
  detectedKinds?: Partial<Record<CompareSlot, "file" | "folder" | "unknown">>
): { request: CompareRequest; clearedCount: number; note: string | null } {
  if (request.mode === nextMode) {
    return { request, clearedCount: 0, note: null };
  }
  const targetKind = expectedKindForMode(nextMode);
  let clearedCount = 0;

  const keepIfCompatible = (slot: CompareSlot, ref: InputRef | null | undefined): InputRef | null => {
    if (!ref) return null;
    const knownKind = detectedKinds?.[slot] ?? inferKindSync(ref);
    if (knownKind !== "unknown" && knownKind !== targetKind) {
      clearedCount += 1;
      return null;
    }
    return ref;
  };

  const left = keepIfCompatible("left", request.left);
  const right = keepIfCompatible("right", request.right);
  const base = nextMode === "merge" ? keepIfCompatible("base", request.base) : null;

  const next: CompareRequest = {
    ...request,
    mode: nextMode,
    left,
    right,
    base,
    formatId: nextMode === "folders" ? undefined : request.formatId,
    viewOverride: nextMode === "folders" ? undefined : request.viewOverride,
    overrideUnsupportedAsText: nextMode === "folders" ? false : request.overrideUnsupportedAsText,
  };

  const modeLabel = nextMode === "folders" ? "Folders" : nextMode === "merge" ? "Merge" : "Files";
  const note =
    clearedCount > 0
      ? formatCompareMessage("compare.modeSwitch.cleared", {
          count: clearedCount,
          mode: modeLabel,
        })
      : null;

  return { request: next, clearedCount, note };
}

/** Swap Left and Right sides while preserving base, format, and rules. */
export function swapRequestSides(request: CompareRequest): CompareRequest {
  return {
    ...request,
    left: request.right,
    right: request.left,
  };
}

/** Swap Base and Left sides in Merge mode. */
export function swapRequestBaseWithLeft(request: CompareRequest): CompareRequest {
  if (request.mode !== "merge") return request;
  return {
    ...request,
    left: request.base ?? null,
    base: request.left,
  };
}

/**
 * Build a `SessionDescriptor` from a validated `CompareRequest` by delegating
 * directly to `@/lib/views`'s `createSession` (never duplicating dispatch).
 */
export function buildSessionFromRequest(
  request: CompareRequest,
  validation?: CompareValidationResult
): SessionDescriptor {
  const expectedKind = expectedKindForMode(request.mode);
  const inputs: Partial<Record<InputSlot, SessionInput>> = {};
  const formats: Partial<Record<InputSlot, FileFormat>> = {};

  for (const slot of slotsForMode(request.mode)) {
    const ref = getSlotRef(request, slot);
    const raw = inputRefToPath(ref).trim();
    if (!ref || !raw) continue;
    const det = validation?.slots[slot];
    const kind = det?.kind === "folder" || det?.kind === "file" ? det.kind : expectedKind;
    inputs[slot] = makeSessionInput(slot, det?.path ?? raw, det?.displayName ?? inputRefDisplayName(ref), kind);
    if (det?.format && kind === "file") {
      formats[slot] = det.format;
    }
  }

  const effectiveFormatId = request.overrideUnsupportedAsText
    ? "text.plain"
    : request.formatId ?? validation?.resolvedFormat?.id;

  const explicitView: ViewKind | undefined =
    request.mode === "folders"
      ? request.viewOverride === "sync"
        ? "sync"
        : "folder"
      : request.mode === "merge"
        ? "merge"
        : request.overrideUnsupportedAsText
          ? "text"
          : request.viewOverride ?? validation?.resolvedView ?? undefined;

  const mergedRules =
    request.rules && Object.keys(request.rules).length > 0
      ? mergeRules(DEFAULT_RULES, request.rules)
      : undefined;

  const options: Record<string, unknown> = {};
  if (request.encoding) options.encoding = request.encoding;
  if (request.overrideUnsupportedAsText) options.overrideUnsupportedAsText = true;

  return createSession(inputs, {
    view: explicitView,
    formatId: effectiveFormatId,
    formats: Object.keys(formats).length > 0 ? formats : undefined,
    rules: mergedRules,
    options: Object.keys(options).length > 0 ? options : undefined,
  });
}

/**
 * Suggest a counterpart path from the same folder (or recent paths) when the
 * user has picked one side.
 */
export async function suggestCounterpartPath(
  sourcePath: string,
  opts?: {
    expectedKind?: "file" | "folder";
    recentPaths?: readonly string[];
    registry?: ProviderRegistry;
    signal?: AbortSignal;
  }
): Promise<{ path: string; displayName: string; reason: string } | null> {
  if (!sourcePath || !isProviderPath(sourcePath)) return null;
  const registry = opts?.registry ?? fsRegistry;
  const sourceCanon = normalizeComparablePath(sourcePath);
  const sourceName = basenameFsPath(sourcePath);

  // 1. Check sibling entries in the same parent folder if provider supports listing.
  try {
    const parent = parentFsPath(sourcePath);
    if (parent && parent !== sourcePath) {
      const { provider, path: parentCanon } = registry.resolve(parent);
      if (provider.capabilities.has("list")) {
        const entries = await provider.list(parentCanon, { signal: opts?.signal });
        const wantDir = opts?.expectedKind === "folder";
        const candidates = entries.filter((e) => {
          if (normalizeComparablePath(e.path) === sourceCanon) return false;
          return wantDir ? e.kind === "dir" : e.kind === "file";
        });
        // Prefer same extension or closest stem match.
        const dotIdx = sourceName.lastIndexOf(".");
        const ext = dotIdx > 0 ? sourceName.slice(dotIdx).toLowerCase() : "";
        const sameExt = ext
          ? candidates.find((c) => c.name.toLowerCase().endsWith(ext))
          : undefined;
        const picked = sameExt ?? candidates[0];
        if (picked) {
          return {
            path: picked.path,
            displayName: picked.name,
            reason: "Same folder",
          };
        }
      }
    }
  } catch {
    // Provider may be single-file root without parent listing; fall through.
  }

  // 2. Check recent paths for a same-basename or same-parent match.
  if (opts?.recentPaths) {
    for (const candidate of opts.recentPaths) {
      const candCanon = normalizeComparablePath(candidate);
      if (!candCanon || candCanon === sourceCanon) continue;
      try {
        if (isProviderPath(candidate) && basenameFsPath(candidate) === sourceName) {
          return {
            path: candidate,
            displayName: basenameFsPath(candidate),
            reason: "Same filename in recent paths",
          };
        }
      } catch {
        // ignore invalid recent path
      }
    }
  }

  return null;
}

/**
 * Parse a `twincraft://compare?left=...&right=...&base=...&mode=...&format=...`
 * deep link (or query string) into a `CompareRequest`.
 * Never grants filesystem access; callers still validate via `@/lib/fs`.
 */
export function parseCompareDeepLink(rawUrl: string): CompareRequest | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "twincraft:") return null;
  const action = (parsed.hostname || parsed.pathname.replace(/^\/+/, "")).toLowerCase();
  if (action !== "compare") return null;

  const params = parsed.searchParams;
  const rawLeft = params.get("left") ?? "";
  const rawRight = params.get("right") ?? "";
  const rawBase = params.get("base") ?? "";

  if (hasControlChars(rawLeft) || hasControlChars(rawRight) || hasControlChars(rawBase)) {
    return null;
  }

  const rawMode = params.get("mode")?.toLowerCase();
  let mode: CompareMode = "files";
  if (rawMode === "folders" || rawMode === "folder") mode = "folders";
  else if (rawMode === "merge") mode = "merge";
  else if (rawBase) mode = "merge";

  const formatId = params.get("format") || undefined;
  const openInParam = params.get("openIn");
  const openIn: OpenTarget | undefined =
    openInParam === "current" || openInParam === "tab" || openInParam === "window"
      ? openInParam
      : undefined;

  return {
    mode,
    left: pathToInputRef(rawLeft),
    right: pathToInputRef(rawRight),
    base: rawBase ? pathToInputRef(rawBase) : null,
    ...(formatId ? { formatId } : {}),
    ...(openIn ? { openIn } : {}),
  };
}

/** Helper to list enabled formats suitable for format override pickers. */
export function listOverrideFormats(): FileFormat[] {
  return listFormats().filter((f) => f.enabled);
}

/** Construct a child path safely via `@/lib/fs` (exported for counterpart resolution tests). */
export function resolveSiblingPath(basePath: string, siblingName: string): string {
  const parent = parentFsPath(basePath);
  return joinFsPath(parent, siblingName);
}

export { FsError };
