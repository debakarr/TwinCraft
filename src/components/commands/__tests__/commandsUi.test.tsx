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

vi.mock("@/stores/commandStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/stores/commandStore")>();
  const mockUseCommandStore = Object.assign(
    <T,>(selector?: (state: ReturnType<typeof actual.useCommandStore.getState>) => T) => {
      const state = actual.useCommandStore.getState();
      return selector ? selector(state) : state;
    },
    {
      getState: actual.useCommandStore.getState,
      setState: actual.useCommandStore.setState,
      subscribe: actual.useCommandStore.subscribe,
      getInitialState: actual.useCommandStore.getInitialState,
    }
  );
  return { ...actual, useCommandStore: mockUseCommandStore };
});

import {
  clampContextMenuPosition,
  CommandContextMenu,
  CommandMenuBar,
  CommandPalette,
  CommandToolbar,
  ConfirmDialog,
  KeybindingsPanel,
} from "@/components/commands";
// @ts-expect-error plain ESM Electron helper checked by tsconfig.electron.json
import { buildElectronMenuTemplate } from "../../../../electron/menuBuilder.mjs";
import { buildMenuModel, commandRegistry } from "@/lib/commands";
import { ensureAppCommandsWired, useCommandStore } from "@/stores/commandStore";
import { useSettingsStore } from "@/stores/settingsStore";

beforeEach(() => {
  ensureAppCommandsWired();
  useSettingsStore.setState({ global: {}, byView: {} });
  useCommandStore.setState({
    paletteOpen: false,
    recentCommandIds: [],
    viewContextPatch: {},
    confirmState: null,
  });
});

describe("Command System UI components", () => {
  it("renders CommandPalette with dialog, combobox, listbox, live count, and disabled reasons", () => {
    useCommandStore.setState({
      paletteOpen: true,
      viewContextPatch: { view: "text", readOnly: true, hasLeft: true, hasRight: true },
    });

    const html = renderToStaticMarkup(<CommandPalette />);
    expect(html).toContain('data-testid="command-palette"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('role="combobox"');
    expect(html).toContain('role="listbox"');
    expect(html).toContain('data-testid="command-palette-count"');
    expect(html).toContain('aria-live="polite"');
    // Disabled save command exposes actionable reason to sighted and assistive tech
    expect(html).toContain('data-testid="palette-disabled-reason-file.saveRight"');
    expect(html).toContain("Session is locked (read-only)");
  });

  it("renders CommandToolbar with overflow chevron when items exceed maxVisible and exposes disabled reasons", () => {
    useCommandStore.setState({
      viewContextPatch: { view: "text", readOnly: true, hasLeft: true, hasRight: true },
    });

    const html = renderToStaticMarkup(<CommandToolbar view="text" maxVisible={3} />);
    expect(html).toContain('role="toolbar"');
    expect(html).toContain('data-testid="toolbar-overflow-btn"');
    expect(html).toContain('aria-haspopup="menu"');
    expect(html).toContain("Session is locked (read-only)");
  });

  it("renders CommandMenuBar in bar and compact button modes", () => {
    const barHtml = renderToStaticMarkup(<CommandMenuBar mode="bar" />);
    expect(barHtml).toContain('role="menubar"');
    expect(barHtml).toContain('data-testid="menubar-section-file"');
    expect(barHtml).toContain('data-testid="menubar-section-help"');

    const btnHtml = renderToStaticMarkup(<CommandMenuBar mode="button" />);
    expect(btnHtml).toContain('data-testid="command-menu-trigger"');
    expect(btnHtml).toContain('aria-haspopup="menu"');
  });

  it("clamps CommandContextMenu within viewport bounds and renders registry items", () => {
    const clamped = clampContextMenuPosition(1250, 780, 220, 200, 1280, 800);
    expect(clamped.left).toBeLessThanOrEqual(1280 - 220 - 8);
    expect(clamped.top).toBeLessThanOrEqual(800 - 200 - 8);
    expect(clamped.left).toBeGreaterThanOrEqual(8);
    expect(clamped.top).toBeGreaterThanOrEqual(8);

    const html = renderToStaticMarkup(
      <CommandContextMenu
        surface="folder"
        x={100}
        y={100}
        header="Folder: src"
        contextPatch={{ view: "folder", hasTargetEntry: true, targetEntryIsDirectory: true }}
        onClose={() => {}}
      />
    );
    expect(html).toContain('role="menu"');
    expect(html).toContain('data-testid="context-menu-item-folder.compareSubfolder"');
    expect(html).toContain('data-testid="context-menu-item-folder.excludeEntry"');
  });

  it("renders ConfirmDialog alertdialog and KeybindingsPanel", () => {
    useCommandStore.setState({
      confirmState: {
        request: {
          title: "Reset all settings?",
          message: "Are you sure?",
          destructive: true,
        },
        resolve: () => {},
      },
    });
    const confirmHtml = renderToStaticMarkup(<ConfirmDialog />);
    expect(confirmHtml).toContain('role="alertdialog"');
    expect(confirmHtml).toContain('data-testid="command-confirm-dialog"');
    expect(confirmHtml).toContain("Reset all settings?");

    const kbHtml = renderToStaticMarkup(<KeybindingsPanel />);
    expect(kbHtml).toContain('data-testid="command-keybindings-panel"');
    expect(kbHtml).toContain('data-testid="keybinding-row-palette.open"');
    expect(kbHtml).toContain('data-testid="keybinding-row-settings.open"');
  });

  it("builds valid Electron native menu template from serialized renderer MenuBarModel", () => {
    const model = buildMenuModel(commandRegistry, {
      view: "text",
      readOnly: false,
      dirty: false,
      selectionCount: 0,
      hasLeft: true,
      hasRight: true,
      hasBase: false,
      focusedPane: "left",
      job: { running: false, cancellable: false },
      platform: "mac",
    });

    const onCommand = vi.fn();
    const template = buildElectronMenuTemplate(model, {
      appName: "TwinCraft",
      isPackaged: true,
      onCommand,
    }) as Array<Record<string, unknown>> | null;
    expect(template).not.toBeNull();
    expect(template![0].label).toBe("TwinCraft");

    // In packaged mode toggleDevTools must be stripped
    const viewMenu = template!.find((m) => m.label === "View")!;
    const viewItems = viewMenu.submenu as Array<Record<string, unknown>>;
    expect(viewItems.some((item) => item.role === "toggleDevTools")).toBe(false);

    // Clicking a command item invokes onCommand with commandId
    const helpMenu = template!.find((m) => m.label === "Help")!;
    const helpItems = helpMenu.submenu as Array<Record<string, unknown>>;
    const searchItem = helpItems.find((item) => item.label === "Search Commands…")!;
    (searchItem.click as () => void)();
    expect(onCommand).toHaveBeenCalledWith("palette.open", undefined);
  });
});
