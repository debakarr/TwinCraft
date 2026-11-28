import { performance } from "node:perf_hooks";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("@/stores/settingsStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/settingsStore")>();
  const mockUseSettingsStore = Object.assign(
    <T,>(selector?: (state: ReturnType<typeof actual.useSettingsStore.getState>) => T) => {
      const state = actual.useSettingsStore.getState();
      return selector ? selector(state) : state;
    },
    {
      getState: actual.useSettingsStore.getState,
      setState: actual.useSettingsStore.setState,
      subscribe: actual.useSettingsStore.subscribe,
      getInitialState: actual.useSettingsStore.getInitialState,
    }
  );
  return { ...actual, useSettingsStore: mockUseSettingsStore };
});

vi.mock("@/stores/appStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/appStore")>();
  const mockUseAppStore = Object.assign(
    <T,>(selector?: (state: ReturnType<typeof actual.useAppStore.getState>) => T) => {
      const state = actual.useAppStore.getState();
      return selector ? selector(state) : state;
    },
    {
      getState: actual.useAppStore.getState,
      setState: actual.useAppStore.setState,
      subscribe: actual.useAppStore.subscribe,
      getInitialState: actual.useAppStore.getInitialState,
    }
  );
  return { ...actual, useAppStore: mockUseAppStore };
});

import {
  BUILTIN_SETTINGS,
  settingsRegistry,
  type SettingDefinition,
} from "@/lib/settings";
import { SettingControl, SettingsDialog } from "@/components/settings";
import { useSettingsStore } from "@/stores/settingsStore";
import { perfBudget } from "@/test/perfBudget";

beforeEach(() => {
  useSettingsStore.setState({
    global: {},
    byView: {},
    warnings: [],
    pendingRestartIds: [],
    dialogOpen: false,
    dialogSection: "appearance",
    dialogViewScope: null,
    dialogInitialScope: "global",
  });
});

describe("Settings UI schema-driven components", () => {
  it("renders accessible controls for every SettingKind", () => {
    const sampleIds = [
      "startup.restoreLastWorkspace", // boolean
      "appearance.theme", // enum (segmented)
      "appearance.uiScale", // number
      "folder.defaultFileFilter", // string
      "backups.folderPath", // path
      "appearance.accentColor", // color
      "appearance.editorFont", // font
      "commands.shortcutOpenSettings", // keybinding
      "folder.excludePatterns", // string-list
    ];

    for (const id of sampleIds) {
      const def = settingsRegistry.get(id)!;
      const html = renderToStaticMarkup(
        <SettingControl
          def={def}
          value={def.defaultValue}
          onChange={() => {}}
          labelId={`lbl-${id}`}
          descriptionId={`desc-${id}`}
          errorId={`err-${id}`}
        />
      );
      expect(html, `control for ${def.kind} (${id})`).toContain(`data-testid="setting-control-${id}"`);
      expect(html).toContain(`aria-labelledby="lbl-${id}"`);
      expect(html).toContain(`aria-describedby="desc-${id}"`);
    }

    // Enum with 5+ options renders a <select>
    const manyEnum: SettingDefinition = {
      id: "test.manyEnum",
      category: "advanced",
      labelKey: "settings.item.appearance.theme.label",
      descriptionKey: "settings.item.appearance.theme.description",
      kind: "enum",
      scope: "global",
      defaultValue: "a",
      options: [
        { value: "a", labelKey: "settings.option.theme.light" },
        { value: "b", labelKey: "settings.option.theme.dark" },
        { value: "c", labelKey: "settings.option.theme.system" },
        { value: "d", labelKey: "settings.option.theme.highContrast" },
        { value: "e", labelKey: "settings.option.density.compact" },
      ],
      exportGroup: "behavior",
    };
    const selectHtml = renderToStaticMarkup(
      <SettingControl
        def={manyEnum}
        value="a"
        onChange={() => {}}
        labelId="lbl-many"
        descriptionId="desc-many"
        errorId="err-many"
      />
    );
    expect(selectHtml).toContain("<select");
  });

  it("marks invalid controls with aria-invalid and includes error id in aria-describedby", () => {
    const def = settingsRegistry.get("appearance.fontSize")!;
    const html = renderToStaticMarkup(
      <SettingControl
        def={def}
        value={99}
        onChange={() => {}}
        error="Value must be at most 32."
        labelId="lbl-fs"
        descriptionId="desc-fs"
        errorId="err-fs"
      />
    );
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="desc-fs err-fs"');
  });

  it("renders SettingsDialog with navigation, modified badges, warnings, and accessible dialog semantics", () => {
    useSettingsStore.setState({
      global: { "appearance.theme": "dark" },
      warnings: [{ code: "corrupt_value", messageKey: "settings.migration.corruptValue", settingId: "appearance.uiScale" }],
      dialogOpen: true,
      dialogSection: "appearance",
    });

    const html = renderToStaticMarkup(<SettingsDialog />);
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('data-testid="settings-search-input"');
    expect(html).toContain('data-testid="settings-warnings-banner"');
    expect(html).toContain('data-testid="setting-modified-badge-appearance.theme"');
    expect(html).toContain('data-testid="settings-cat-count-appearance"');
    expect(html).toContain('aria-live="polite"');
  });

  it("renders 500 setting definitions under the 100 ms performance budget", () => {
    const synthetic: SettingDefinition[] = [];
    for (let i = 0; i < 500; i++) {
      const base = BUILTIN_SETTINGS[i % BUILTIN_SETTINGS.length];
      synthetic.push({
        ...base,
        id: `${base.id}.perf_${i}`,
        category: "appearance",
        advanced: false,
      });
    }

    useSettingsStore.setState({
      dialogOpen: true,
      dialogSection: "appearance",
    });

    // Warmup
    renderToStaticMarkup(<SettingsDialog definitions={synthetic.slice(0, 20)} />);

    const start = performance.now();
    const html = renderToStaticMarkup(<SettingsDialog definitions={synthetic} />);
    const elapsed = performance.now() - start;

    console.info(`[bench] SettingsDialog render (500 defs): ${elapsed.toFixed(2)} ms`);
    expect(html).toContain("perf_499");
    expect(elapsed).toBeLessThan(perfBudget(100));
  });
});
