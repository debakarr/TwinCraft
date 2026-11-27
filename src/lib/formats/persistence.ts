/**
 * Persists user-defined formats and built-in overrides in the settings store (#38).
 *
 * Loading goes through `sanitizeImportedFormat`, so stored JSON is treated as
 * untrusted: prototype keys are dropped and external converters are disabled.
 */
import {
  getFormat,
  isBuiltinFormatId,
  isFormatOverridden,
  listFormats,
  registerFormat,
  resetFormats,
  subscribeFormats,
} from "./registry";
import { sanitizeImportedFormat } from "./pack";
import type { FileFormat } from "./types";

export const USER_FORMATS_SETTING_ID = "formats.userFormatsJson";
export const BUILTIN_OVERRIDES_SETTING_ID = "formats.builtinOverridesJson";

export interface FormatSettingsPort {
  get(id: string): unknown;
  set(id: string, value: string): void;
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string" || raw.length === 0) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/** Serialize registry state into the two settings payloads. */
export function serializeFormatState(formats: readonly FileFormat[] = listFormats()): {
  userFormatsJson: string;
  builtinOverridesJson: string;
} {
  const user = formats.filter((f) => !f.builtin);
  const overrides: Record<string, FileFormat> = {};
  for (const f of formats) {
    if (f.builtin && isFormatOverridden(f.id)) overrides[f.id] = f;
  }
  return {
    userFormatsJson: JSON.stringify(user),
    builtinOverridesJson: JSON.stringify(overrides),
  };
}

/** Apply persisted formats on top of a freshly seeded registry. Returns the number applied. */
export function loadFormatState(port: FormatSettingsPort): number {
  resetFormats();
  let applied = 0;

  const overrides = parseJson(port.get(BUILTIN_OVERRIDES_SETTING_ID));
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [id, raw] of Object.entries(overrides as Record<string, unknown>)) {
      if (!isBuiltinFormatId(id)) continue;
      const res = sanitizeImportedFormat(raw);
      if (!res.format || res.format.id !== id) continue;
      registerFormat({ ...res.format, builtin: true });
      applied++;
    }
  }

  const user = parseJson(port.get(USER_FORMATS_SETTING_ID));
  if (Array.isArray(user)) {
    for (const raw of user) {
      const res = sanitizeImportedFormat(raw);
      if (!res.format || getFormat(res.format.id)?.builtin) continue;
      registerFormat({ ...res.format, builtin: false });
      applied++;
    }
  }
  return applied;
}

/**
 * Load formats from settings, then write registry changes back. The returned
 * function detaches the subscription.
 */
export function attachFormatPersistence(port: FormatSettingsPort): () => void {
  let loading = true;
  loadFormatState(port);
  loading = false;

  return subscribeFormats(() => {
    if (loading) return;
    const next = serializeFormatState();
    if (port.get(USER_FORMATS_SETTING_ID) !== next.userFormatsJson) {
      port.set(USER_FORMATS_SETTING_ID, next.userFormatsJson);
    }
    if (port.get(BUILTIN_OVERRIDES_SETTING_ID) !== next.builtinOverridesJson) {
      port.set(BUILTIN_OVERRIDES_SETTING_ID, next.builtinOverridesJson);
    }
  });
}
