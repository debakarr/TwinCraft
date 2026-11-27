import type { ViewKind } from "@/lib/formats/registry";

export type SettingScope = "global" | "view" | "session";

export type SettingKind =
  | "boolean"
  | "enum"
  | "number"
  | "string"
  | "color"
  | "font"
  | "keybinding"
  | "path"
  | "string-list";

export type ExportGroup =
  | "appearance"
  | "behavior"
  | "commands"
  | "formats"
  | "sessions"
  | "profiles"
  | "state";

export const EXPORT_GROUPS: readonly ExportGroup[] = [
  "appearance",
  "behavior",
  "commands",
  "formats",
  "sessions",
  "profiles",
  "state",
] as const;

export type SettingsCategoryId =
  | "startup"
  | "tabs-windows"
  | "appearance"
  | "folder-views"
  | "file-views"
  | "file-formats"
  | "text-editing"
  | "next-difference"
  | "backups"
  | "file-operations"
  | "archives"
  | "commands"
  | "open-with"
  | "privacy-storage"
  | "advanced";

export interface SettingsCategoryDefinition {
  id: SettingsCategoryId;
  labelKey: string;
  descriptionKey: string;
  /** Lucide icon name resolved by the UI layer. */
  icon: string;
  order: number;
}

export const SETTINGS_CATEGORIES: readonly SettingsCategoryDefinition[] = [
  {
    id: "startup",
    labelKey: "settings.category.startup.label",
    descriptionKey: "settings.category.startup.description",
    icon: "Power",
    order: 1,
  },
  {
    id: "tabs-windows",
    labelKey: "settings.category.tabs-windows.label",
    descriptionKey: "settings.category.tabs-windows.description",
    icon: "AppWindow",
    order: 2,
  },
  {
    id: "appearance",
    labelKey: "settings.category.appearance.label",
    descriptionKey: "settings.category.appearance.description",
    icon: "Palette",
    order: 3,
  },
  {
    id: "folder-views",
    labelKey: "settings.category.folder-views.label",
    descriptionKey: "settings.category.folder-views.description",
    icon: "Folder",
    order: 4,
  },
  {
    id: "file-views",
    labelKey: "settings.category.file-views.label",
    descriptionKey: "settings.category.file-views.description",
    icon: "FileCode",
    order: 5,
  },
  {
    id: "file-formats",
    labelKey: "settings.category.file-formats.label",
    descriptionKey: "settings.category.file-formats.description",
    icon: "FileCog",
    order: 6,
  },
  {
    id: "text-editing",
    labelKey: "settings.category.text-editing.label",
    descriptionKey: "settings.category.text-editing.description",
    icon: "PenLine",
    order: 7,
  },
  {
    id: "next-difference",
    labelKey: "settings.category.next-difference.label",
    descriptionKey: "settings.category.next-difference.description",
    icon: "ArrowDownUp",
    order: 7,
  },
  {
    id: "backups",
    labelKey: "settings.category.backups.label",
    descriptionKey: "settings.category.backups.description",
    icon: "ArchiveRestore",
    order: 8,
  },
  {
    id: "file-operations",
    labelKey: "settings.category.file-operations.label",
    descriptionKey: "settings.category.file-operations.description",
    icon: "FileCheck",
    order: 9,
  },
  {
    id: "archives",
    labelKey: "settings.category.archives.label",
    descriptionKey: "settings.category.archives.description",
    icon: "Package",
    order: 10,
  },
  {
    id: "commands",
    labelKey: "settings.category.commands.label",
    descriptionKey: "settings.category.commands.description",
    icon: "Keyboard",
    order: 11,
  },
  {
    id: "open-with",
    labelKey: "settings.category.open-with.label",
    descriptionKey: "settings.category.open-with.description",
    icon: "ExternalLink",
    order: 12,
  },
  {
    id: "privacy-storage",
    labelKey: "settings.category.privacy-storage.label",
    descriptionKey: "settings.category.privacy-storage.description",
    icon: "Shield",
    order: 13,
  },
  {
    id: "advanced",
    labelKey: "settings.category.advanced.label",
    descriptionKey: "settings.category.advanced.description",
    icon: "Sliders",
    order: 14,
  },
] as const;

const CATEGORY_ID_SET: ReadonlySet<string> = new Set(SETTINGS_CATEGORIES.map((c) => c.id));

export function isValidCategoryId(value: string): value is SettingsCategoryId {
  return CATEGORY_ID_SET.has(value);
}

export interface SettingOption<T = string> {
  value: T;
  labelKey: string;
  descriptionKey?: string;
}

export interface FontSettingValue {
  family: string;
  size: number;
  weight: number;
}

export interface SettingConstraints {
  min?: number;
  max?: number;
  step?: number;
  maxLength?: number;
  pattern?: string;
  unitKey?: string;
  maxItems?: number;
}

export interface SettingDefinition<T = unknown> {
  /** Stable dotted id, e.g. "appearance.theme", "fileOps.confirmDelete". */
  id: string;
  category: SettingsCategoryId;
  /** Optional subsection header message key inside the category. */
  subsectionKey?: string;
  labelKey: string;
  descriptionKey: string;
  kind: SettingKind;
  scope: SettingScope;
  defaultValue: T;
  options?: readonly SettingOption<T>[];
  constraints?: SettingConstraints;
  /** Optional views this setting applies to when scope is "view" or "session". */
  views?: readonly ViewKind[];
  /** Only show under an "Advanced" disclosure. */
  advanced?: boolean;
  /** Changing this requires an app restart or a view reload. */
  requiresRestart?: boolean;
  /** Import/export group, used for selective packages. */
  exportGroup: ExportGroup;
  /** Return a normalized value or throw a SettingsValidationError with a message key. */
  validate?: (value: unknown) => T;
  /** Migrate an older stored value. Return undefined to use the default. */
  migrate?: (old: unknown, fromVersion: number) => T | undefined;
}

export class SettingsValidationError extends Error {
  readonly code: string;
  readonly messageKey: string;
  readonly params?: Record<string, string | number>;
  readonly settingId?: string;

  constructor(
    messageKey: string,
    opts?: {
      code?: string;
      params?: Record<string, string | number>;
      settingId?: string;
    }
  ) {
    super(messageKey);
    this.name = "SettingsValidationError";
    this.code = opts?.code ?? "invalid_value";
    this.messageKey = messageKey;
    this.params = opts?.params;
    this.settingId = opts?.settingId;
  }
}

export class SettingsScopeError extends Error {
  readonly messageKey = "settings.error.globalScopeOnly";
  readonly settingId: string;
  readonly attemptedScope: "view" | "session";

  constructor(settingId: string, attemptedScope: "view" | "session") {
    super(`Setting "${settingId}" is global-only and cannot be overridden at ${attemptedScope} scope.`);
    this.name = "SettingsScopeError";
    this.settingId = settingId;
    this.attemptedScope = attemptedScope;
  }
}

const HEX_COLOR_RE = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const KEYBINDING_MODIFIERS = new Set(["Mod", "Ctrl", "Cmd", "Alt", "Shift", "Meta"]);
const SAFE_KEY_RE = /^([A-Za-z0-9]|F([1-9]|1[0-2])|Arrow(Up|Down|Left|Right)|Enter|Escape|Tab|Space|Backspace|Delete|Home|End|PageUp|PageDown|[,.;/'[\]\\`\-=+])$/;

function isForbiddenRuntimeValue(value: unknown, seen = new WeakSet<object>()): boolean {
  if (value === null || value === undefined) return false;
  const type = typeof value;
  if (type === "function" || type === "symbol" || type === "bigint") return true;
  if (type !== "object") return false;

  if (
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    (typeof Blob !== "undefined" && value instanceof Blob) ||
    (typeof File !== "undefined" && value instanceof File)
  ) {
    return true;
  }

  const obj = value as object;
  if (seen.has(obj)) return true;
  seen.add(obj);

  const proto = Object.getPrototypeOf(obj);
  if (!Array.isArray(obj) && proto !== Object.prototype && proto !== null) {
    return true;
  }

  if (Array.isArray(obj)) {
    for (const item of obj) {
      if (isForbiddenRuntimeValue(item, seen)) return true;
    }
  } else {
    for (const v of Object.values(obj as Record<string, unknown>)) {
      if (isForbiddenRuntimeValue(v, seen)) return true;
    }
  }
  return false;
}

export function cloneSettingValue<T>(value: T): T {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneSettingValue(item)) as unknown as T;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = cloneSettingValue(v);
  }
  return out as T;
}

export function settingValuesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!settingValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (
      !settingValuesEqual(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k]
      )
    ) {
      return false;
    }
  }
  return true;
}

function hasControlChars(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

export function validateKeybindingChord(raw: string): boolean {
  if (raw === "") return true; // unbound is valid
  if (raw.length > 64 || hasControlChars(raw)) return false;
  const parts = raw.split("+").filter((p) => p.length > 0);
  if (parts.length === 0 || parts.length > 5) return false;
  const key = parts[parts.length - 1];
  if (!SAFE_KEY_RE.test(key)) return false;
  const seenMods = new Set<string>();
  for (let i = 0; i < parts.length - 1; i++) {
    const mod = parts[i];
    if (!KEYBINDING_MODIFIERS.has(mod) || seenMods.has(mod)) return false;
    seenMods.add(mod);
  }
  return true;
}

export function validateSettingValue<T>(def: SettingDefinition<T>, value: unknown): T {
  if (isForbiddenRuntimeValue(value)) {
    throw new SettingsValidationError("settings.validation.nonSerializable", {
      code: "non_serializable",
      settingId: def.id,
    });
  }

  let normalized: unknown = value;

  switch (def.kind) {
    case "boolean": {
      if (typeof value !== "boolean") {
        throw new SettingsValidationError("settings.validation.expectedBoolean", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      normalized = value;
      break;
    }
    case "enum": {
      const options = def.options ?? [];
      const matched = options.find((opt) => Object.is(opt.value, value));
      if (!matched) {
        throw new SettingsValidationError("settings.validation.invalidOption", {
          code: "invalid_option",
          settingId: def.id,
        });
      }
      normalized = matched.value;
      break;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw new SettingsValidationError("settings.validation.expectedNumber", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      const c = def.constraints;
      if (c?.min !== undefined && value < c.min) {
        throw new SettingsValidationError("settings.validation.numberMin", {
          code: "out_of_range",
          params: { min: c.min },
          settingId: def.id,
        });
      }
      if (c?.max !== undefined && value > c.max) {
        throw new SettingsValidationError("settings.validation.numberMax", {
          code: "out_of_range",
          params: { max: c.max },
          settingId: def.id,
        });
      }
      normalized = value;
      break;
    }
    case "string": {
      if (typeof value !== "string") {
        throw new SettingsValidationError("settings.validation.expectedString", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      const c = def.constraints;
      if (c?.maxLength !== undefined && value.length > c.maxLength) {
        throw new SettingsValidationError("settings.validation.maxLength", {
          code: "max_length",
          params: { max: c.maxLength },
          settingId: def.id,
        });
      }
      if (c?.pattern) {
        const re = new RegExp(c.pattern);
        if (!re.test(value)) {
          throw new SettingsValidationError("settings.validation.patternMismatch", {
            code: "pattern_mismatch",
            settingId: def.id,
          });
        }
      }
      normalized = value;
      break;
    }
    case "path": {
      if (typeof value !== "string") {
        throw new SettingsValidationError("settings.validation.expectedPath", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      if (hasControlChars(value)) {
        throw new SettingsValidationError("settings.validation.invalidPathChars", {
          code: "invalid_path",
          settingId: def.id,
        });
      }
      const maxLen = def.constraints?.maxLength ?? 1024;
      if (value.length > maxLen) {
        throw new SettingsValidationError("settings.validation.maxLength", {
          code: "max_length",
          params: { max: maxLen },
          settingId: def.id,
        });
      }
      normalized = value.trim();
      break;
    }
    case "color": {
      if (typeof value !== "string") {
        throw new SettingsValidationError("settings.validation.expectedColor", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      const trimmed = value.trim();
      if (trimmed !== "auto" && !HEX_COLOR_RE.test(trimmed)) {
        throw new SettingsValidationError("settings.validation.invalidColor", {
          code: "invalid_color",
          settingId: def.id,
        });
      }
      normalized = trimmed.toLowerCase();
      break;
    }
    case "font": {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new SettingsValidationError("settings.validation.expectedFont", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      const f = value as Record<string, unknown>;
      if (typeof f.family !== "string" || f.family.trim().length === 0 || f.family.length > 200) {
        throw new SettingsValidationError("settings.validation.invalidFontFamily", {
          code: "invalid_font",
          settingId: def.id,
        });
      }
      if (hasControlChars(f.family)) {
        throw new SettingsValidationError("settings.validation.invalidFontFamily", {
          code: "invalid_font",
          settingId: def.id,
        });
      }
      const minSize = def.constraints?.min ?? 8;
      const maxSize = def.constraints?.max ?? 32;
      if (typeof f.size !== "number" || !Number.isFinite(f.size) || f.size < minSize || f.size > maxSize) {
        throw new SettingsValidationError("settings.validation.invalidFontSize", {
          code: "out_of_range",
          params: { min: minSize, max: maxSize },
          settingId: def.id,
        });
      }
      if (
        typeof f.weight !== "number" ||
        !Number.isFinite(f.weight) ||
        f.weight < 100 ||
        f.weight > 900 ||
        f.weight % 100 !== 0
      ) {
        throw new SettingsValidationError("settings.validation.invalidFontWeight", {
          code: "invalid_font",
          settingId: def.id,
        });
      }
      normalized = {
        family: f.family.trim(),
        size: f.size,
        weight: f.weight,
      } satisfies FontSettingValue;
      break;
    }
    case "keybinding": {
      if (typeof value !== "string" || !validateKeybindingChord(value.trim())) {
        throw new SettingsValidationError("settings.validation.invalidKeybinding", {
          code: "invalid_keybinding",
          settingId: def.id,
        });
      }
      normalized = value.trim();
      break;
    }
    case "string-list": {
      if (!Array.isArray(value)) {
        throw new SettingsValidationError("settings.validation.expectedStringList", {
          code: "type_mismatch",
          settingId: def.id,
        });
      }
      const maxItems = def.constraints?.maxItems ?? 200;
      if (value.length > maxItems) {
        throw new SettingsValidationError("settings.validation.tooManyItems", {
          code: "max_items",
          params: { max: maxItems },
          settingId: def.id,
        });
      }
      const maxLen = def.constraints?.maxLength ?? 256;
      const out: string[] = [];
      for (const item of value) {
        if (typeof item !== "string" || hasControlChars(item) || item.length > maxLen) {
          throw new SettingsValidationError("settings.validation.invalidListItem", {
            code: "invalid_list_item",
            settingId: def.id,
          });
        }
        const trimmed = item.trim();
        if (trimmed.length > 0) out.push(trimmed);
      }
      normalized = out;
      break;
    }
  }

  if (def.validate) {
    normalized = def.validate(normalized);
  }

  return cloneSettingValue(normalized as T);
}

export interface SettingsRegistry {
  get(id: string): SettingDefinition | undefined;
  list(): readonly SettingDefinition[];
  byCategory(category: SettingsCategoryId): readonly SettingDefinition[];
  register(def: SettingDefinition): void;
}

export function createSettingsRegistry(
  initial: readonly SettingDefinition[]
): SettingsRegistry {
  const map = new Map<string, SettingDefinition>();
  for (const def of initial) {
    if (map.has(def.id)) {
      throw new Error(`Duplicate setting definition id: "${def.id}"`);
    }
    map.set(def.id, def);
  }
  return {
    get: (id) => map.get(id),
    list: () => Array.from(map.values()),
    byCategory: (category) => Array.from(map.values()).filter((d) => d.category === category),
    register: (def) => {
      if (map.has(def.id)) {
        throw new Error(`Duplicate setting definition id: "${def.id}"`);
      }
      map.set(def.id, def);
    },
  };
}
