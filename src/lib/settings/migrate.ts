import { BUILTIN_SETTINGS } from "./definitions";
import {
  cloneSettingValue,
  SettingsValidationError,
  validateSettingValue,
  type SettingDefinition,
} from "./schema";

export const SETTINGS_VERSION = 1;
export const SETTINGS_STORAGE_KEY = "diverge.settings";
export const SETTINGS_BACKUP_KEY = "diverge.settings.backup";

export interface PersistedSettingsV1 {
  version: 1;
  global: Record<string, unknown>;
  byView: Record<string, Record<string, unknown>>;
  /** Unknown keys preserved across upgrades until explicitly cleaned up. */
  legacy?: Record<string, unknown>;
}

export interface MigrationWarning {
  code: string;
  messageKey: string;
  settingId?: string;
  detail?: string;
}

export interface SettingsMigrationResult {
  data: PersistedSettingsV1;
  warnings: MigrationWarning[];
  failed: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isUnsafeKey(key: string): boolean {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function createEmptyPersistedSettings(): PersistedSettingsV1 {
  return {
    version: SETTINGS_VERSION,
    global: {},
    byView: {},
  };
}

function validateAndPlace(
  target: Record<string, unknown>,
  id: string,
  rawValue: unknown,
  def: SettingDefinition,
  fromVersion: number,
  warnings: MigrationWarning[],
  isViewScoped: boolean
): void {
  if (rawValue === undefined) return;
  if (isViewScoped && def.scope === "global") {
    warnings.push({
      code: "scope_violation",
      messageKey: "settings.error.globalScopeOnly",
      settingId: id,
    });
    return;
  }

  let candidate = rawValue;
  if (def.migrate && fromVersion < SETTINGS_VERSION) {
    try {
      const migrated = def.migrate(rawValue, fromVersion);
      if (migrated === undefined) return;
      candidate = migrated;
    } catch (err) {
      warnings.push({
        code: "migrate_error",
        messageKey: "settings.migration.corruptValue",
        settingId: id,
        detail: err instanceof Error ? err.message : String(err),
      });
      return;
    }
  }

  try {
    target[id] = validateSettingValue(def, candidate);
  } catch (err) {
    warnings.push({
      code: err instanceof SettingsValidationError ? err.code : "corrupt_value",
      messageKey: "settings.migration.corruptValue",
      settingId: id,
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Migrate raw settings from version 0 (legacy `beyond-compare-store` session blob)
 * or version 1+ into the canonical `PersistedSettingsV1` shape.
 *
 * - Never throws on corrupt individual values (replaces with defaults + warning).
 * - Preserves unknown keys in `legacy`.
 */
export function migrateSettings(
  raw: unknown,
  fromVersion: number,
  defs: readonly SettingDefinition[] = BUILTIN_SETTINGS
): SettingsMigrationResult {
  const warnings: MigrationWarning[] = [];
  const defById = new Map(defs.map((d) => [d.id, d]));

  if (!isPlainRecord(raw)) {
    warnings.push({
      code: "corrupt_payload",
      messageKey: "settings.migration.corruptPayload",
    });
    return {
      data: createEmptyPersistedSettings(),
      warnings,
      failed: true,
    };
  }

  const globalOut: Record<string, unknown> = {};
  const byViewOut: Record<string, Record<string, unknown>> = {};
  const legacyOut: Record<string, unknown> = {};

  // v0: legacy appStore persisted blob ({ theme, fontSize, autoRestore, folderOptions, textOptions, textDisplayDefaults, ... })
  if (fromVersion === 0) {
    const knownLegacyTop = new Set([
      "theme",
      "fontSize",
      "autoRestore",
      "folderOptions",
      "textOptions",
      "textDisplayDefaults",
      "comparisonRules",
      "sessions",
      "folders",
      "workspaces",
      "activeWorkspaceId",
      "tabs",
      "activeTabId",
      "navigation",
      "workspaceSearchQueries",
      "formatColumnLines",
      "version",
    ]);

    const trySetGlobal = (id: string, value: unknown) => {
      const def = defById.get(id);
      if (def) validateAndPlace(globalOut, id, value, def, 0, warnings, false);
    };

    if (raw.theme !== undefined) {
      trySetGlobal("appearance.theme", raw.theme);
    }
    if (raw.fontSize !== undefined) {
      trySetGlobal("appearance.fontSize", raw.fontSize);
    }
    if (raw.autoRestore !== undefined) {
      trySetGlobal("startup.restoreLastWorkspace", raw.autoRestore);
    }

    if (isPlainRecord(raw.folderOptions)) {
      const fo = raw.folderOptions;
      if (fo.include_hidden !== undefined) trySetGlobal("folder.includeHidden", fo.include_hidden);
      if (fo.include_subfolders !== undefined) {
        trySetGlobal("folder.includeSubfolders", fo.include_subfolders);
      }
      if (fo.respect_gitignore !== undefined) {
        trySetGlobal("folder.respectGitignore", fo.respect_gitignore);
      }
      if (fo.respect_case !== undefined) trySetGlobal("folder.respectCase", fo.respect_case);
      if (typeof fo.file_filter === "string" && fo.file_filter.length > 0) {
        trySetGlobal("folder.defaultFileFilter", fo.file_filter);
      }
      if (fo.content === "rules") {
        trySetGlobal("folder.defaultCriteria", "rules");
      } else if (fo.content === "binary" || fo.compare_contents === true) {
        trySetGlobal("folder.defaultCriteria", "binary");
      } else if (fo.content === "none" || fo.compare_contents === false) {
        trySetGlobal("folder.defaultCriteria", "timestamp-size");
      }
    }

    if (isPlainRecord(raw.textOptions)) {
      const to = raw.textOptions;
      if (to.ignore_whitespace !== undefined) {
        trySetGlobal("fileViews.ignoreWhitespace", to.ignore_whitespace);
      }
      if (to.ignore_case !== undefined) {
        trySetGlobal("fileViews.ignoreCase", to.ignore_case);
      }
      if (to.ignore_blank_lines !== undefined) {
        trySetGlobal("fileViews.ignoreBlankLines", to.ignore_blank_lines);
      }
    }

    if (isPlainRecord(raw.textDisplayDefaults)) {
      const td = raw.textDisplayDefaults;
      if (td.showWhitespace !== undefined || td.visibleWhitespace !== undefined) {
        trySetGlobal("fileViews.showWhitespace", td.showWhitespace ?? td.visibleWhitespace);
      }
      if (td.showLineNumbers !== undefined) {
        trySetGlobal("fileViews.showLineNumbers", td.showLineNumbers);
      }
      if (td.dimInactivePane !== undefined) {
        trySetGlobal("fileViews.dimInactivePane", td.dimInactivePane);
      }
      if (td.crosshatchBeyondEof !== undefined || td.eofCrosshatch !== undefined) {
        trySetGlobal("fileViews.eofCrosshatch", td.crosshatchBeyondEof ?? td.eofCrosshatch);
      }
      if (td.syntaxHighlighting !== undefined) {
        trySetGlobal("fileViews.syntaxHighlighting", td.syntaxHighlighting);
      }
      if (td.wordWrap !== undefined) {
        trySetGlobal("fileViews.wordWrap", td.wordWrap);
      }
      if (td.contextLines !== undefined) {
        trySetGlobal("textEditing.contextLines", td.contextLines);
      }
      if (td.fontSize !== undefined && raw.fontSize === undefined) {
        trySetGlobal("appearance.fontSize", td.fontSize);
      }
    }

    // Preserve unknown top-level keys from v0 payloads in legacy.
    for (const [k, v] of Object.entries(raw)) {
      if (isUnsafeKey(k) || knownLegacyTop.has(k)) continue;
      legacyOut[k] = cloneSettingValue(v);
    }

    return {
      data: {
        version: SETTINGS_VERSION,
        global: globalOut,
        byView: byViewOut,
        ...(Object.keys(legacyOut).length > 0 ? { legacy: legacyOut } : {}),
      },
      warnings,
      failed: false,
    };
  }

  // v1+: structured { version, global, byView, legacy? }
  if (isPlainRecord(raw.legacy)) {
    for (const [k, v] of Object.entries(raw.legacy)) {
      if (!isUnsafeKey(k)) legacyOut[k] = cloneSettingValue(v);
    }
  }

  if (raw.global !== undefined && !isPlainRecord(raw.global)) {
    warnings.push({
      code: "corrupt_global",
      messageKey: "settings.migration.corruptPayload",
    });
  } else if (isPlainRecord(raw.global)) {
    for (const [id, val] of Object.entries(raw.global)) {
      if (isUnsafeKey(id)) continue;
      const def = defById.get(id);
      if (!def) {
        legacyOut[id] = cloneSettingValue(val);
        continue;
      }
      validateAndPlace(globalOut, id, val, def, fromVersion, warnings, false);
    }
  }

  if (raw.byView !== undefined && !isPlainRecord(raw.byView)) {
    warnings.push({
      code: "corrupt_by_view",
      messageKey: "settings.migration.corruptPayload",
    });
  } else if (isPlainRecord(raw.byView)) {
    for (const [viewKey, bucket] of Object.entries(raw.byView)) {
      if (isUnsafeKey(viewKey) || !isPlainRecord(bucket)) continue;
      const viewTarget: Record<string, unknown> = {};
      for (const [id, val] of Object.entries(bucket)) {
        if (isUnsafeKey(id)) continue;
        const def = defById.get(id);
        if (!def) {
          legacyOut[`byView.${viewKey}.${id}`] = cloneSettingValue(val);
          continue;
        }
        validateAndPlace(viewTarget, id, val, def, fromVersion, warnings, true);
      }
      if (Object.keys(viewTarget).length > 0) {
        byViewOut[viewKey] = viewTarget;
      }
    }
  }

  return {
    data: {
      version: SETTINGS_VERSION,
      global: globalOut,
      byView: byViewOut,
      ...(Object.keys(legacyOut).length > 0 ? { legacy: legacyOut } : {}),
    },
    warnings,
    failed: false,
  };
}

/**
 * Safety net wrapper around `migrateSettings`. If parsing or migration throws
 * or detects an unusable payload, stores the raw payload in `diverge.settings.backup`
 * and returns defaults with a visible warning.
 */
export function safeMigrateSettings(
  raw: unknown,
  fromVersion: number,
  writeBackup?: (key: string, payload: string) => void,
  defs: readonly SettingDefinition[] = BUILTIN_SETTINGS
): SettingsMigrationResult {
  const backupRaw = () => {
    if (!writeBackup) return;
    try {
      const serialized =
        typeof raw === "string" ? raw : JSON.stringify({ version: fromVersion, raw });
      writeBackup(SETTINGS_BACKUP_KEY, serialized);
    } catch {
      try {
        writeBackup(SETTINGS_BACKUP_KEY, String(raw));
      } catch {
        // Best-effort backup; never throw during recovery.
      }
    }
  };

  try {
    const parsed = typeof raw === "string" ? (JSON.parse(raw) as unknown) : raw;
    const res = migrateSettings(parsed, fromVersion, defs);
    if (res.failed) {
      backupRaw();
    }
    return res;
  } catch (err) {
    backupRaw();
    return {
      data: createEmptyPersistedSettings(),
      warnings: [
        {
          code: "migration_exception",
          messageKey: "settings.migration.corruptPayload",
          detail: err instanceof Error ? err.message : String(err),
        },
      ],
      failed: true,
    };
  }
}
