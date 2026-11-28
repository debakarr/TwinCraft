import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StateStorage } from "zustand/middleware";
import {
  BUILTIN_SETTINGS,
  contrastRatio,
  executeSettingsCommand,
  EXPORT_GROUPS,
  exportSettingsPackage,
  migrateSettings,
  parseLocationSettingsLink,
  parseSettingsDeepLink,
  previewSettingsImport,
  resolveAll,
  resolveSetting,
  resolveSettingWithSource,
  safeMigrateSettings,
  searchSettings,
  serializeSettingsDeepLink,
  setSettingsTranslator,
  SETTINGS_BACKUP_KEY,
  SETTINGS_CATEGORIES,
  SETTINGS_COMMAND_DESCRIPTORS,
  SETTINGS_STORAGE_KEY,
  SETTINGS_VERSION,
  settingsRegistry,
  SettingsScopeError,
  SettingsValidationError,
  t,
  validateSettingValue,
  type SettingDefinition,
  type SettingKind,
} from "@/lib/settings";
import { LEGACY_STORAGE_KEY as APP_STORE_KEY } from "@/lib/sessions/legacyStorage";
import { createSettingsStore } from "@/stores/settingsStore";

import v0SessionBlob from "./fixtures/v0-session-blob.json";
import v1Valid from "./fixtures/v1-valid.json";
import v1CorruptValues from "./fixtures/v1-corrupt-values.json";
import { perfBudget } from "@/test/perfBudget";

function createMemoryStorage(initial: Record<string, string> = {}): StateStorage & {
  dump: () => Record<string, string>;
} {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    getItem: (name) => map.get(name) ?? null,
    setItem: (name, value) => {
      map.set(name, value);
    },
    removeItem: (name) => {
      map.delete(name);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

afterEach(() => {
  setSettingsTranslator(null);
});

describe("settings schema & import safety", () => {
  it("keeps pure settings core files free of React, DOM, localStorage, and Electron imports", () => {
    const coreFiles = [
      "schema.ts",
      "definitions.ts",
      "resolve.ts",
      "search.ts",
      "migrate.ts",
      "package.ts",
      "deepLink.ts",
      "contrast.ts",
      "commands.ts",
      "i18n.ts",
    ];
    const forbidden = [
      /from\s+["']react["']/,
      /from\s+["']electron["']/,
      /\bwindow\./,
      /typeof\s+window\b/,
      /\bdocument\./,
      /typeof\s+document\b/,
      /\blocalStorage\b/,
      /\beval\s*\(/,
      /\bnew\s+Function\b/,
    ];
    for (const file of coreFiles) {
      const fullPath = path.resolve(__dirname, "..", file);
      const src = readFileSync(fullPath, "utf8");
      for (const re of forbidden) {
        expect(src, `${file} should not match ${re}`).not.toMatch(re);
      }
    }
  });

  it("declares all 15 categories, all 9 setting kinds, and all 7 export groups", () => {
    expect(SETTINGS_CATEGORIES.length).toBe(15);
    const coveredCats = new Set(BUILTIN_SETTINGS.map((d) => d.category));
    for (const cat of SETTINGS_CATEGORIES) {
      expect(coveredCats.has(cat.id), `category ${cat.id} has settings`).toBe(true);
    }

    const expectedKinds: SettingKind[] = [
      "boolean",
      "enum",
      "number",
      "string",
      "color",
      "font",
      "keybinding",
      "path",
      "string-list",
    ];
    const coveredKinds = new Set(BUILTIN_SETTINGS.map((d) => d.kind));
    for (const kind of expectedKinds) {
      expect(coveredKinds.has(kind), `kind ${kind} covered`).toBe(true);
    }

    const coveredGroups = new Set(BUILTIN_SETTINGS.map((d) => d.exportGroup));
    for (const group of EXPORT_GROUPS) {
      expect(coveredGroups.has(group), `exportGroup ${group} covered`).toBe(true);
    }
  });

  it("stores only message keys in schema definitions and resolves via pluggable translator (#33 seam)", () => {
    for (const def of BUILTIN_SETTINGS) {
      expect(def.labelKey).toMatch(/^settings\./);
      expect(def.descriptionKey).toMatch(/^settings\./);
      // Every key resolves to human-readable text through default catalog
      expect(t(def.labelKey)).not.toBe(def.labelKey);
      expect(t(def.descriptionKey)).not.toBe(def.descriptionKey);
      if (def.options) {
        for (const opt of def.options) {
          expect(opt.labelKey).toMatch(/^settings\./);
          expect(t(opt.labelKey)).not.toBe(opt.labelKey);
        }
      }
    }

    setSettingsTranslator((key) =>
      key === "settings.item.appearance.theme.label" ? "Farbschema" : undefined
    );
    expect(t("settings.item.appearance.theme.label")).toBe("Farbschema");
  });

  it("validates every SettingKind and rejects invalid or non-serializable values", () => {
    const themeDef = settingsRegistry.get("appearance.theme")!;
    expect(validateSettingValue(themeDef, "high-contrast")).toBe("high-contrast");
    expect(() => validateSettingValue(themeDef, "invalid-theme")).toThrow(SettingsValidationError);

    const fontSizeDef = settingsRegistry.get("appearance.fontSize")!;
    expect(validateSettingValue(fontSizeDef, 18)).toBe(18);
    expect(() => validateSettingValue(fontSizeDef, 4)).toThrow(SettingsValidationError);
    expect(() => validateSettingValue(fontSizeDef, 99)).toThrow(SettingsValidationError);
    expect(() => validateSettingValue(fontSizeDef, Number.NaN)).toThrow(SettingsValidationError);

    const colorDef = settingsRegistry.get("appearance.accentColor")!;
    expect(validateSettingValue(colorDef, "#2563EB")).toBe("#2563eb");
    expect(validateSettingValue(colorDef, "auto")).toBe("auto");
    expect(() => validateSettingValue(colorDef, "rgb(0,0,0)")).toThrow(SettingsValidationError);

    const fontDef = settingsRegistry.get("appearance.editorFont")!;
    expect(
      validateSettingValue(fontDef, { family: "JetBrains Mono", size: 15, weight: 500 })
    ).toEqual({ family: "JetBrains Mono", size: 15, weight: 500 });
    expect(() =>
      validateSettingValue(fontDef, { family: "", size: 15, weight: 500 })
    ).toThrow(SettingsValidationError);
    expect(() =>
      validateSettingValue(fontDef, { family: "Mono", size: 15, weight: 450 })
    ).toThrow(SettingsValidationError);

    const kbDef = settingsRegistry.get("commands.shortcutOpenSettings")!;
    expect(validateSettingValue(kbDef, "Mod+Shift+P")).toBe("Mod+Shift+P");
    expect(validateSettingValue(kbDef, "")).toBe("");
    expect(() => validateSettingValue(kbDef, "BadMod+X")).toThrow(SettingsValidationError);

    const pathDef = settingsRegistry.get("backups.folderPath")!;
    expect(validateSettingValue(pathDef, "/tmp/backups")).toBe("/tmp/backups");
    expect(() => validateSettingValue(pathDef, "/tmp/bad\u0000path")).toThrow(
      SettingsValidationError
    );

    const listDef = settingsRegistry.get("folder.excludePatterns")!;
    expect(validateSettingValue(listDef, [" .git ", "dist", ""])).toEqual([".git", "dist"]);
    expect(() => validateSettingValue(listDef, [123])).toThrow(SettingsValidationError);

    // Reject ArrayBuffer and functions
    expect(() => validateSettingValue(listDef, new ArrayBuffer(8))).toThrow(
      SettingsValidationError
    );
    expect(() => validateSettingValue(themeDef, () => "dark")).toThrow(SettingsValidationError);
  });
});

describe("scoped resolution order", () => {
  const fontSizeDef = settingsRegistry.get("appearance.fontSize")! as SettingDefinition<number>;
  const themeDef = settingsRegistry.get("appearance.theme")! as SettingDefinition<string>;
  const confirmDelDef = settingsRegistry.get("fileOps.confirmDelete")! as SettingDefinition<boolean>;
  const excludesDef = settingsRegistry.get("folder.excludePatterns")! as SettingDefinition<string[]>;

  it("resolves session > view > global > default", () => {
    const base = {
      global: { "appearance.fontSize": 15 },
      byView: { text: { "appearance.fontSize": 18 } },
      session: { "appearance.fontSize": 20 },
    };

    expect(resolveSettingWithSource("appearance.fontSize", base, fontSizeDef, "text")).toEqual({
      value: 20,
      source: "session",
    });

    expect(
      resolveSettingWithSource(
        "appearance.fontSize",
        { global: base.global, byView: base.byView },
        fontSizeDef,
        "text"
      )
    ).toEqual({
      value: 18,
      source: "view",
    });

    expect(
      resolveSettingWithSource(
        "appearance.fontSize",
        { global: base.global, byView: base.byView },
        fontSizeDef,
        "hex"
      )
    ).toEqual({
      value: 15,
      source: "global",
    });

    expect(
      resolveSettingWithSource("appearance.fontSize", { global: {}, byView: {} }, fontSizeDef)
    ).toEqual({
      value: 14,
      source: "default",
    });
  });

  it("treats undefined as inherit without coalescing false or 0", () => {
    const snap = {
      global: { "fileOps.confirmDelete": true },
      byView: { folder: { "fileOps.confirmDelete": false } },
      session: { "fileOps.confirmDelete": undefined },
    };
    expect(resolveSetting("fileOps.confirmDelete", snap, confirmDelDef, "folder")).toBe(false);
  });

  it("rejects session or view overrides on global-only settings with SettingsScopeError", () => {
    expect(() =>
      resolveSetting(
        "appearance.theme",
        { global: {}, byView: {}, session: { "appearance.theme": "dark" } },
        themeDef
      )
    ).toThrow(SettingsScopeError);

    expect(() =>
      resolveSetting(
        "appearance.theme",
        { global: {}, byView: { text: { "appearance.theme": "dark" } } },
        themeDef,
        "text"
      )
    ).toThrow(SettingsScopeError);
  });

  it("clones arrays and objects on read so callers cannot mutate the snapshot", () => {
    const original = [".git", "dist"];
    const snap = { global: { "folder.excludePatterns": original }, byView: {} };
    const resolved = resolveSetting("folder.excludePatterns", snap, excludesDef);
    resolved.push("mutated");
    expect(original).toEqual([".git", "dist"]);
    expect(resolveSetting("folder.excludePatterns", snap, excludesDef)).toEqual([".git", "dist"]);
  });

  it("resolves all definitions cleanly with resolveAll", () => {
    const all = resolveAll(
      { global: { "appearance.theme": "dark" }, byView: { text: { "appearance.fontSize": 22 } } },
      BUILTIN_SETTINGS,
      "text"
    );
    expect(all["appearance.theme"]).toBe("dark");
    expect(all["appearance.fontSize"]).toBe(22);
    expect(all["fileOps.confirmDelete"]).toBe(true);
  });
});

describe("migration & golden fixtures", () => {
  it("migrates golden v0 session blob into v1 settings and preserves unknown keys in legacy", () => {
    const res = migrateSettings(v0SessionBlob, 0);
    expect(res.failed).toBe(false);
    expect(res.warnings).toEqual([]);
    expect(res.data.version).toBe(SETTINGS_VERSION);
    expect(res.data.global["appearance.theme"]).toBe("dark");
    expect(res.data.global["appearance.fontSize"]).toBe(16);
    expect(res.data.global["startup.restoreLastWorkspace"]).toBe(false);
    expect(res.data.global["folder.defaultCriteria"]).toBe("rules");
    expect(res.data.global["folder.includeHidden"]).toBe(true);
    expect(res.data.global["folder.includeSubfolders"]).toBe(false);
    expect(res.data.global["folder.respectGitignore"]).toBe(true);
    expect(res.data.global["folder.respectCase"]).toBe(false);
    expect(res.data.global["folder.defaultFileFilter"]).toBe("*.ts");
    expect(res.data.global["fileViews.ignoreWhitespace"]).toBe(true);
    expect(res.data.global["fileViews.ignoreCase"]).toBe(true);
    expect(res.data.global["fileViews.showWhitespace"]).toBe(true);
    expect(res.data.global["fileViews.showLineNumbers"]).toBe(false);
    expect(res.data.global["fileViews.wordWrap"]).toBe(true);
    expect(res.data.global["textEditing.contextLines"]).toBe(5);
    expect(res.data.legacy?.customFutureFlag).toBe("preserve-me");
  });

  it("loads golden v1 valid fixture cleanly", () => {
    const res = migrateSettings(v1Valid, 1);
    expect(res.failed).toBe(false);
    expect(res.warnings).toEqual([]);
    expect(res.data.global["appearance.theme"]).toBe("high-contrast");
    expect(res.data.byView.text?.["appearance.fontSize"]).toBe(18);
    expect(res.data.legacy?.["experimental.futureToggle"]).toBe(true);
  });

  it("replaces corrupt individual values with defaults, records warnings, and preserves valid & unknown keys", () => {
    const res = migrateSettings(v1CorruptValues, 1);
    expect(res.failed).toBe(false);
    expect(res.warnings.length).toBeGreaterThanOrEqual(4);
    expect(res.data.global["appearance.theme"]).toBeUndefined();
    expect(res.data.global["appearance.fontSize"]).toBeUndefined();
    expect(res.data.global["startup.restoreLastWorkspace"]).toBe(false);
    expect(res.data.byView.text?.["appearance.theme"]).toBeUndefined(); // global-only rejected in byView
    expect(res.data.byView.text?.["appearance.fontSize"]).toBe(16);
    expect(res.data.legacy?.["unknown.pluginKey"]).toEqual({ enabled: true });
  });

  it("backs up unparseable corrupt payload to twincraft.settings.backup and boots with defaults", () => {
    const backups: Record<string, string> = {};
    const res = safeMigrateSettings("{not-valid-json", 1, (k, v) => {
      backups[k] = v;
    });
    expect(res.failed).toBe(true);
    expect(res.warnings.length).toBe(1);
    expect(res.data.global).toEqual({});
    expect(backups[SETTINGS_BACKUP_KEY]).toBe("{not-valid-json");
  });
});

describe("import, export, and security boundaries", () => {
  it("round-trips selected export groups and never exports secrets", () => {
    const snapshot = {
      global: {
        "appearance.theme": "dark",
        "appearance.fontSize": 16,
        "fileOps.confirmDelete": false,
        "secretToken": "do-not-export",
      },
      byView: {
        text: { "appearance.fontSize": 20 },
      },
    };
    const pkg = exportSettingsPackage(snapshot, ["appearance"], "1.3.0");
    expect(pkg.format).toBe("twincraft-settings");
    expect(pkg.version).toBe(1);
    expect(pkg.secrets).toBeUndefined();
    expect(pkg.groups.appearance?.global?.["appearance.theme"]).toBe("dark");
    expect(pkg.groups.appearance?.byView?.text?.["appearance.fontSize"]).toBe(20);
    expect(pkg.groups.behavior).toBeUndefined();
    expect(JSON.stringify(pkg)).not.toContain("do-not-export");

    const preview = previewSettingsImport(
      pkg,
      { global: { "appearance.theme": "light" }, byView: {} },
      "merge"
    );
    expect(preview.ok).toBe(true);
    expect(preview.changes.some((c) => c.id === "appearance.theme")).toBe(true);
    expect(preview.changes.some((c) => c.id === "appearance.fontSize" && c.view === "text")).toBe(
      true
    );
  });

  it("blocks external commands and secret-like fields on untrusted import by default", () => {
    const untrusted = {
      format: "twincraft-settings",
      version: 1,
      createdAt: new Date().toISOString(),
      appVersion: "1.3.0",
      secrets: { token: "abc" },
      groups: {
        profiles: {
          global: {
            "openWith.externalEditorPath": "/usr/bin/malicious",
            "openWith.externalEditorName": "Custom Editor",
            "api_key": "leaked",
          },
        },
      },
    };

    const preview = previewSettingsImport(untrusted, { global: {}, byView: {} }, "merge");
    expect(preview.ok).toBe(true);
    expect(preview.skippedExternalCommands).toContain("openWith.externalEditorPath");
    expect(preview.sanitizedState.global["openWith.externalEditorPath"]).toBeUndefined();
    expect(preview.sanitizedState.global["api_key"]).toBeUndefined();
    expect(preview.sanitizedState.global["openWith.externalEditorName"]).toBe("Custom Editor");
    expect(preview.warnings.length).toBeGreaterThanOrEqual(3);
  });

  it("rejects malformed or unsupported-version packages without changing state", () => {
    const bad = previewSettingsImport({ format: "other", version: 1 }, { global: {}, byView: {} }, "merge");
    expect(bad.ok).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(0);

    const badVer = previewSettingsImport(
      { format: "twincraft-settings", version: 99, groups: {} },
      { global: {}, byView: {} },
      "merge"
    );
    expect(badVer.ok).toBe(false);
  });
});

describe("settings store persistence, sync, reset, and backup", () => {
  it("persists to twincraft.settings, survives reload, and notifies per-id subscribers", () => {
    const mem = createMemoryStorage();
    const s1 = createSettingsStore({ backing: mem, debounceMs: 0 });
    const listener = vi.fn();
    const unsub = s1.useStore.getState().subscribeSetting("appearance.theme", listener);

    s1.useStore.getState().set("appearance.theme", "dark");
    s1.useStore.getState().set("appearance.fontSize", 18, "text");
    expect(listener).toHaveBeenCalledWith("dark");
    unsub();

    // Reload against the same storage
    const s2 = createSettingsStore({ backing: mem, debounceMs: 0 });
    expect(s2.useStore.getState().get("appearance.theme")).toBe("dark");
    expect(s2.useStore.getState().get("appearance.fontSize")).toBe(14);
    expect(s2.useStore.getState().get("appearance.fontSize", "text")).toBe(18);
  });

  it("migrates values from the legacy app storage key on first boot when twincraft.settings is absent", () => {
    const mem = createMemoryStorage({
      [APP_STORE_KEY]: JSON.stringify({
        state: { theme: "dark", fontSize: 17, autoRestore: false },
        version: 4,
      }),
    });
    const created = createSettingsStore({ backing: mem, debounceMs: 0 });
    expect(created.useStore.getState().get("appearance.theme")).toBe("dark");
    expect(created.useStore.getState().get("appearance.fontSize")).toBe(17);
    expect(created.useStore.getState().get("startup.restoreLastWorkspace")).toBe(false);
  });

  it("recovers from corrupt JSON in twincraft.settings and keeps backup", () => {
    const mem = createMemoryStorage({
      [SETTINGS_STORAGE_KEY]: "{broken json!!!",
    });
    const created = createSettingsStore({ backing: mem, debounceMs: 0 });
    expect(created.useStore.getState().warnings.length).toBeGreaterThan(0);
    expect(created.useStore.getState().hasBackup).toBe(true);
    expect(created.useStore.getState().get("appearance.theme")).toBe("light");
    expect(mem.getItem(SETTINGS_BACKUP_KEY)).toBe("{broken json!!!");
  });

  it("applies only changed IDs on cross-window storage sync", () => {
    const mem = createMemoryStorage();
    const created = createSettingsStore({ backing: mem, debounceMs: 0 });
    const themeListener = vi.fn();
    const fontListener = vi.fn();
    created.useStore.getState().subscribeSetting("appearance.theme", themeListener);
    created.useStore.getState().subscribeSetting("appearance.fontSize", fontListener);

    created.applyExternalStoragePayload(
      JSON.stringify({ version: 1, global: { "appearance.theme": "dark" }, byView: {} })
    );
    expect(themeListener).toHaveBeenCalledTimes(1);
    expect(themeListener).toHaveBeenCalledWith("dark");
    expect(fontListener).not.toHaveBeenCalled();
  });

  it("supports reset per-row, category, view, all, and restoreBackup", () => {
    const mem = createMemoryStorage();
    const created = createSettingsStore({ backing: mem, debounceMs: 0 });
    const st = created.useStore.getState();

    st.set("appearance.theme", "dark");
    st.set("appearance.fontSize", 20, "text");
    st.set("fileOps.confirmDelete", false);

    st.reset("appearance.fontSize", "text");
    expect(created.useStore.getState().get("appearance.fontSize", "text")).toBe(14);

    st.set("appearance.fontSize", 19, "text");
    st.resetCategory("appearance");
    expect(created.useStore.getState().get("appearance.theme")).toBe("light");
    expect(created.useStore.getState().get("appearance.fontSize", "text")).toBe(14);
    expect(created.useStore.getState().get("fileOps.confirmDelete")).toBe(false);

    st.resetAll();
    expect(created.useStore.getState().get("fileOps.confirmDelete")).toBe(true);

    // Restore pre-reset backup
    expect(created.useStore.getState().restoreBackup()).toBe(true);
    expect(created.useStore.getState().get("fileOps.confirmDelete")).toBe(false);
  });

  it("copies session overrides into per-view defaults and skips global-only keys", () => {
    const mem = createMemoryStorage();
    const created = createSettingsStore({ backing: mem, debounceMs: 0 });
    const copied = created.useStore.getState().copySessionOverridesToViewDefaults("folder", {
      "folder.includeHidden": true,
      "appearance.theme": "dark", // global-only -> ignored
    });
    expect(copied).toBe(1);
    expect(created.useStore.getState().get("folder.includeHidden", "folder")).toBe(true);
    expect(created.useStore.getState().get("appearance.theme")).toBe("light");
  });
});

describe("deep links, contrast, commands, and search performance", () => {
  it("parses and validates twincraft://settings deep links and web location links", () => {
    expect(parseSettingsDeepLink("twincraft://settings?section=appearance")).toEqual({
      valid: true,
      section: "appearance",
      settingId: undefined,
    });
    expect(
      parseSettingsDeepLink("twincraft://settings?section=file-views&setting=fileViews.wordWrap")
    ).toEqual({
      valid: true,
      section: "file-views",
      settingId: "fileViews.wordWrap",
    });
    expect(parseSettingsDeepLink("twincraft://settings?section=not-a-section").valid).toBe(false);
    expect(serializeSettingsDeepLink("appearance", "appearance.theme")).toBe(
      "twincraft://settings?section=appearance&setting=appearance.theme"
    );

    expect(parseLocationSettingsLink("?settings=backups", "")).toEqual({
      valid: true,
      section: "backups",
      settingId: undefined,
    });
    expect(parseLocationSettingsLink("", "#settings/folder-views")).toEqual({
      valid: true,
      section: "folder-views",
      settingId: undefined,
    });
    expect(
      parseLocationSettingsLink("?deepLink=twincraft://settings?section=commands", "")
    ).toEqual({
      valid: true,
      section: "commands",
      settingId: undefined,
    });
  });

  it("computes WCAG contrast ratios accurately", () => {
    expect(contrastRatio("#000000", "#ffffff")).toBe(21);
    expect(contrastRatio("#ffffff", "#ffffff")).toBe(1);
    expect(contrastRatio("auto", "#ffffff")).toBeNull();
  });

  it("exposes typed command descriptors for #31 integration", () => {
    expect(SETTINGS_COMMAND_DESCRIPTORS.map((d) => d.id)).toEqual([
      "settings.open",
      "settings.openAppearance",
      "settings.resetAll",
    ]);
    const openSettings = vi.fn();
    const resetAll = vi.fn();
    executeSettingsCommand("settings.openAppearance", { openSettings, resetAll });
    expect(openSettings).toHaveBeenCalledWith({ section: "appearance" });
    executeSettingsCommand("settings.resetAll", { openSettings, resetAll });
    expect(resetAll).toHaveBeenCalledTimes(1);
  });

  it("searches 500 setting definitions in under 16 ms", () => {
    const synthetic: SettingDefinition[] = [];
    for (let i = 0; i < 500; i++) {
      const base = BUILTIN_SETTINGS[i % BUILTIN_SETTINGS.length];
      synthetic.push({
        ...base,
        id: `${base.id}.bench_${i}`,
      });
    }

    // Warmup
    searchSettings(synthetic, "whitespace");

    const queries = ["theme", "high contrast", "fileOps.confirmDelete", "font", "gitignore"];
    let worstMs = 0;
    for (const q of queries) {
      const start = performance.now();
      const hits = searchSettings(synthetic, q);
      const elapsed = performance.now() - start;
      if (elapsed > worstMs) worstMs = elapsed;
      expect(hits.length).toBeGreaterThan(0);
    }

    console.info(`[bench] searchSettings (500 defs, worst query): ${worstMs.toFixed(2)} ms`);
    expect(worstMs).toBeLessThan(perfBudget(16));
  });
});
