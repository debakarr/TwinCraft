import { BUILTIN_SETTINGS } from "./definitions";
import {
  cloneSettingValue,
  EXPORT_GROUPS,
  settingValuesEqual,
  validateSettingValue,
  type ExportGroup,
  type SettingDefinition,
} from "./schema";
import type { SettingsSnapshot } from "./resolve";

import { LEGACY_SETTINGS_PACKAGE_FORMAT } from "@/lib/legacyNames";

export interface SettingsPackageGroupPayload {
  global?: Record<string, unknown>;
  byView?: Record<string, Record<string, unknown>>;
}

export interface SettingsPackage {
  format: "twincraft-settings";
  version: 1;
  createdAt: string;
  appVersion: string;
  groups: Partial<Record<ExportGroup, SettingsPackageGroupPayload>>;
  /** Never exported unless explicitly opted in (not supported by default). */
  secrets?: never;
}

export interface ImportIssue {
  messageKey: string;
  settingId?: string;
  detail?: string;
}

export interface ImportChangeItem {
  id: string;
  view?: string;
  kind: "added" | "changed" | "removed" | "conflict";
  from: unknown;
  to: unknown;
}

export interface ImportPreview {
  ok: boolean;
  errors: ImportIssue[];
  warnings: ImportIssue[];
  changes: ImportChangeItem[];
  skippedExternalCommands: string[];
  sanitizedState: {
    global: Record<string, unknown>;
    byView: Record<string, Record<string, unknown>>;
  };
}

export interface ImportReport {
  ok: boolean;
  appliedCount: number;
  skippedCount: number;
  conflictCount: number;
  backupCreated: boolean;
  warnings: ImportIssue[];
  errors: ImportIssue[];
}

const VALID_EXPORT_GROUP_SET: ReadonlySet<string> = new Set(EXPORT_GROUPS);
const SECRET_KEY_RE =
  /(secret|token|password|passwd|credential|apikey|api_key|private_key|auth_?token|bearer)/i;
/** Setting IDs that launch external executables; skipped on untrusted import by default. */
const EXTERNAL_COMMAND_SETTING_IDS = new Set([
  "openWith.externalEditorPath",
  "openWith.externalEditorArgs",
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

function containsSecretKey(key: string): boolean {
  return SECRET_KEY_RE.test(key);
}

/**
 * Build an exportable `SettingsPackage` containing only the selected export groups.
 * Never exports secrets, credentials, external handles, or file contents.
 */
export function exportSettingsPackage(
  snapshot: Pick<SettingsSnapshot, "global" | "byView">,
  groups: readonly ExportGroup[],
  appVersion: string,
  defs: readonly SettingDefinition[] = BUILTIN_SETTINGS
): SettingsPackage {
  const selected = new Set<ExportGroup>(groups.filter((g) => VALID_EXPORT_GROUP_SET.has(g)));
  const defById = new Map(defs.map((d) => [d.id, d]));
  const pkgGroups: Partial<Record<ExportGroup, SettingsPackageGroupPayload>> = {};

  const ensureGroup = (group: ExportGroup): SettingsPackageGroupPayload => {
    if (!pkgGroups[group]) pkgGroups[group] = {};
    return pkgGroups[group]!;
  };

  for (const [id, rawVal] of Object.entries(snapshot.global ?? {})) {
    if (isUnsafeKey(id) || containsSecretKey(id) || rawVal === undefined) continue;
    const def = defById.get(id);
    if (!def || !selected.has(def.exportGroup)) continue;
    try {
      const valid = validateSettingValue(def, rawVal);
      const bucket = ensureGroup(def.exportGroup);
      if (!bucket.global) bucket.global = {};
      bucket.global[id] = valid;
    } catch {
      // Never export invalid values.
    }
  }

  for (const [viewKey, viewVals] of Object.entries(snapshot.byView ?? {})) {
    if (isUnsafeKey(viewKey) || !isPlainRecord(viewVals)) continue;
    for (const [id, rawVal] of Object.entries(viewVals)) {
      if (isUnsafeKey(id) || containsSecretKey(id) || rawVal === undefined) continue;
      const def = defById.get(id);
      if (!def || def.scope === "global" || !selected.has(def.exportGroup)) continue;
      try {
        const valid = validateSettingValue(def, rawVal);
        const bucket = ensureGroup(def.exportGroup);
        if (!bucket.byView) bucket.byView = {};
        if (!bucket.byView[viewKey]) bucket.byView[viewKey] = {};
        bucket.byView[viewKey][id] = valid;
      } catch {
        // Never export invalid values.
      }
    }
  }

  return {
    format: "twincraft-settings",
    version: 1,
    createdAt: new Date().toISOString(),
    appVersion,
    groups: pkgGroups,
  };
}

export interface PreviewImportOptions {
  /** Explicitly opt in to importing external command paths/args. Default: false. */
  allowExternalCommands?: boolean;
}

/**
 * Validate an untrusted settings package (JSON string or object) against the
 * schema and compute a full change & conflict preview without mutating state.
 */
export function previewSettingsImport(
  rawInput: unknown,
  current: Pick<SettingsSnapshot, "global" | "byView">,
  mode: "merge" | "replace",
  defs: readonly SettingDefinition[] = BUILTIN_SETTINGS,
  options: PreviewImportOptions = {}
): ImportPreview {
  const errors: ImportIssue[] = [];
  const warnings: ImportIssue[] = [];
  const skippedExternalCommands: string[] = [];
  const emptyResult = (errList: ImportIssue[]): ImportPreview => ({
    ok: false,
    errors: errList,
    warnings,
    changes: [],
    skippedExternalCommands,
    sanitizedState: {
      global: cloneSettingValue(current.global),
      byView: cloneSettingValue(current.byView),
    },
  });

  let parsed: unknown = rawInput;
  if (typeof rawInput === "string") {
    try {
      parsed = JSON.parse(rawInput) as unknown;
    } catch (err) {
      return emptyResult([
        {
          messageKey: "settings.import.invalidFormat",
          detail: err instanceof Error ? err.message : String(err),
        },
      ]);
    }
  }

  if (!isPlainRecord(parsed)) {
    return emptyResult([{ messageKey: "settings.import.invalidFormat" }]);
  }
  if (parsed.format !== "twincraft-settings" && parsed.format !== LEGACY_SETTINGS_PACKAGE_FORMAT) {
    return emptyResult([{ messageKey: "settings.import.invalidFormat" }]);
  }
  if (parsed.version !== 1) {
    return emptyResult([{ messageKey: "settings.import.unsupportedVersion" }]);
  }
  if (!isPlainRecord(parsed.groups)) {
    return emptyResult([{ messageKey: "settings.import.invalidFormat" }]);
  }
  if ("secrets" in parsed && parsed.secrets !== undefined) {
    warnings.push({ messageKey: "settings.import.secretRejected", settingId: "secrets" });
  }

  const defById = new Map(defs.map((d) => [d.id, d]));
  const incomingGlobal: Record<string, unknown> = {};
  const incomingByView: Record<string, Record<string, unknown>> = {};

  const inspectEntry = (
    id: string,
    rawVal: unknown,
    target: Record<string, unknown>,
    isViewScoped: boolean
  ) => {
    if (isUnsafeKey(id)) return;
    if (containsSecretKey(id)) {
      warnings.push({ messageKey: "settings.import.secretRejected", settingId: id });
      return;
    }
    if (!options.allowExternalCommands && EXTERNAL_COMMAND_SETTING_IDS.has(id)) {
      skippedExternalCommands.push(id);
      warnings.push({ messageKey: "settings.import.externalCommandSkipped", settingId: id });
      return;
    }
    const def = defById.get(id);
    if (!def) {
      warnings.push({
        messageKey: "settings.import.invalidSetting",
        settingId: id,
        detail: "Unknown setting id",
      });
      return;
    }
    if (isViewScoped && def.scope === "global") {
      warnings.push({
        messageKey: "settings.error.globalScopeOnly",
        settingId: id,
      });
      return;
    }
    try {
      target[id] = validateSettingValue(def, rawVal);
    } catch (err) {
      warnings.push({
        messageKey: "settings.import.invalidSetting",
        settingId: id,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  };

  for (const [groupKey, payload] of Object.entries(parsed.groups)) {
    if (isUnsafeKey(groupKey)) continue;
    if (!VALID_EXPORT_GROUP_SET.has(groupKey)) {
      warnings.push({
        messageKey: "settings.import.invalidSetting",
        settingId: groupKey,
        detail: "Unknown export group",
      });
      continue;
    }
    if (!isPlainRecord(payload)) {
      warnings.push({
        messageKey: "settings.import.invalidSetting",
        settingId: groupKey,
      });
      continue;
    }

    if (isPlainRecord(payload.global)) {
      for (const [id, rawVal] of Object.entries(payload.global)) {
        inspectEntry(id, rawVal, incomingGlobal, false);
      }
    }
    if (isPlainRecord(payload.byView)) {
      for (const [viewKey, viewBucket] of Object.entries(payload.byView)) {
        if (isUnsafeKey(viewKey) || !isPlainRecord(viewBucket)) continue;
        if (!incomingByView[viewKey]) incomingByView[viewKey] = {};
        for (const [id, rawVal] of Object.entries(viewBucket)) {
          inspectEntry(id, rawVal, incomingByView[viewKey], true);
        }
        if (Object.keys(incomingByView[viewKey]).length === 0) {
          delete incomingByView[viewKey];
        }
      }
    }
  }

  // Compute target state + diff preview
  const nextGlobal: Record<string, unknown> =
    mode === "replace" ? { ...incomingGlobal } : { ...cloneSettingValue(current.global), ...incomingGlobal };

  const nextByView: Record<string, Record<string, unknown>> =
    mode === "replace" ? {} : cloneSettingValue(current.byView);

  for (const [viewKey, bucket] of Object.entries(incomingByView)) {
    nextByView[viewKey] =
      mode === "replace" ? { ...bucket } : { ...(nextByView[viewKey] ?? {}), ...bucket };
  }

  const changes: ImportChangeItem[] = [];

  // Diff global keys
  const allGlobalIds = new Set([...Object.keys(current.global), ...Object.keys(nextGlobal)]);
  for (const id of allGlobalIds) {
    const def = defById.get(id);
    const hasOld = Object.prototype.hasOwnProperty.call(current.global, id);
    const hasNew = Object.prototype.hasOwnProperty.call(nextGlobal, id);
    const oldVal = hasOld ? current.global[id] : def?.defaultValue;
    const newVal = hasNew ? nextGlobal[id] : def?.defaultValue;
    if (settingValuesEqual(oldVal, newVal) && hasOld === hasNew) continue;
    if (!hasOld && hasNew) {
      changes.push({ id, kind: "added", from: def?.defaultValue, to: newVal });
    } else if (hasOld && !hasNew) {
      changes.push({ id, kind: "removed", from: oldVal, to: def?.defaultValue });
    } else {
      const isConflict = hasOld && hasNew && !settingValuesEqual(oldVal, def?.defaultValue);
      changes.push({
        id,
        kind: isConflict ? "conflict" : "changed",
        from: oldVal,
        to: newVal,
      });
    }
  }

  // Diff per-view keys
  const allViews = new Set([...Object.keys(current.byView), ...Object.keys(nextByView)]);
  for (const view of allViews) {
    const curBucket = current.byView[view] ?? {};
    const nxtBucket = nextByView[view] ?? {};
    const allIds = new Set([...Object.keys(curBucket), ...Object.keys(nxtBucket)]);
    for (const id of allIds) {
      const def = defById.get(id);
      const hasOld = Object.prototype.hasOwnProperty.call(curBucket, id);
      const hasNew = Object.prototype.hasOwnProperty.call(nxtBucket, id);
      const oldVal = hasOld ? curBucket[id] : undefined;
      const newVal = hasNew ? nxtBucket[id] : undefined;
      if (settingValuesEqual(oldVal, newVal) && hasOld === hasNew) continue;
      if (!hasOld && hasNew) {
        changes.push({ id, view, kind: "added", from: def?.defaultValue, to: newVal });
      } else if (hasOld && !hasNew) {
        changes.push({ id, view, kind: "removed", from: oldVal, to: def?.defaultValue });
      } else {
        changes.push({ id, view, kind: "conflict", from: oldVal, to: newVal });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    changes,
    skippedExternalCommands,
    sanitizedState: {
      global: nextGlobal,
      byView: nextByView,
    },
  };
}
