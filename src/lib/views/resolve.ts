import type { ComparisonRules } from "@/lib/compare/rules";
import {
  getFormat,
  isBinarySample,
  resolveFormat,
  type FileFormat,
} from "@/lib/formats/registry";
import {
  getView,
  hasMixedFileAndFolder,
  inferInputKind,
  INPUT_SLOTS,
  presentInputs,
} from "./registry";
import type {
  InputSlot,
  SessionDescriptor,
  SessionInput,
  ViewKind,
  ViewResolveContext,
} from "./types";

export type ViewResolutionErrorCode =
  | "MIXED_INPUTS"
  | "UNSUPPORTED_VIEW"
  | "NO_INPUTS"
  | "BINARY_AS_TEXT"
  | "INVALID_INPUTS";

export class ViewResolutionError extends Error {
  readonly code: ViewResolutionErrorCode;

  constructor(code: ViewResolutionErrorCode, message: string) {
    super(message);
    this.name = "ViewResolutionError";
    this.code = code;
  }
}

export interface CreateSessionOptions {
  view?: ViewKind;
  formatId?: string;
  rules?: Partial<ComparisonRules>;
  options?: Record<string, unknown>;
  readOnly?: boolean;
  title?: string;
  sample?: Uint8Array;
  formats?: Partial<Record<InputSlot, FileFormat>>;
}

function isImageSample(sample: Uint8Array): boolean {
  if (sample.byteLength < 4) return false;
  // PNG: 89 50 4E 47
  if (sample[0] === 0x89 && sample[1] === 0x50 && sample[2] === 0x4e && sample[3] === 0x47) {
    return true;
  }
  // JPEG: FF D8 FF
  if (sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff) {
    return true;
  }
  // GIF: "GIF8"
  if (sample[0] === 0x47 && sample[1] === 0x49 && sample[2] === 0x46 && sample[3] === 0x38) {
    return true;
  }
  // BMP: "BM"
  if (sample[0] === 0x42 && sample[1] === 0x4d && sample.byteLength >= 14) {
    return true;
  }
  // WebP: "RIFF"...."WEBP"
  if (
    sample.byteLength >= 12 &&
    sample[0] === 0x52 &&
    sample[1] === 0x49 &&
    sample[2] === 0x46 &&
    sample[3] === 0x46 &&
    sample[8] === 0x57 &&
    sample[9] === 0x45 &&
    sample[10] === 0x42 &&
    sample[11] === 0x50
  ) {
    return true;
  }
  return false;
}

function isArchiveSample(sample: Uint8Array): boolean {
  if (sample.byteLength < 4) return false;
  // ZIP: PK\x03\x04 or empty archive PK\x05\x06
  if (
    sample[0] === 0x50 &&
    sample[1] === 0x4b &&
    ((sample[2] === 0x03 && sample[3] === 0x04) || (sample[2] === 0x05 && sample[3] === 0x06))
  ) {
    return true;
  }
  // GZIP: 1F 8B
  if (sample[0] === 0x1f && sample[1] === 0x8b) {
    return true;
  }
  return false;
}

function isValidUtf8Sample(sample: Uint8Array): boolean {
  if (isBinarySample(sample)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(sample);
    return true;
  } catch {
    return false;
  }
}

function detectSampleView(sample: Uint8Array): ViewKind {
  if (isImageSample(sample)) return "picture";
  if (isArchiveSample(sample)) return "archive";
  if (isBinarySample(sample) || !isValidUtf8Sample(sample)) return "hex";
  return "text";
}

function pickPrimaryFormat(formats: Partial<Record<InputSlot, FileFormat>>): FileFormat | undefined {
  const ordered: FileFormat[] = [];
  for (const slot of INPUT_SLOTS) {
    const f = formats[slot];
    if (f) ordered.push(f);
  }
  if (ordered.length === 0) return undefined;
  // Never silently open a binary side as text: if any side is binary, hex wins.
  const binary = ordered.find((f) => f.id === "hex.binary" || f.view === "hex");
  if (binary) return binary;
  // Prefer a specialized format over the plain-text catch-all.
  const specific = ordered.find((f) => f.id !== "text.plain");
  return specific ?? ordered[0];
}

function resolveByShape(ctx: ViewResolveContext): ViewKind | null {
  const items = presentInputs(ctx);
  if (items.length === 0) return null;

  const folders = items.filter((i) => inferInputKind(i) === "folder");
  const files = items.filter((i) => inferInputKind(i) !== "folder");

  // Four inputs (left, right, base, output) -> merge with output.
  if (ctx.inputs.output && ctx.inputs.base && files.length >= 2) {
    return "merge";
  }

  // Folder + three files -> merge.
  if (folders.length === 1 && files.length === 3) {
    return "merge";
  }

  // One folder + base (both folders, or folder + base slot) -> folder-merge.
  if (folders.length >= 1 && ctx.inputs.base && files.length === 0) {
    return "folder-merge";
  }

  // Reject mixed file vs folder for non-merge shapes.
  if (hasMixedFileAndFolder(ctx)) {
    throw new ViewResolutionError(
      "MIXED_INPUTS",
      "Cannot compare a file and a folder together. Select either two files or two folders."
    );
  }

  // Two or more folders (without base) -> folder.
  if (folders.length >= 2) {
    return "folder";
  }

  // Single folder -> folder.
  if (folders.length === 1) {
    return "folder";
  }

  // Three files (left, right, base) -> merge.
  if (ctx.inputs.base && files.length >= 2) {
    return "merge";
  }

  return null;
}

/**
 * Resolve which `ViewKind` should handle the provided inputs and formats.
 *
 * Precedence:
 * 1. Explicit user choice (`ctx.explicitView`), validated via `view.accepts(ctx)`.
 * 2. Input shape for multi-input / folder sessions (folders, folder-merge, 3/4-way merge)
 *    and detected format's `view` for the primary file input.
 * 3. Content fallback from `ctx.sample` (image -> picture, archive -> archive, binary -> hex, text -> text).
 * 4. Format detection from primary path when no pre-resolved format was provided.
 * 5. Clear `ViewResolutionError`; never silently opens binary as text.
 */
export function resolveView(ctx: ViewResolveContext): ViewKind {
  // 1. Explicit user choice ("Open in ...")
  if (ctx.explicitView) {
    const def = getView(ctx.explicitView, { includeDisabled: true });
    if (!def) {
      throw new ViewResolutionError(
        "UNSUPPORTED_VIEW",
        `Unknown comparison view "${ctx.explicitView}".`
      );
    }
    if (!def.accepts(ctx)) {
      const detail = def.validate?.(ctx);
      const code = hasMixedFileAndFolder(ctx)
        ? "MIXED_INPUTS"
        : ctx.explicitView === "text" || ctx.explicitView === "merge"
          ? "BINARY_AS_TEXT"
          : "INVALID_INPUTS";
      throw new ViewResolutionError(
        code,
        detail?.reason ?? `View "${def.label}" cannot open the provided inputs.`
      );
    }
    return ctx.explicitView;
  }

  const items = presentInputs(ctx);
  if (items.length === 0) {
    throw new ViewResolutionError(
      "NO_INPUTS",
      "Select at least one file or folder before opening a comparison."
    );
  }

  // Check folder / merge / mixed-input shapes first so 3-way merge and folder
  // pairs route cleanly even when file formats are populated.
  const shapeView = resolveByShape(ctx);
  if (shapeView) {
    if (shapeView === "merge" && ctx.sample && isBinarySample(ctx.sample)) {
      return "hex";
    }
    return shapeView;
  }

  // 2. Detected format's view for the primary file input.
  const primaryFormat = pickPrimaryFormat(ctx.formats);
  if (primaryFormat) {
    // Converted documents (PDF, DOCX, XLSX, ODF, RTF) are binary containers on disk
    // whose text is extracted via `conversion`, so trust their declared view.
    if (
      primaryFormat.view === "text" &&
      !primaryFormat.conversion &&
      ctx.sample &&
      ctx.sample.byteLength > 0
    ) {
      const sampleView = detectSampleView(ctx.sample);
      if (sampleView !== "text") return sampleView;
    }
    return primaryFormat.view;
  }

  // 3. Content fallback when sample bytes are available.
  if (ctx.sample && ctx.sample.byteLength > 0) {
    return detectSampleView(ctx.sample);
  }

  // 4. Path-based format detection fallback.
  const primaryInput = ctx.inputs.left ?? ctx.inputs.right ?? items[0];
  if (primaryInput) {
    const detected = resolveFormat({ path: primaryInput.displayName || primaryInput.path });
    return detected.view;
  }

  throw new ViewResolutionError(
    "INVALID_INPUTS",
    "Could not determine an appropriate comparison view for the provided inputs."
  );
}

let sessionSeq = 0;

function nextSessionId(): string {
  sessionSeq += 1;
  return `sess_${Date.now().toString(36)}_${sessionSeq.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

export function makeSessionInput(
  slot: InputSlot,
  path: string,
  displayName?: string,
  kind?: "file" | "folder"
): SessionInput {
  const cleanName =
    displayName ??
    (path.startsWith("mem://")
      ? path.slice(Math.max(0, path.indexOf("/", 6) + 1)) || path
      : path.replace(/\\/g, "/").split("/").filter(Boolean).pop() || path);
  return {
    slot,
    path,
    displayName: cleanName,
    ...(kind ? { kind } : {}),
  };
}

/**
 * Create a fully populated, JSON-serializable `SessionDescriptor` from input
 * slots and optional overrides.
 */
export function createSession(
  inputs: Partial<Record<InputSlot, SessionInput>>,
  opts?: CreateSessionOptions
): SessionDescriptor {
  const normalizedInputs: Partial<Record<InputSlot, SessionInput>> = {};
  for (const slot of INPUT_SLOTS) {
    const inp = inputs[slot];
    if (inp && inp.path) {
      normalizedInputs[slot] = { ...inp, slot };
    }
  }

  const formats: Partial<Record<InputSlot, FileFormat>> = { ...(opts?.formats ?? {}) };
  const explicitFormat = opts?.formatId ? getFormat(opts.formatId) : undefined;

  for (const slot of INPUT_SLOTS) {
    const inp = normalizedInputs[slot];
    if (!inp) continue;
    if (inferInputKind(inp) === "folder") continue;
    if (formats[slot]) continue;
    if (explicitFormat) {
      formats[slot] = explicitFormat;
    } else {
      formats[slot] = resolveFormat({
        path: inp.displayName || inp.path,
        sample: opts?.sample,
      });
    }
  }

  const view = resolveView({
    inputs: normalizedInputs,
    formats,
    explicitView: opts?.view,
    sample: opts?.sample,
  });

  const isFolderView = view === "folder" || view === "folder-merge" || view === "sync";
  const primaryFormat = pickPrimaryFormat(formats);
  const formatId = isFolderView ? opts?.formatId : opts?.formatId ?? primaryFormat?.id;

  return {
    id: nextSessionId(),
    view,
    inputs: normalizedInputs,
    ...(formatId ? { formatId } : {}),
    ...(opts?.rules ? { rules: { ...opts.rules } } : {}),
    ...(opts?.options ? { options: { ...opts.options } } : {}),
    ...(opts?.readOnly !== undefined ? { readOnly: opts.readOnly } : {}),
    ...(opts?.title ? { title: opts.title } : {}),
    createdAt: Date.now(),
  };
}
