/**
 * One-time import of app state saved under the storage keys used before the
 * rename to Diverge.
 *
 * This file and `scripts/check-legacy-names.mjs` are the only places that may
 * contain the old key literals: the import cannot work without them.
 *
 * Rules (see issue #83):
 * - Additive only. The old keys are never deleted, truncated or overwritten, so
 *   a downgrade to an older build still finds its data.
 * - The new key wins when it holds valid JSON.
 * - Version upgrades of the payload stay with the normal persist `migrate()`.
 */

export const STORAGE_KEY = "diverge.app.v1";
export const BACKUP_KEY = "diverge.app.v1.backup";
export const LEGACY_STORAGE_KEY = "beyond-compare-store";
export const LEGACY_BACKUP_KEY = "beyond-compare-store-backup";

interface RawStorage {
  getItem(name: string): string | null | Promise<string | null>;
  setItem(name: string, value: string): void;
}

export interface LegacyImportResult {
  /** True when the legacy state was copied to the new key. */
  imported: boolean;
  /** True when a corrupt new-key payload was preserved under the backup key first. */
  preservedCorrupt: boolean;
  /** True when the legacy backup was copied to the new backup key. */
  importedBackup: boolean;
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

/**
 * Copy legacy app state to the new key when the new key has no usable data.
 * Safe to call on every boot: it does nothing once the new key is valid.
 */
export function importLegacyAppStorage(storage: RawStorage): LegacyImportResult {
  const result: LegacyImportResult = { imported: false, preservedCorrupt: false, importedBackup: false };

  const current = readString(storage, STORAGE_KEY);
  if (current === null || !isValidJson(current)) {
    const legacy = readString(storage, LEGACY_STORAGE_KEY);
    if (legacy !== null && isValidJson(legacy)) {
      // Keep a corrupt new-key payload for recovery before replacing it.
      if (current !== null && readString(storage, BACKUP_KEY) === null) {
        result.preservedCorrupt = write(storage, BACKUP_KEY, current);
      }
      result.imported = write(storage, STORAGE_KEY, legacy);
    }
  }

  const legacyBackup = readString(storage, LEGACY_BACKUP_KEY);
  if (legacyBackup !== null && readString(storage, BACKUP_KEY) === null) {
    result.importedBackup = write(storage, BACKUP_KEY, legacyBackup);
  }

  return result;
}
