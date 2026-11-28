/**
 * One-time import of data saved under the storage keys of earlier product names.
 *
 * This file and `src/lib/legacyNames.ts` are the only places that may contain the
 * old key literals: the import cannot work without them.
 *
 * Rules (see issue #83):
 * - Additive only. Old keys are never deleted, truncated or overwritten, so a
 *   downgrade to an older build still finds its data.
 * - A new key wins whenever it already holds usable data.
 * - Version upgrades of a payload stay with each store's own `migrate()`.
 *
 * App state candidates, newest first: the previous name's key, then the key from
 * before that rename.
 */
import {
  LEGACY_APP_BACKUP_KEY,
  LEGACY_APP_STORAGE_KEY,
  LEGACY_STORAGE_PREFIX,
} from "@/lib/legacyNames";

export const STORAGE_KEY = "twincraft.app.v1";
export const BACKUP_KEY = "twincraft.app.v1.backup";
export const LEGACY_STORAGE_KEY = "beyond-compare-store";
export const LEGACY_BACKUP_KEY = "beyond-compare-store-backup";

const NEW_PREFIX = "twincraft.";

interface RawStorage {
  getItem(name: string): string | null | Promise<string | null>;
  setItem(name: string, value: string): void;
  /** Present on localStorage; enables importing every legacy-prefixed key. */
  readonly length?: number;
  key?(index: number): string | null;
}

export interface LegacyImportResult {
  /** True when legacy app state was copied to the new key. */
  imported: boolean;
  /** True when a corrupt new-key payload was preserved under the backup key first. */
  preservedCorrupt: boolean;
  /** True when a legacy backup was copied to the new backup key. */
  importedBackup: boolean;
  /** Number of other legacy-prefixed keys copied (settings, layout, activity, ...). */
  importedOther: number;
}

function readString(storage: RawStorage, key: string): string | null {
  try {
    const value = storage.getItem(key);
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function isValidJson(value: string): boolean {
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

function write(storage: RawStorage, key: string, value: string): boolean {
  try {
    storage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function firstValidJson(storage: RawStorage, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = readString(storage, key);
    if (value !== null && isValidJson(value)) return value;
  }
  return null;
}

function legacyPrefixedKeys(storage: RawStorage): string[] {
  const out: string[] = [];
  try {
    const n = storage.length ?? 0;
    for (let i = 0; i < n; i++) {
      const k = storage.key?.(i);
      if (typeof k === "string" && k.startsWith(LEGACY_STORAGE_PREFIX)) out.push(k);
    }
  } catch {
    // Storage that cannot enumerate keys only gets the app-state import.
  }
  return out;
}

/**
 * Copy legacy data to the new keys where the new keys hold nothing usable.
 * Safe to call on every boot: it does nothing once the new keys are valid.
 */
export function importLegacyAppStorage(storage: RawStorage): LegacyImportResult {
  const result: LegacyImportResult = {
    imported: false,
    preservedCorrupt: false,
    importedBackup: false,
    importedOther: 0,
  };

  const current = readString(storage, STORAGE_KEY);
  if (current === null || !isValidJson(current)) {
    const legacy = firstValidJson(storage, [LEGACY_APP_STORAGE_KEY, LEGACY_STORAGE_KEY]);
    if (legacy !== null) {
      // Keep a corrupt new-key payload for recovery before replacing it.
      if (current !== null && readString(storage, BACKUP_KEY) === null) {
        result.preservedCorrupt = write(storage, BACKUP_KEY, current);
      }
      result.imported = write(storage, STORAGE_KEY, legacy);
    }
  }

  if (readString(storage, BACKUP_KEY) === null) {
    const legacyBackup =
      readString(storage, LEGACY_APP_BACKUP_KEY) ?? readString(storage, LEGACY_BACKUP_KEY);
    if (legacyBackup !== null) {
      result.importedBackup = write(storage, BACKUP_KEY, legacyBackup);
    }
  }

  // Everything else saved under the previous prefix (settings, layout, activity, ...).
  for (const key of legacyPrefixedKeys(storage)) {
    if (key === LEGACY_APP_STORAGE_KEY || key === LEGACY_APP_BACKUP_KEY) continue;
    const target = NEW_PREFIX + key.slice(LEGACY_STORAGE_PREFIX.length);
    if (readString(storage, target) !== null) continue;
    const value = readString(storage, key);
    if (value !== null && write(storage, target, value)) result.importedOther++;
  }

  return result;
}
