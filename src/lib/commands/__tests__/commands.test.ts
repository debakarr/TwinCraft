import { readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  asCommandId,
  buildContextMenuModel,
  buildKeybindingOverrideMapFromSettings,
  buildMenuModel,
  checkShortcutCandidate,
  CommandRegistry,
  createBuiltinCommandDefinitions,
  createSettingsCommandDefinitions,
  detectKeybindingConflicts,
  eventToCanonicalChord,
  formatChordForDisplay,
  formatChordForElectronAccelerator,
  formatChordForScreenReader,
  fuzzyMatch,
  isReservedShortcut,
  matchesKeyEvent,
  matchesWhen,
  normalizeChord,
  parseChord,
  parseKeybindingOverridesJson,
  parseToolbarOverrides,
  requestConfirmation,
  resolveCommandKeybindings,
  resolveKeybindingDispatch,
  resolveToolbarItems,
  searchCommands,
  serializeChord,
  serializeKeybindingOverridesJson,
  setCommandTranslator,
  setConfirmHandler,
  tc,
  whenScopesOverlap,
  type CommandAuditEvent,
  type CommandContext,
  type CommandDefinition,
} from "@/lib/commands";
import { SETTINGS_COMMAND_DESCRIPTORS, settingsRegistry } from "@/lib/settings";
import { createSettingsStore } from "@/stores/settingsStore";
import { perfBudget } from "@/test/perfBudget";

function makeCtx(overrides: Partial<CommandContext> = {}): CommandContext {
  return {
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
    canGoBack: false,
    canGoForward: false,
    hasActiveTab: true,
    tabCount: 1,
    closedTabCount: 0,
    ...overrides,
  };
}

afterEach(() => {
  setCommandTranslator(null);
  setConfirmHandler(null);
});

describe("command core isolation & localization seam", () => {
  it("keeps pure command core files free of React, DOM, localStorage, Electron, and window.confirm", () => {
    const coreFiles = [
      "types.ts",
      "i18n.ts",
      "messages.ts",
      "keybindings.ts",
      "registry.ts",
      "menus.ts",
      "toolbars.ts",
      "palette.ts",
      "contextMenu.ts",
      "confirmService.ts",
      "settingsBridge.ts",
      "builtinCommands.ts",
      "index.ts",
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

  it("uses message keys on all builtin commands and resolves via pluggable translator (#33 seam)", () => {
    const defs = createBuiltinCommandDefinitions(() => ({
      openSettings: vi.fn(),
      resetAll: vi.fn(),
    }));
    expect(defs.length).toBeGreaterThan(25);
    for (const def of defs) {
      expect(def.titleKey).toMatch(/^commands\./);
      expect(tc(def.titleKey)).not.toBe(def.titleKey);
      if (def.descriptionKey) {
        expect(def.descriptionKey).toMatch(/^commands\./);
        expect(tc(def.descriptionKey)).not.toBe(def.descriptionKey);
      }
    }

    setCommandTranslator((key) =>
      key === "commands.search.find.title" ? "Suchen" : undefined
    );
    expect(tc("commands.search.find.title")).toBe("Suchen");
  });
});

describe("CommandRegistry", () => {
  it("rejects duplicate ids in dev and logs loudly without throwing when throwOnDuplicate is false", () => {
    const devReg = new CommandRegistry({ throwOnDuplicate: true });
    const def: CommandDefinition = {
      id: asCommandId("test.dup"),
      titleKey: "commands.search.find.title",
      category: "search",
      run: vi.fn(),
    };
    devReg.register(def);
    expect(() => devReg.register(def)).toThrow(/Duplicate command id/);

    const errSpy = vi.fn();
    const prodReg = new CommandRegistry({
      throwOnDuplicate: false,
      logger: { error: errSpy, warn: vi.fn() },
    });
    prodReg.register(def);
    prodReg.register(def);
    expect(errSpy).toHaveBeenCalledTimes(1);
    expect(prodReg.list()).toHaveLength(1);
  });

  it("supports late registration and notifies subscribers", () => {
    const reg = new CommandRegistry();
    const onSub = vi.fn();
    const unsub = reg.subscribe(onSub);

    const dispose = reg.register({
      id: asCommandId("lazy.action"),
      titleKey: "commands.nav.home.title",
      category: "view",
      run: vi.fn(),
    });
    expect(onSub).toHaveBeenCalledTimes(1);
    expect(reg.has(asCommandId("lazy.action"))).toBe(true);

    dispose();
    expect(onSub).toHaveBeenCalledTimes(2);
    expect(reg.has(asCommandId("lazy.action"))).toBe(false);
    unsub();
  });

  it("returns actionable enablement reasons and blocks disabled execution", async () => {
    const reg = new CommandRegistry();
    const run = vi.fn();
    reg.register({
      id: asCommandId("edit.save"),
      titleKey: "commands.file.saveRight.title",
      category: "file",
      mutates: "disk",
      enabled: (ctx) => (ctx.readOnly ? "commands.reason.readOnly" : true),
      run,
    });

    const lockedCtx = makeCtx({ readOnly: true });
    expect(reg.getEnabledState(asCommandId("edit.save"), lockedCtx)).toBe(
      "Session is locked (read-only)"
    );

    const res = await reg.execute(asCommandId("edit.save"), lockedCtx);
    expect(res).toEqual({
      ok: false,
      reason: "disabled",
      message: "Session is locked (read-only)",
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("serializes execution per command id and emits audit events without file contents or args", async () => {
    const reg = new CommandRegistry();
    const order: string[] = [];
    const audits: CommandAuditEvent[] = [];
    reg.onAudit((ev) => audits.push(ev));

    let resolveFirst!: () => void;
    let callCount = 0;
    reg.register({
      id: asCommandId("file.saveRight"),
      titleKey: "commands.file.saveRight.title",
      category: "file",
      mutates: "disk",
      run: async () => {
        const idx = ++callCount;
        order.push(`start-${idx}`);
        if (idx === 1) {
          await new Promise<void>((r) => {
            resolveFirst = r;
          });
        }
        order.push(`end-${idx}`);
      },
    });

    const ctx = makeCtx({
      args: { secretPath: "/private/token.txt", fileContent: "TOP_SECRET_DATA" },
    });

    const p1 = reg.execute(asCommandId("file.saveRight"), ctx);
    const p2 = reg.execute(asCommandId("file.saveRight"), ctx);

    await Promise.resolve();
    expect(order).toEqual(["start-1"]);

    resolveFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true });
    expect(r2).toEqual({ ok: true });
    expect(order).toEqual(["start-1", "end-1", "start-2", "end-2"]);

    expect(audits).toHaveLength(2);
    const serialized = JSON.stringify(audits);
    expect(serialized).not.toContain("TOP_SECRET_DATA");
    expect(serialized).not.toContain("secretPath");
    expect(audits[0].commandId).toBe("file.saveRight");
    expect(audits[0].mutates).toBe("disk");
  });

  it("re-evaluates preconditions after async confirm and cancels cleanly when confirm returns false", async () => {
    const reg = new CommandRegistry();
    const run = vi.fn();
    let confirmAnswer = false;
    setConfirmHandler(() => confirmAnswer);

    reg.register({
      id: asCommandId("danger.wipe"),
      titleKey: "commands.settings.resetAll.title",
      category: "tools",
      mutates: "disk",
      confirm: () => requestConfirmation({ title: "Confirm", message: "Delete?" }),
      run,
    });

    const resCancelled = await reg.execute(asCommandId("danger.wipe"), makeCtx());
    expect(resCancelled).toEqual({ ok: false, reason: "cancelled" });
    expect(run).not.toHaveBeenCalled();

    confirmAnswer = true;
    const resOk = await reg.execute(asCommandId("danger.wipe"), makeCtx());
    expect(resOk).toEqual({ ok: true });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("binds view-scoped handlers cleanly without duplicating command ids", async () => {
    const reg = new CommandRegistry();
    const defaultRun = vi.fn();
    const textRun = vi.fn();
    const mergeRun = vi.fn();

    reg.register({
      id: asCommandId("search.find"),
      titleKey: "commands.search.find.title",
      category: "search",
      run: defaultRun,
    });

    const unbindText = reg.bindHandler(asCommandId("search.find"), {
      view: "text",
      run: textRun,
    });
    const unbindMerge = reg.bindHandler(asCommandId("search.find"), {
      view: "merge",
      run: mergeRun,
    });

    await reg.execute(asCommandId("search.find"), makeCtx({ view: "text" }));
    expect(textRun).toHaveBeenCalledTimes(1);
    expect(mergeRun).not.toHaveBeenCalled();

    await reg.execute(asCommandId("search.find"), makeCtx({ view: "merge" }));
    expect(mergeRun).toHaveBeenCalledTimes(1);

    unbindText();
    await reg.execute(asCommandId("search.find"), makeCtx({ view: "text" }));
    expect(defaultRun).toHaveBeenCalledTimes(1);
    unbindMerge();
  });
});

describe("keybindings: parsing, formatting, matching, when, conflicts, and dispatch", () => {
  it("parses and formats chords across mac, win, linux, and web", () => {
    const macChord = parseChord("Mod+Shift+P", "mac")!;
    expect(macChord).toEqual({ ctrl: false, meta: true, alt: false, shift: true, key: "P" });
    expect(formatChordForDisplay(macChord, "mac")).toBe("⌘⇧P");
    expect(formatChordForScreenReader(macChord, "mac")).toBe("Command Shift P");
    expect(serializeChord(macChord, "mac")).toBe("Mod+Shift+P");

    const winChord = parseChord("Mod+Shift+P", "win")!;
    expect(winChord).toEqual({ ctrl: true, meta: false, alt: false, shift: true, key: "P" });
    expect(formatChordForDisplay(winChord, "win")).toBe("Ctrl+Shift+P");
    expect(formatChordForScreenReader(winChord, "win")).toBe("Control Shift P");

    expect(formatChordForDisplay("Alt+ArrowLeft", "mac")).toBe("⌥←");
    expect(formatChordForDisplay("Alt+ArrowLeft", "linux")).toBe("Alt+Left");
    expect(formatChordForDisplay("F7", "web")).toBe("F7");
    expect(formatChordForDisplay("Escape", "win")).toBe("Esc");
    expect(formatChordForElectronAccelerator("Mod+Shift+P")).toBe("CmdOrCtrl+Shift+P");
    expect(formatChordForElectronAccelerator("Alt+ArrowDown")).toBe("Alt+Down");
  });

  it("matches by event.code for non-US layouts and macOS Option+letter chords, and falls back to event.key", () => {
    const paletteMac = parseChord("Mod+Shift+P", "mac")!;
    // Cyrillic layout where key is 'З' but physical code is KeyP
    expect(
      matchesKeyEvent(paletteMac, {
        key: "З",
        code: "KeyP",
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        shiftKey: true,
      })
    ).toBe(true);

    // macOS Option+B produces '∫' with code KeyB
    const takeBase = parseChord("Alt+B", "mac")!;
    expect(
      matchesKeyEvent(takeBase, {
        key: "∫",
        code: "KeyB",
        metaKey: false,
        ctrlKey: false,
        altKey: true,
        shiftKey: false,
      })
    ).toBe(true);

    // Synthetic event without code falls back to event.key
    const settingsWin = parseChord("Mod+,", "win")!;
    expect(
      matchesKeyEvent(settingsWin, {
        key: ",",
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        shiftKey: false,
      })
    ).toBe(true);

    expect(
      eventToCanonicalChord(
        { key: "p", code: "KeyP", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true },
        "mac"
      )
    ).toBe("Mod+Shift+P");
  });

  it("evaluates declarative when predicates and scope overlap accurately", () => {
    expect(
      matchesWhen(
        { view: ["text", "merge"], readOnly: false, focusedPane: ["left"] },
        makeCtx({ view: "text", readOnly: false, focusedPane: "left" })
      )
    ).toBe(true);

    expect(
      matchesWhen(
        { view: ["text"], readOnly: false },
        makeCtx({ view: "text", readOnly: true })
      )
    ).toBe(false);

    expect(whenScopesOverlap({ view: ["text"] }, { view: ["folder"] })).toBe(false);
    expect(whenScopesOverlap({ view: ["text", "merge"] }, { view: ["merge"] })).toBe(true);
    expect(whenScopesOverlap({ readOnly: true }, { readOnly: false })).toBe(false);
  });

  it("detects reserved shortcuts and binding conflicts with scope awareness", () => {
    expect(isReservedShortcut("Cmd+Q", "mac").reserved).toBe(true);
    expect(isReservedShortcut("Cmd+W", "mac").reserved).toBe(true);
    expect(isReservedShortcut("Cmd+Tab", "mac").reserved).toBe(true);
    expect(isReservedShortcut("Cmd+Space", "mac").reserved).toBe(true);
    expect(isReservedShortcut("F11", "win").reserved).toBe(true);
    expect(isReservedShortcut("F12", "win", { isProduction: true }).reserved).toBe(true);
    expect(isReservedShortcut("F12", "win", { isProduction: false }).reserved).toBe(false);

    const cmds: CommandDefinition[] = [
      {
        id: asCommandId("text.action"),
        titleKey: "commands.search.find.title",
        category: "search",
        when: { view: ["text"] },
        defaultKeybindings: { default: ["Mod+F"] },
        run: vi.fn(),
      },
      {
        id: asCommandId("folder.action"),
        titleKey: "commands.folder.expandAll.title",
        category: "folder",
        when: { view: ["folder"] },
        defaultKeybindings: { default: ["Mod+F"] },
        run: vi.fn(),
      },
      {
        id: asCommandId("global.action"),
        titleKey: "commands.nav.home.title",
        category: "view",
        defaultKeybindings: { default: ["Mod+F"] },
        run: vi.fn(),
      },
    ];

    const conflicts = detectKeybindingConflicts(cmds, {}, "mac");
    const textVsFolder = conflicts.find(
      (c) => c.commandA === "text.action" && c.commandB === "folder.action"
    );
    expect(textVsFolder?.scopesOverlap).toBe(false);

    const textVsGlobal = conflicts.find(
      (c) => c.commandA === "text.action" && c.commandB === "global.action"
    );
    expect(textVsGlobal?.scopesOverlap).toBe(true);

    // Candidate check allows Keep Both only when scopes are disjoint
    const disjointCheck = checkShortcutCandidate(
      asCommandId("folder.action"),
      "Mod+F",
      [cmds[0], cmds[1]],
      {},
      "mac"
    );
    expect(disjointCheck.canKeepBoth).toBe(true);

    const overlapCheck = checkShortcutCandidate(
      asCommandId("global.action"),
      "Mod+F",
      [cmds[0], cmds[2]],
      {},
      "mac"
    );
    expect(overlapCheck.canKeepBoth).toBe(false);
  });

  it("supports user overrides including unbinding via null and blocks IME/textInput/destructive repeat", () => {
    const cmds: CommandDefinition[] = [
      {
        id: asCommandId("search.find"),
        titleKey: "commands.search.find.title",
        category: "search",
        defaultKeybindings: { default: ["Mod+F"] },
        allowInTextInput: true,
        run: vi.fn(),
      },
      {
        id: asCommandId("folder.delete"),
        titleKey: "commands.folder.mirrorLeftToRight.title",
        category: "folder",
        mutates: "disk",
        defaultKeybindings: { default: ["Delete"] },
        run: vi.fn(),
      },
    ];

    expect(resolveCommandKeybindings(cmds[0], { "search.find": null }, "win")).toEqual([]);
    expect(resolveCommandKeybindings(cmds[0], { "search.find": "Mod+Shift+F" }, "win")).toEqual([
      "Mod+Shift+F",
    ]);

    const ctx = makeCtx({ platform: "win" });

    // IME composing never fires
    expect(
      resolveKeybindingDispatch(
        { key: "f", code: "KeyF", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false, isComposing: true },
        ctx,
        cmds,
        {}
      )
    ).toBeNull();

    // Text input focused blocks non-opted-in commands, allows opted-in commands
    expect(
      resolveKeybindingDispatch(
        { key: "Delete", code: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
        ctx,
        cmds,
        {},
        { textInputFocused: true }
      )
    ).toBeNull();
    expect(
      resolveKeybindingDispatch(
        { key: "f", code: "KeyF", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        ctx,
        cmds,
        {},
        { textInputFocused: true }
      )?.id
    ).toBe("search.find");

    // Key repeat blocked on mutates: "disk"
    expect(
      resolveKeybindingDispatch(
        { key: "Delete", code: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: true },
        ctx,
        cmds,
        {}
      )
    ).toBeNull();
    expect(
      resolveKeybindingDispatch(
        { key: "Delete", code: "Delete", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, repeat: false },
        ctx,
        cmds,
        {}
      )?.id
    ).toBe("folder.delete");
  });
});

describe("menus, toolbars, context menus, palette, and #30 settings bridge", () => {
  it("builds platform-correct menus for mac, win, and linux with dynamic items", () => {
    const reg = new CommandRegistry();
    reg.registerAll(
      createBuiltinCommandDefinitions(() => ({
        openSettings: vi.fn(),
        resetAll: vi.fn(),
      }))
    );

    const macMenu = buildMenuModel(reg, makeCtx({ platform: "mac", view: "text" }), {}, {
      recentSessions: [{ id: "s1", label: "a.ts vs b.ts" }],
      openTabs: [{ id: "t1", label: "a.ts vs b.ts", active: true }],
    });
    expect(macMenu.menus.map((m) => m.id)).toEqual([
      "app",
      "file",
      "edit",
      "session",
      "actions",
      "view",
      "window",
      "help",
    ]);

    const winMenu = buildMenuModel(reg, makeCtx({ platform: "win", view: "text" }));
    expect(winMenu.menus.map((m) => m.id)).toEqual([
      "file",
      "edit",
      "session",
      "actions",
      "view",
      "tools",
      "help",
    ]);

    const linuxMenu = buildMenuModel(reg, makeCtx({ platform: "linux", view: "folder" }));
    expect(linuxMenu.menus.map((m) => m.id)).toEqual([
      "file",
      "edit",
      "session",
      "actions",
      "view",
      "tools",
      "help",
    ]);

    // Help menu includes Search Commands… bound to palette.open
    const helpSection = macMenu.menus.find((m) => m.id === "help")!;
    expect(
      helpSection.items.some((i) => i.kind === "command" && i.commandId === "palette.open")
    ).toBe(true);
  });

  it("consumes SETTINGS_COMMAND_DESCRIPTORS and persists keybinding overrides through #30 settingsStore", () => {
    const openSettings = vi.fn();
    const resetAll = vi.fn();
    const settingsCmds = createSettingsCommandDefinitions(() => ({ openSettings, resetAll }));
    expect(settingsCmds.map((c) => c.id)).toEqual(SETTINGS_COMMAND_DESCRIPTORS.map((d) => d.id));

    const mem = new Map<string, string>();
    const store = createSettingsStore({
      backing: {
        getItem: (k) => mem.get(k) ?? null,
        setItem: (k, v) => {
          mem.set(k, v);
        },
        removeItem: (k) => {
          mem.delete(k);
        },
      },
      debounceMs: 0,
    });

    store.useStore.getState().set("commands.shortcutFind", "Mod+Shift+F");
    store.useStore
      .getState()
      .set("commands.keybindingOverrides", serializeKeybindingOverridesJson({ "nav.back": "Alt+B" }));

    const overrides = buildKeybindingOverrideMapFromSettings(
      (id) => store.useStore.getState().get(id),
      (id) => settingsRegistry.get(id)?.defaultValue
    );
    expect(overrides["search.find"]).toBe("Mod+Shift+F");
    expect(overrides["nav.back"]).toBe("Alt+B");

    // Verify invalid / path-like keys are stripped by sanitizer
    const sanitized = parseKeybindingOverridesJson(
      JSON.stringify({ "/Users/secret/file.ts": "Mod+P", "nav.back": "Alt+B", "bad.chord": "Nope+?" })
    );
    expect(sanitized).toEqual({ "nav.back": "Alt+B" });
  });

  it("resolves toolbar items with user overrides and builds context menus from contributions", () => {
    const reg = new CommandRegistry();
    reg.registerAll(
      createBuiltinCommandDefinitions(() => ({
        openSettings: vi.fn(),
        resetAll: vi.fn(),
      }))
    );

    const toolbar = resolveToolbarItems(
      "text",
      reg,
      makeCtx({ view: "text", readOnly: true, dirty: false }),
      {},
      { hidden: ["search.goto"] }
    );
    expect(toolbar.some((i) => i.commandId === "search.goto")).toBe(false);
    const saveRight = toolbar.find((i) => i.commandId === "file.saveRight");
    expect(saveRight?.enabled).toBe(false);
    expect(saveRight?.disabledReason).toBe("Session is locked (read-only)");

    const ctxMenu = buildContextMenuModel(
      reg,
      "folder",
      makeCtx({ view: "folder", hasTargetEntry: true, targetEntryIsDirectory: true })
    );
    expect(ctxMenu.map((i) => i.commandId)).toEqual([
      "folder.compareSubfolder",
      "folder.compressToZip",
      "folder.excludeEntry",
    ]);

    expect(parseToolbarOverrides('{"text":{"hidden":["search.goto"]}}')).toEqual({
      text: { hidden: ["search.goto"] },
    });
  });

  it("ranks palette matches by exact prefix, recency, and context relevance and keeps disabled reasons", () => {
    const reg = new CommandRegistry();
    reg.registerAll(
      createBuiltinCommandDefinitions(() => ({
        openSettings: vi.fn(),
        resetAll: vi.fn(),
      }))
    );

    const ctx = makeCtx({ view: "text", readOnly: true });
    const emptyQuery = searchCommands(reg, ctx, "", {
      recentIds: [asCommandId("view.toggleWordWrap")],
    });
    expect(emptyQuery[0].command.id).toBe("view.toggleWordWrap");
    expect(emptyQuery[0].isRecent).toBe(true);

    const findHits = searchCommands(reg, ctx, "Find");
    expect(findHits[0].command.id).toBe("search.find");
    expect(findHits[0].titleRanges).toEqual([{ start: 0, end: 4 }]);

    const saveHits = searchCommands(reg, ctx, "Save Right");
    expect(saveHits[0].command.id).toBe("file.saveRight");
    expect(saveHits[0].enabled).toBe(false);
    expect(saveHits[0].disabledReason).toBe("Session is locked (read-only)");

    const fuzzy = fuzzyMatch("cplr", "Copy Block Left to Right");
    expect(fuzzy).not.toBeNull();
    expect(fuzzy!.ranges.length).toBeGreaterThan(0);
    expect(normalizeChord("CmdOrCtrl+Shift+p", "mac")).toBe("Cmd+Shift+P");
  });
});

describe("performance budgets (#31)", () => {
  it("registers 300 commands in < 10 ms, queries palette in < 16 ms, and rebuilds menu in < 5 ms", () => {
    const reg = new CommandRegistry();
    const synthetic: CommandDefinition[] = [];
    const categories: CommandDefinition["category"][] = [
      "file",
      "session",
      "edit",
      "search",
      "view",
      "compare",
      "folder",
      "merge",
      "tools",
      "help",
    ];
    for (let i = 0; i < 300; i++) {
      synthetic.push({
        id: asCommandId(`bench.cat${i % 10}.cmd${i}`),
        titleKey: i % 2 === 0 ? "commands.search.find.title" : "commands.compare.nextDiff.title",
        descriptionKey: "commands.compare.nextDiff.description",
        category: categories[i % categories.length],
        keywords: [`kw${i}`, "diff", "compare", "navigate"],
        defaultKeybindings: i < 20 ? { default: [`Alt+F${(i % 12) + 1}`] } : undefined,
        run: () => {},
      });
    }

    const regStart = performance.now();
    reg.registerAll(synthetic);
    const regElapsed = performance.now() - regStart;

    const ctx = makeCtx({ view: "text", platform: "mac" });

    // Warmup JIT
    searchCommands(reg, ctx, "find");
    buildMenuModel(reg, ctx);

    const queries = ["find", "next diff", "bench.cat3", "navigate", ""];
    let worstPaletteMs = 0;
    for (const q of queries) {
      const start = performance.now();
      const res = searchCommands(reg, ctx, q, {
        recentIds: [asCommandId("bench.cat0.cmd0"), asCommandId("bench.cat1.cmd1")],
      });
      const elapsed = performance.now() - start;
      if (elapsed > worstPaletteMs) worstPaletteMs = elapsed;
      expect(res.length).toBeGreaterThan(0);
    }

    const menuStart = performance.now();
    const menu = buildMenuModel(reg, ctx);
    const menuElapsed = performance.now() - menuStart;
    expect(menu.menus.length).toBeGreaterThan(0);

    console.info(
      `[bench:commands-300] register=${regElapsed.toFixed(2)}ms paletteWorst=${worstPaletteMs.toFixed(2)}ms menuRebuild=${menuElapsed.toFixed(2)}ms`
    );

    expect(regElapsed).toBeLessThan(perfBudget(10));
    expect(worstPaletteMs).toBeLessThan(perfBudget(16));
    expect(menuElapsed).toBeLessThan(perfBudget(5));
  });
});
