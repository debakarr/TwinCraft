/**
 * Identifiers from earlier product names that Diverge-era and older files and
 * profiles still contain. They are read, never written.
 *
 * This file and `src/lib/sessions/legacyStorage.ts` are the only places that may
 * contain these literals (enforced by `pnpm lint:names`).
 */

/** localStorage keys written by the previous name start with this prefix. */
export const LEGACY_STORAGE_PREFIX = "diverge.";
export const LEGACY_APP_STORAGE_KEY = "diverge.app.v1";
export const LEGACY_APP_BACKUP_KEY = "diverge.app.v1.backup";

export const LEGACY_SNAPSHOT_FORMAT_ID = "diverge-snapshot";
export const LEGACY_SETTINGS_PACKAGE_FORMAT = "diverge-settings";
export const LEGACY_FORMAT_PACK_SCHEMA = "diverge-format-pack";
/** Snapshot file extensions that are still accepted when opening files. */
export const LEGACY_SNAPSHOT_EXTENSIONS = [".dvgsnap"] as const;
