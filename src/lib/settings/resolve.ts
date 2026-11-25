import {
  cloneSettingValue,
  SettingsScopeError,
  validateSettingValue,
  type SettingDefinition,
} from "./schema";

export type SettingSource = "session" | "view" | "global" | "default";

export interface SettingsSnapshot {
  global: Record<string, unknown>;
  byView: Record<string, Record<string, unknown>>;
  /** Active view kind used to look up per-view defaults in `byView`. */
  view?: string;
  /** Session-level overrides (from `SessionDescriptor.options.settings`). */
  session?: Record<string, unknown>;
}

export interface ResolvedSetting<T> {
  value: T;
  source: SettingSource;
}

/**
 * Pure, synchronous scoped setting resolution.
 *
 * Precedence (highest first):
 * 1. Explicit session override (`snapshot.session[id]`)
 * 2. Per-view default (`snapshot.byView[view][id]`)
 * 3. Global user value (`snapshot.global[id]`)
 * 4. Built-in `def.defaultValue`
 *
 * Rules:
 * - Session or view overrides for `global`-only settings throw `SettingsScopeError`.
 * - `undefined` means "inherit" (never coalesces `false`, `0`, or `""`).
 * - Arrays and objects are cloned on read so callers cannot mutate the store.
 */
export function resolveSettingWithSource<T>(
  id: string,
  snapshot: SettingsSnapshot,
  def: SettingDefinition<T>,
  view?: string
): ResolvedSetting<T> {
  const effectiveView = view ?? snapshot.view;

  // 1. Session override
  if (snapshot.session && Object.prototype.hasOwnProperty.call(snapshot.session, id)) {
    const rawSession = snapshot.session[id];
    if (rawSession !== undefined) {
      if (def.scope === "global") {
        throw new SettingsScopeError(id, "session");
      }
      return {
        value: validateSettingValue(def, rawSession),
        source: "session",
      };
    }
  }

  // 2. Per-view default
  if (effectiveView && snapshot.byView) {
    const viewBucket = snapshot.byView[effectiveView];
    if (viewBucket && Object.prototype.hasOwnProperty.call(viewBucket, id)) {
      const rawView = viewBucket[id];
      if (rawView !== undefined) {
        if (def.scope === "global") {
          throw new SettingsScopeError(id, "view");
        }
        return {
          value: validateSettingValue(def, rawView),
          source: "view",
        };
      }
    }
  }

  // 3. Global user value
  if (snapshot.global && Object.prototype.hasOwnProperty.call(snapshot.global, id)) {
    const rawGlobal = snapshot.global[id];
    if (rawGlobal !== undefined) {
      return {
        value: validateSettingValue(def, rawGlobal),
        source: "global",
      };
    }
  }

  // 4. Built-in default
  return {
    value: cloneSettingValue(def.defaultValue),
    source: "default",
  };
}

export function resolveSetting<T>(
  id: string,
  snapshot: SettingsSnapshot,
  def: SettingDefinition<T>,
  view?: string
): T {
  return resolveSettingWithSource(id, snapshot, def, view).value;
}

export function resolveAll(
  snapshot: SettingsSnapshot,
  defs: readonly SettingDefinition[],
  view?: string
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const def of defs) {
    result[def.id] = resolveSetting(def.id, snapshot, def, view);
  }
  return result;
}
