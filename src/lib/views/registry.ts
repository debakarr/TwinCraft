import { isBinarySample } from "@/lib/formats/registry";
import type {
  InputSlot,
  SessionInput,
  ViewAcceptResult,
  ViewDefinition,
  ViewKind,
  ViewResolveContext,
} from "./types";

export const INPUT_SLOTS: readonly InputSlot[] = [
  "left",
  "right",
  "base",
  "center",
  "output",
];

/**
 * Infer whether a `SessionInput` refers to a file or folder from explicit
 * metadata, stored-entry key convention (`mem://d...` vs `mem://f...`), or
 * trailing slash.
 */
export function inferInputKind(input: SessionInput): "file" | "folder" | undefined {
  if (input.kind) return input.kind;
  if (/^(?:mem|browser|input|desktop):\/\/d[^/]*(?:\/|$)/i.test(input.path)) return "folder";
  if (/^(?:mem|browser|input|desktop):\/\/f[^/]*(?:\/|$)/i.test(input.path)) return "file";
  if (input.path.endsWith("!") || input.path.endsWith("!/")) return "folder";
  if (input.path.endsWith("/") && input.path.length > 1) return "folder";
  return undefined;
}

export function presentInputs(ctx: ViewResolveContext): SessionInput[] {
  const out: SessionInput[] = [];
  for (const slot of INPUT_SLOTS) {
    const inp = ctx.inputs[slot];
    if (inp && inp.path) out.push(inp);
  }
  return out;
}

export function hasMixedFileAndFolder(ctx: ViewResolveContext): boolean {
  const kinds = new Set<"file" | "folder">();
  for (const inp of presentInputs(ctx)) {
    const k = inferInputKind(inp);
    if (k) kinds.add(k);
  }
  return kinds.has("file") && kinds.has("folder");
}

/**
 * True when the resolved context represents binary or non-text media content
 * that must never be decoded as plain UTF-8 text.
 */
export function isBinaryContext(ctx: ViewResolveContext): boolean {
  if (ctx.sample && ctx.sample.byteLength > 0 && isBinarySample(ctx.sample)) {
    return true;
  }
  for (const slot of INPUT_SLOTS) {
    const fmt = ctx.formats[slot];
    if (!fmt) continue;
    if (fmt.id === "hex.binary" || fmt.view === "hex" || fmt.view === "picture" || fmt.view === "archive") {
      return true;
    }
  }
  return false;
}

function validateFolderOnly(ctx: ViewResolveContext): ViewAcceptResult {
  const items = presentInputs(ctx);
  if (items.length === 0) return { ok: true };
  if (hasMixedFileAndFolder(ctx)) {
    return {
      ok: false,
      reason: "Cannot compare a file and a folder together. Select either two files or two folders.",
    };
  }
  for (const inp of items) {
    if (inferInputKind(inp) === "file") {
      return {
        ok: false,
        reason: `Folder Compare requires folder inputs, but "${inp.displayName}" is a file.`,
      };
    }
  }
  return { ok: true };
}

function validateFileOnly(
  ctx: ViewResolveContext,
  viewLabel: string,
  opts?: { rejectBinary?: boolean }
): ViewAcceptResult {
  const items = presentInputs(ctx);
  if (items.length === 0) return { ok: true };
  if (hasMixedFileAndFolder(ctx)) {
    return {
      ok: false,
      reason: "Cannot compare a file and a folder together. Select either two files or two folders.",
    };
  }
  for (const inp of items) {
    if (inferInputKind(inp) === "folder") {
      return {
        ok: false,
        reason: `${viewLabel} requires file inputs, but "${inp.displayName}" is a folder.`,
      };
    }
  }
  if (opts?.rejectBinary && isBinaryContext(ctx)) {
    return {
      ok: false,
      reason: `${viewLabel} cannot display binary content. Open in Hex Compare instead.`,
    };
  }
  return { ok: true };
}

function validateMergeInputs(ctx: ViewResolveContext): ViewAcceptResult {
  const items = presentInputs(ctx);
  if (items.length === 0) return { ok: true };
  // Allow 3 files (+ optional output/folder container), reject binary or bare file-vs-folder pair.
  const files = items.filter((i) => inferInputKind(i) !== "folder");
  const folders = items.filter((i) => inferInputKind(i) === "folder");
  if (folders.length > 0 && files.length < 3) {
    return {
      ok: false,
      reason: "Text Merge requires file inputs (left, base, and right).",
    };
  }
  if (isBinaryContext(ctx)) {
    return {
      ok: false,
      reason: "Text Merge cannot merge binary files. Open in Hex Compare instead.",
    };
  }
  return { ok: true };
}

function validatePictureInputs(ctx: ViewResolveContext): ViewAcceptResult {
  const base = validateFileOnly(ctx, "Picture Compare");
  if (!base.ok) return base;
  const fmts = Object.values(ctx.formats).filter(Boolean);
  const hasSvg = presentInputs(ctx).some((inp) =>
    /\.svg$/i.test(inp.displayName || inp.path)
  );
  if (fmts.length > 0 && !fmts.some((f) => f!.view === "picture") && !hasSvg) {
    return {
      ok: false,
      reason: "Picture Compare requires image inputs (PNG, JPEG, GIF, WebP, BMP, TIFF, SVG).",
    };
  }
  return { ok: true };
}

function validateArchiveInputs(ctx: ViewResolveContext): ViewAcceptResult {
  const base = validateFileOnly(ctx, "Archive Compare");
  if (!base.ok) return base;
  const fmts = Object.values(ctx.formats).filter(Boolean);
  if (fmts.length > 0 && !fmts.some((f) => f!.view === "archive")) {
    return {
      ok: false,
      reason: "Archive Compare requires archive inputs (.zip, .tar, .tgz, .gz).",
    };
  }
  return { ok: true };
}

function validateTableInputs(ctx: ViewResolveContext): ViewAcceptResult {
  const base = validateFileOnly(ctx, "Table Compare");
  if (!base.ok) return base;
  const isXlsx =
    Object.values(ctx.formats).some((f) => f?.id === "doc.xlsx" || f?.conversion?.id === "xlsx") ||
    presentInputs(ctx).some((inp) => /\.xlsx?m?$/i.test(inp.displayName || inp.path));
  if (!isXlsx && isBinaryContext(ctx)) {
    return {
      ok: false,
      reason: "Table Compare cannot display binary content. Open in Hex Compare instead.",
    };
  }
  return { ok: true };
}

const loadFolderView = () => import("@/views/FolderCompareView");
const loadTextView = () => import("@/views/TextCompareView");
const loadMergeView = () => import("@/views/TextMergeView");
const loadHexView = () => import("@/views/HexCompareView");
const loadTableView = () => import("@/views/TableCompareView");
const loadPictureView = () => import("@/views/PictureCompareView");
const loadPatchView = () => import("@/views/PatchView");
const loadArchiveView = () => import("@/views/ArchiveCompareView");
const loadFormatPreviewView = () => import("@/views/FormatPreviewView");
const loadSyncView = () => import("@/views/SyncView");
const loadFolderMergeView = () => import("@/views/FolderMergeView");

export const BUILTIN_VIEWS: readonly ViewDefinition[] = [
  {
    kind: "folder",
    label: "Folder Compare",
    description: "Compare two folders side by side",
    icon: "FolderTree",
    color: "text-bc-blue",
    showOnHome: true,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "folder", required: true },
      { slot: "right", label: "Right", kind: "folder", required: true },
    ],
    validate: validateFolderOnly,
    accepts: (ctx) => validateFolderOnly(ctx).ok,
    load: loadFolderView,
  },
  {
    kind: "text",
    label: "Text Compare",
    description: "Compare text files line by line",
    icon: "FileText",
    color: "text-bc-equal",
    showOnHome: true,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: true },
      { slot: "right", label: "Right", kind: "file", required: true },
    ],
    validate: (ctx) => validateFileOnly(ctx, "Text Compare", { rejectBinary: true }),
    accepts: (ctx) => validateFileOnly(ctx, "Text Compare", { rejectBinary: true }).ok,
    load: loadTextView,
  },
  {
    kind: "merge",
    label: "Text Merge",
    description: "Three-way merge with conflict resolution",
    icon: "GitMerge",
    color: "text-bc-diff",
    showOnHome: true,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: true },
      { slot: "base", label: "Base", kind: "file", required: true },
      { slot: "right", label: "Right", kind: "file", required: true },
    ],
    validate: validateMergeInputs,
    accepts: (ctx) => validateMergeInputs(ctx).ok,
    load: loadMergeView,
  },
  {
    kind: "hex",
    label: "Hex Compare",
    description: "Inspect and compare raw bytes side by side",
    icon: "Binary",
    color: "text-bc-accent",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: false },
      { slot: "right", label: "Right", kind: "file", required: false },
    ],
    validate: (ctx) => validateFileOnly(ctx, "Hex Compare"),
    accepts: (ctx) => validateFileOnly(ctx, "Hex Compare").ok,
    load: loadHexView,
  },
  {
    kind: "table",
    label: "Table Compare",
    description: "Compare CSV, TSV, and XLSX tabular data",
    icon: "Table",
    color: "text-bc-equal",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: false },
      { slot: "right", label: "Right", kind: "file", required: false },
    ],
    validate: validateTableInputs,
    accepts: (ctx) => validateTableInputs(ctx).ok,
    load: loadTableView,
  },
  {
    kind: "picture",
    label: "Picture Compare",
    description: "Compare images side by side",
    icon: "Image",
    color: "text-bc-blue",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: false },
      { slot: "right", label: "Right", kind: "file", required: false },
    ],
    validate: validatePictureInputs,
    accepts: (ctx) => validatePictureInputs(ctx).ok,
    load: loadPictureView,
  },
  {
    kind: "patch",
    label: "Patch View",
    description: "Inspect and apply unified diff and patch files",
    icon: "FileDiff",
    color: "text-bc-diff",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: false },
      { slot: "right", label: "Right", kind: "file", required: false },
    ],
    validate: (ctx) => validateFileOnly(ctx, "Patch View", { rejectBinary: true }),
    accepts: (ctx) => validateFileOnly(ctx, "Patch View", { rejectBinary: true }).ok,
    load: loadPatchView,
  },
  {
    kind: "archive",
    label: "Archive Compare",
    description: "Inspect archive files",
    icon: "Archive",
    color: "text-bc-blue",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "file", required: false },
      { slot: "right", label: "Right", kind: "file", required: false },
    ],
    validate: validateArchiveInputs,
    accepts: (ctx) => validateArchiveInputs(ctx).ok,
    load: loadArchiveView,
  },
  {
    kind: "editor",
    label: "File Preview",
    description: "Inspect a single file",
    icon: "FileCode",
    color: "text-bc-equal",
    showOnHome: false,
    enabled: true,
    inputs: [{ slot: "left", label: "File", kind: "file", required: false }],
    validate: (ctx) => validateFileOnly(ctx, "File Preview"),
    accepts: (ctx) => validateFileOnly(ctx, "File Preview").ok,
    load: loadFormatPreviewView,
  },
  {
    kind: "folder-merge",
    label: "Folder Merge",
    description: "Three-way folder merge",
    icon: "FolderGit2",
    color: "text-bc-diff",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "folder", required: true },
      { slot: "base", label: "Base", kind: "folder", required: true },
      { slot: "right", label: "Right", kind: "folder", required: true },
    ],
    validate: validateFolderOnly,
    accepts: (ctx) => validateFolderOnly(ctx).ok,
    load: loadFolderMergeView,
  },
  {
    kind: "sync",
    label: "Folder Sync",
    description: "Synchronize two folders with a preview plan",
    icon: "RefreshCw",
    color: "text-bc-blue",
    showOnHome: false,
    enabled: true,
    inputs: [
      { slot: "left", label: "Left", kind: "folder", required: true },
      { slot: "right", label: "Right", kind: "folder", required: true },
    ],
    validate: validateFolderOnly,
    accepts: (ctx) => validateFolderOnly(ctx).ok,
    load: loadSyncView,
  },
];

const viewRegistry = new Map<ViewKind, ViewDefinition>();

function seedViews(): void {
  viewRegistry.clear();
  for (const def of BUILTIN_VIEWS) {
    viewRegistry.set(def.kind, def);
  }
}

seedViews();

export function registerView(definition: ViewDefinition): void {
  viewRegistry.set(definition.kind, definition);
}

export function unregisterView(kind: ViewKind): boolean {
  return viewRegistry.delete(kind);
}

export function getView(
  kind: ViewKind,
  opts?: { includeDisabled?: boolean }
): ViewDefinition | undefined {
  const found = viewRegistry.get(kind);
  if (!found) return undefined;
  if (!opts?.includeDisabled && found.enabled === false) return undefined;
  return found;
}

export function listViews(opts?: {
  showOnHome?: boolean;
  includeDisabled?: boolean;
}): ViewDefinition[] {
  const out: ViewDefinition[] = [];
  for (const def of viewRegistry.values()) {
    if (!opts?.includeDisabled && def.enabled === false) continue;
    if (opts?.showOnHome && !def.showOnHome) continue;
    out.push(def);
  }
  return out;
}

/**
 * List enabled views compatible with the given resolved context, optionally
 * restricted to an ordered candidate list (e.g. for an "Open in" submenu).
 */
export function listCompatibleViews(
  ctx: ViewResolveContext,
  candidates?: readonly ViewKind[]
): ViewDefinition[] {
  if (candidates) {
    const out: ViewDefinition[] = [];
    for (const kind of candidates) {
      const def = getView(kind);
      if (def && def.accepts(ctx)) out.push(def);
    }
    return out;
  }
  return listViews().filter((def) => def.accepts(ctx));
}

export function resetViews(): void {
  seedViews();
}
