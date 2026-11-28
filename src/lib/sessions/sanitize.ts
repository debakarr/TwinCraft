import { displayName, isDeadKey } from "@/lib/fileStore";
import { getFormat } from "@/lib/formats/registry";
import { getView, INPUT_SLOTS } from "@/lib/views/registry";
import type { InputSlot, SessionDescriptor, SessionInput, ViewKind } from "@/lib/views/types";
import type {
  ExportedSessionsPayload,
  ImportSessionsResult,
  SessionFolder,
  SessionRecord,
} from "./types";

const MAX_VIEW_STATE_BYTES = 16_384;
const MAX_SCROLL_MAP_ENTRIES = 64;

const ALLOWED_SCHEMES = new Set([
  "mem:",
  "browser:",
  "input:",
  "desktop:",
  "memory:",
  "local:",
  "zip:",
  "tar:",
  "gzip:",
  "snapshot:",
]);
const DISALLOWED_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "http:", "https:", "file:"]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isForbiddenRuntimeValue(v: unknown): boolean {
  if (typeof v === "function" || typeof v === "symbol") return true;
  if (typeof v !== "object" || v === null) return false;
  if (typeof File !== "undefined" && v instanceof File) return true;
  if (typeof Blob !== "undefined" && v instanceof Blob) return true;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return true;
  if (v instanceof Map || v instanceof Set || v instanceof WeakMap || v instanceof WeakSet) {
    return true;
  }
  // FileSystemHandle / FileSystemFileHandle / FileSystemDirectoryHandle duck-type check
  const rec = v as Record<string, unknown>;
  if (
    typeof rec.getFile === "function" ||
    typeof rec.createWritable === "function" ||
    typeof rec.getFileHandle === "function" ||
    typeof rec.getDirectoryHandle === "function"
  ) {
    return true;
  }
  return false;
}

function sanitizeValue(v: unknown, ancestors: WeakSet<object>, depth: number): unknown {
  if (v === null || v === undefined) return v;
  if (typeof v === "boolean" || typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (isForbiddenRuntimeValue(v)) return undefined;
  if (depth > 8) return undefined;
  if (typeof v !== "object") return undefined;

  if (ancestors.has(v)) return undefined;
  ancestors.add(v);

  if (Array.isArray(v)) {
    const out: unknown[] = [];
    for (const item of v) {
      const cleaned = sanitizeValue(item, ancestors, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    ancestors.delete(v);
    return out;
  }

  const out: Record<string, unknown> = {};
  const entries = Object.entries(v as Record<string, unknown>);
  // Bound map-like objects (e.g. scroll maps) to LRU tail of MAX_SCROLL_MAP_ENTRIES.
  const slice =
    entries.length > MAX_SCROLL_MAP_ENTRIES
      ? entries.slice(entries.length - MAX_SCROLL_MAP_ENTRIES)
      : entries;
  for (const [k, val] of slice) {
    const cleaned = sanitizeValue(val, ancestors, depth + 1);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  ancestors.delete(v);
  return out;
}

/**
 * Strip any non-serializable values (`File`, `FileSystemHandle`, `ArrayBuffer`,
 * functions, cycles) and cap serialized size so `localStorage` is never bloated.
 */
export function sanitizeViewState(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw)) return {};
  const cleaned = sanitizeValue(raw, new WeakSet(), 0);
  if (!isRecord(cleaned)) return {};
  try {
    const json = JSON.stringify(cleaned);
    if (json.length <= MAX_VIEW_STATE_BYTES) return cleaned;
    // Keep only compact primitive fields (e.g. scrollTop, wordWrap, displayFilter).
    const compact: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(cleaned)) {
      if (typeof v === "number" || typeof v === "boolean" || (typeof v === "string" && v.length <= 256)) {
        compact[k] = v;
      }
    }
    return compact;
  } catch {
    return {};
  }
}

/**
 * Returns true if the value contains no forbidden runtime objects (File,
 * FileSystemHandle, ArrayBuffer, functions). Useful in invariant tests.
 */
export function isStrictlySerializable(value: unknown, ancestors = new WeakSet<object>()): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "boolean" || typeof value === "string") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (isForbiddenRuntimeValue(value)) return false;
  if (typeof value !== "object") return false;
  if (ancestors.has(value)) return false;
  ancestors.add(value);
  const ok = Array.isArray(value)
    ? value.every((item) => isStrictlySerializable(item, ancestors))
    : Object.values(value as Record<string, unknown>).every((v) =>
        isStrictlySerializable(v, ancestors)
      );
  ancestors.delete(value);
  return ok;
}

/**
 * Derive a readable, disambiguated title for a session/tab from its inputs.
 * Prefers explicit `descriptor.title`, then input display names (e.g. "a.txt ↔ b.txt"),
 * falling back to the view label only when no inputs exist.
 */
export function deriveSessionName(descriptor: SessionDescriptor): string {
  if (descriptor.title && descriptor.title.trim()) return descriptor.title.trim();
  const left = descriptor.inputs.left;
  const right = descriptor.inputs.right;
  const base = descriptor.inputs.base;
  const leftName = left ? left.displayName || displayName(left.path) : "";
  const rightName = right ? right.displayName || displayName(right.path) : "";
  const baseName = base ? base.displayName || displayName(base.path) : "";

  if (leftName && baseName && rightName) {
    return `${leftName} ↔ ${baseName} ↔ ${rightName}`;
  }
  if (leftName && rightName) {
    return leftName === rightName ? leftName : `${leftName} ↔ ${rightName}`;
  }
  if (leftName) return leftName;
  if (rightName) return rightName;
  if (baseName) return baseName;
  const def = getView(descriptor.view, { includeDisabled: true });
  return def?.label ?? descriptor.view;
}

/**
 * True when all `mem://` inputs on the descriptor still exist in fileStore.
 * Returns false if any `mem://` key is missing (meaning re-pick is needed).
 */
export function sessionInputsAlive(descriptor: SessionDescriptor): boolean {
  for (const slot of INPUT_SLOTS) {
    const inp = descriptor.inputs[slot];
    if (inp?.path && isDeadKey(inp.path)) return false;
  }
  return true;
}

/** Return display names of dead `mem://` inputs in a descriptor. */
export function sessionDeadInputNames(descriptor: SessionDescriptor): string[] {
  const dead: string[] = [];
  for (const slot of INPUT_SLOTS) {
    const inp = descriptor.inputs[slot];
    if (inp?.path && isDeadKey(inp.path)) {
      dead.push(inp.displayName || displayName(inp.path));
    }
  }
  return dead;
}

/**
 * Multi-term, case-insensitive search across session name, input paths/names,
 * format ID/label, view kind, and tags.
 */
export function searchSessions(sessions: SessionRecord[], query: string): SessionRecord[] {
  const trimmed = query.trim().toLowerCase();
  if (!trimmed) return sessions;
  const terms = trimmed.split(/\s+/).filter(Boolean);
  if (terms.length === 0) return sessions;

  return sessions.filter((s) => {
    const parts: string[] = [s.name, s.descriptor.view];
    if (s.descriptor.formatId) {
      parts.push(s.descriptor.formatId);
      const fmt = getFormat(s.descriptor.formatId);
      if (fmt) parts.push(fmt.label);
    }
    for (const slot of INPUT_SLOTS) {
      const inp = s.descriptor.inputs[slot];
      if (inp) {
        parts.push(inp.path, inp.displayName);
      }
    }
    for (const tag of s.tags) {
      parts.push(tag);
    }
    const haystack = parts.join(" ").toLowerCase();
    return terms.every((t) => haystack.includes(t));
  });
}

/**
 * Validate whether an imported path stays within user-selected providers.
 * Refuses web/script schemes, raw `file://`, NUL bytes, and `..` traversal.
 */
export function isAllowedImportPath(
  path: string,
  allowedSchemes: ReadonlySet<string> = ALLOWED_SCHEMES
): boolean {
  if (typeof path !== "string" || path.trim().length === 0) return false;
  if (path.includes("\0")) return false;
  const normalized = path.replace(/\\/g, "/");
  if (normalized.split("/").some((seg) => seg === "..")) return false;

  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(normalized);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (DISALLOWED_SCHEMES.has(scheme)) return false;
    // Allow Windows drive letters like C:/foo only if explicitly allowed; reject arbitrary schemes.
    if (scheme.length === 2 && /^[a-z]:$/i.test(scheme)) {
      return allowedSchemes.has("local:");
    }
    if (allowedSchemes.has(scheme)) return true;
    // Allow compound archive schemes like `zip+browser:` when both halves are allowed.
    const plus = scheme.indexOf("+");
    if (plus > 0) {
      const primary = `${scheme.slice(0, plus)}:`;
      const secondary = scheme.slice(plus + 1);
      return allowedSchemes.has(primary) && allowedSchemes.has(secondary);
    }
    return false;
  }
  // Bare absolute or relative paths are only permitted when local provider is allowed.
  return allowedSchemes.has("local:");
}

export function exportSessionsPayload(
  sessions: SessionRecord[],
  folders: SessionFolder[]
): ExportedSessionsPayload {
  return {
    schema: "twincraft.sessions",
    version: 2,
    exportedAt: Date.now(),
    sessions: sessions.map((s) => ({
      ...s,
      viewState: sanitizeViewState(s.viewState),
      descriptor: {
        ...s.descriptor,
        options: s.descriptor.options ? sanitizeViewState(s.descriptor.options) : undefined,
      },
    })),
    folders: folders.map((f) => ({ ...f })),
  };
}

export function validateImportPayload(
  raw: unknown,
  allowedSchemes: ReadonlySet<string> = ALLOWED_SCHEMES
): ImportSessionsResult {
  const result: ImportSessionsResult = { valid: [], folders: [], rejected: [] };
  if (!isRecord(raw)) {
    result.rejected.push({ reason: "Import payload must be a JSON object." });
    return result;
  }
  if (raw.schema !== undefined && raw.schema !== "twincraft.sessions") {
    result.rejected.push({ reason: `Unsupported export schema "${String(raw.schema)}".` });
    return result;
  }

  const rawFolders = Array.isArray(raw.folders) ? raw.folders : [];
  for (const item of rawFolders) {
    if (
      isRecord(item) &&
      typeof item.id === "string" &&
      item.id.trim() &&
      typeof item.name === "string" &&
      item.name.trim()
    ) {
      result.folders.push({
        id: item.id,
        name: item.name.trim(),
        parentId: typeof item.parentId === "string" ? item.parentId : null,
        order: typeof item.order === "number" && Number.isFinite(item.order) ? item.order : 0,
      });
    }
  }

  const rawSessions = Array.isArray(raw.sessions) ? raw.sessions : null;
  if (!rawSessions) {
    result.rejected.push({ reason: "Missing 'sessions' array in import payload." });
    return result;
  }

  const now = Date.now();
  for (const item of rawSessions) {
    if (!isRecord(item)) {
      result.rejected.push({ reason: "Session entry is not an object." });
      continue;
    }
    const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : undefined;
    const desc = item.descriptor;
    if (!isRecord(desc) || typeof desc.view !== "string" || !isRecord(desc.inputs)) {
      result.rejected.push({ name, reason: "Missing valid descriptor (view/inputs)." });
      continue;
    }
    if (!getView(desc.view as ViewKind, { includeDisabled: true })) {
      result.rejected.push({ name, reason: `Unknown view kind "${desc.view}".` });
      continue;
    }

    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    let pathError: string | null = null;
    for (const slot of INPUT_SLOTS) {
      const rawInput = (desc.inputs as Record<string, unknown>)[slot];
      if (!rawInput) continue;
      if (!isRecord(rawInput) || typeof rawInput.path !== "string") {
        pathError = `Invalid input in slot "${slot}".`;
        break;
      }
      if (!isAllowedImportPath(rawInput.path, allowedSchemes)) {
        pathError = `Disallowed path "${rawInput.path}" outside selected providers.`;
        break;
      }
      inputs[slot] = {
        slot,
        path: rawInput.path,
        displayName:
          typeof rawInput.displayName === "string" && rawInput.displayName.trim()
            ? rawInput.displayName
            : displayName(rawInput.path),
        ...(rawInput.kind === "file" || rawInput.kind === "folder" ? { kind: rawInput.kind } : {}),
      };
    }

    if (pathError) {
      result.rejected.push({ name, reason: pathError });
      continue;
    }

    const descriptor: SessionDescriptor = {
      id: typeof desc.id === "string" && desc.id ? desc.id : `imp_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      view: desc.view as ViewKind,
      inputs,
      ...(typeof desc.formatId === "string" ? { formatId: desc.formatId } : {}),
      ...(isRecord(desc.rules) ? { rules: desc.rules } : {}),
      ...(isRecord(desc.options) ? { options: sanitizeViewState(desc.options) } : {}),
      ...(typeof item.locked === "boolean" ? { readOnly: item.locked } : typeof desc.readOnly === "boolean" ? { readOnly: desc.readOnly } : {}),
      ...(typeof desc.title === "string" ? { title: desc.title } : {}),
      createdAt: typeof desc.createdAt === "number" ? desc.createdAt : now,
    };

    const record: SessionRecord = {
      id:
        typeof item.id === "string" && item.id.trim()
          ? item.id
          : `rec_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      name: name ?? deriveSessionName(descriptor),
      descriptor,
      viewState: sanitizeViewState(item.viewState),
      locked: Boolean(item.locked),
      tags: Array.isArray(item.tags)
        ? item.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim())
        : [],
      folderId: typeof item.folderId === "string" ? item.folderId : null,
      createdAt: typeof item.createdAt === "number" ? item.createdAt : now,
      updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : now,
    };

    result.valid.push(record);
  }

  return result;
}
