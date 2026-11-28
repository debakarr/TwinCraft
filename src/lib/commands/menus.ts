import { tc } from "./i18n";
import {
  formatChordForDisplay,
  formatChordForElectronAccelerator,
  formatChordForScreenReader,
  resolveCommandKeybindings,
} from "./keybindings";
import type { CommandRegistry } from "./registry";
import {
  asCommandId,
  type CommandContext,
  type CommandId,
  type ElectronMenuRole,
  type KeybindingOverrideMap,
  type MenuBarModel,
  type MenuBarSectionId,
  type MenuItemModel,
  type MenuSectionModel,
} from "./types";

export interface DynamicMenuSession {
  id: string;
  label: string;
}

export interface DynamicMenuTab {
  id: string;
  label: string;
  active?: boolean;
  dirty?: boolean;
}

export interface DynamicMenuData {
  recentSessions?: readonly DynamicMenuSession[];
  openTabs?: readonly DynamicMenuTab[];
  isPackaged?: boolean;
}

function roleItem(role: ElectronMenuRole, idSuffix?: string): MenuItemModel {
  return {
    kind: "role",
    id: `role:${role}${idSuffix ? `:${idSuffix}` : ""}`,
    role,
    label: tc(`commands.role.${role}`, role),
  };
}

function separator(id: string): MenuItemModel {
  return { kind: "separator", id };
}

function commandItem(
  registry: CommandRegistry,
  commandId: CommandId,
  ctx: CommandContext,
  overrides?: KeybindingOverrideMap,
  labelOverride?: string
): MenuItemModel | null {
  const def = registry.get(commandId);
  if (!def) return null;
  if (!registry.isVisible(commandId, ctx)) return null;

  const enabledState = registry.getEnabledState(commandId, ctx);
  const enabled = enabledState === true;
  const checked = registry.isChecked(commandId, ctx);
  const chords = resolveCommandKeybindings(def, overrides, ctx.platform);
  const primary = chords[0];

  return {
    kind: "command",
    id: `cmd:${commandId}`,
    commandId,
    label: labelOverride ?? tc(def.titleKey, def.id),
    accelerator: primary ? formatChordForElectronAccelerator(primary) : undefined,
    displayShortcut: primary ? formatChordForDisplay(primary, ctx.platform) : undefined,
    screenReaderShortcut: primary ? formatChordForScreenReader(primary, ctx.platform) : undefined,
    enabled,
    disabledReason: enabled ? undefined : enabledState,
    ...(checked !== undefined ? { checked } : {}),
  };
}

function collectCommands(
  registry: CommandRegistry,
  ids: readonly string[],
  ctx: CommandContext,
  overrides?: KeybindingOverrideMap
): MenuItemModel[] {
  const items: MenuItemModel[] = [];
  for (const rawId of ids) {
    const item = commandItem(registry, asCommandId(rawId), ctx, overrides);
    if (item) items.push(item);
  }
  return items;
}

function cleanSeparators(items: MenuItemModel[]): MenuItemModel[] {
  const out: MenuItemModel[] = [];
  for (const item of items) {
    if (item.kind === "separator") {
      if (out.length === 0 || out[out.length - 1].kind === "separator") continue;
    }
    out.push(item);
  }
  while (out.length > 0 && out[out.length - 1].kind === "separator") {
    out.pop();
  }
  return out;
}

function collectRegisteredContributions(
  registry: CommandRegistry,
  menuId: MenuBarSectionId,
  alreadyIncluded: Set<string>,
  ctx: CommandContext,
  overrides?: KeybindingOverrideMap
): MenuItemModel[] {
  const defs = registry
    .list({ visibleIn: ctx })
    .filter((d) => d.menu?.menuId === menuId && !alreadyIncluded.has(d.id))
    .sort((a, b) => (a.menu?.order ?? 100) - (b.menu?.order ?? 100));

  const out: MenuItemModel[] = [];
  for (const def of defs) {
    const item = commandItem(registry, def.id, ctx, overrides);
    if (item) {
      alreadyIncluded.add(def.id);
      out.push(item);
    }
  }
  return out;
}

/**
 * Build a platform-correct, serializable menu tree purely from `CommandRegistry`
 * and `CommandContext`. Every command item derives its label, shortcut, enabled
 * state, disabled reason, and checked state from its `CommandDefinition`.
 *
 * - macOS: App menu, File, Edit, Session, Actions, View, Window, Help.
 * - Windows/Linux/Web: File, Edit, Session, Actions, View, Tools, Help.
 */
export function buildMenuModel(
  registry: CommandRegistry,
  ctx: CommandContext,
  overrides?: KeybindingOverrideMap,
  dynamic?: DynamicMenuData
): MenuBarModel {
  const isMac = ctx.platform === "mac";
  const included = new Set<string>();

  const pick = (ids: readonly string[]): MenuItemModel[] => {
    for (const id of ids) included.add(id);
    return collectCommands(registry, ids, ctx, overrides);
  };

  const recentSessions = dynamic?.recentSessions ?? [];
  const openTabs = dynamic?.openTabs ?? [];

  const recentSubmenu: MenuItemModel = {
    kind: "submenu",
    id: "submenu:recent-sessions",
    label: tc("commands.menu.recentSessions", "Recent Sessions"),
    items:
      recentSessions.length > 0
        ? recentSessions.slice(0, 10).map((s) => ({
            kind: "command" as const,
            id: `recent:${s.id}`,
            commandId: asCommandId("session.openRecent"),
            label: s.label,
            enabled: true,
            args: { sessionId: s.id },
          }))
        : [
            {
              kind: "command",
              id: "recent:empty",
              commandId: asCommandId("session.openRecent"),
              label: tc("commands.menu.noRecentSessions", "No recent sessions"),
              enabled: false,
            },
          ],
  };

  const openTabsSubmenu: MenuItemModel = {
    kind: "submenu",
    id: "submenu:open-tabs",
    label: tc("commands.menu.openTabs", "Open Tabs"),
    items:
      openTabs.length > 0
        ? openTabs.slice(0, 20).map((t) => ({
            kind: "command" as const,
            id: `tab:${t.id}`,
            commandId: asCommandId("tab.activate"),
            label: t.dirty ? `${t.label} •` : t.label,
            enabled: true,
            checked: Boolean(t.active),
            args: { tabId: t.id },
          }))
        : [
            {
              kind: "command",
              id: "tabs:empty",
              commandId: asCommandId("tab.activate"),
              label: tc("commands.menu.noOpenTabs", "No open tabs"),
              enabled: false,
            },
          ],
  };

  const menus: MenuSectionModel[] = [];

  if (isMac) {
    menus.push({
      id: "app",
      label: tc("commands.menu.app", "TwinCraft"),
      items: cleanSeparators([
        roleItem("about"),
        separator("app:1"),
        ...pick(["settings.open"]),
        separator("app:2"),
        roleItem("services"),
        separator("app:3"),
        roleItem("hide"),
        roleItem("hideOthers"),
        roleItem("unhide"),
        separator("app:4"),
        roleItem("quit"),
      ]),
    });
  }

  // File menu
  const fileItems: MenuItemModel[] = [
    ...pick(["nav.home", "file.compareClipboard", "session.compareParents"]),
    separator("file:1"),
    ...pick(["file.saveLeft", "file.saveRight", "file.saveMerged"]),
    separator("file:report"),
    ...pick(["file.exportReport", "file.printReport"]),
    separator("file:2"),
    recentSubmenu,
    separator("file:3"),
    ...pick(["tab.close", "tab.reopenClosed"]),
    ...(!isMac ? [separator("file:settings"), ...pick(["settings.open"])] : []),
    ...collectRegisteredContributions(registry, "file", included, ctx, overrides),
    separator("file:end"),
    isMac ? roleItem("close", "file") : roleItem("quit", "file"),
  ];
  menus.push({
    id: "file",
    label: tc("commands.menu.file", "File"),
    items: cleanSeparators(fileItems),
  });

  // Edit menu
  const editItems: MenuItemModel[] = [
    ...pick(["edit.undo", "edit.redo"]),
    separator("edit:1"),
    roleItem("cut"),
    roleItem("copy"),
    roleItem("paste"),
    roleItem("selectAll"),
    separator("edit:2"),
    ...pick(["search.find", "search.replace", "search.goto", "search.nextMatch", "search.prevMatch"]),
    ...collectRegisteredContributions(registry, "edit", included, ctx, overrides),
  ];
  menus.push({
    id: "edit",
    label: tc("commands.menu.edit", "Edit"),
    items: cleanSeparators(editItems),
  });

  // Session menu
  const sessionItems: MenuItemModel[] = [
    ...pick([
      "session.refresh",
      "session.save",
      "session.toggleLock",
      "nav.back",
      "nav.forward",
    ]),
    separator("session:1"),
    ...pick(["session.manage", "workspace.manage"]),
    separator("session:2"),
    openTabsSubmenu,
    ...pick(["tab.pin", "tab.next", "tab.prev"]),
    ...collectRegisteredContributions(registry, "session", included, ctx, overrides),
  ];
  menus.push({
    id: "session",
    label: tc("commands.menu.session", "Session"),
    items: cleanSeparators(sessionItems),
  });

  // Actions menu (comparison, folder, merge actions)
  const actionItems: MenuItemModel[] = [
    ...pick(["compare.nextDiff", "compare.prevDiff"]),
    separator("actions:1"),
    ...pick([
      "compare.copyBlockLeftToRight",
      "compare.copyBlockRightToLeft",
      "compare.copyAllLeftToRight",
      "compare.copyAllRightToLeft",
    ]),
    separator("actions:2"),
    ...pick([
      "folder.compareSelected",
      "folder.markForCompare",
      "folder.compareWithMarked",
      "folder.copyLeftToRight",
      "folder.copyRightToLeft",
      "folder.moveLeftToRight",
      "folder.moveRightToLeft",
      "folder.deleteSelected",
      "folder.mirrorLeftToRight",
      "folder.selectAll",
      "folder.invertSelection",
      "folder.selectDiffs",
      "folder.selectUnreviewedDiffs",
      "folder.goToFolder",
      "folder.toggleSyncNav",
      "folder.expandAll",
      "folder.collapseAll",
    ]),
    separator("actions:3"),
    ...pick([
      "merge.takeLeft",
      "merge.takeRight",
      "merge.takeBase",
      "merge.takeBoth",
      "merge.toggleReviewed",
    ]),
    ...collectRegisteredContributions(registry, "actions", included, ctx, overrides),
  ];
  menus.push({
    id: "actions",
    label: tc("commands.menu.actions", "Actions"),
    items: cleanSeparators(actionItems),
  });

  // View menu
  const viewItems: MenuItemModel[] = [
    ...pick([
      "palette.open",
      "view.toggleTheme",
      "view.toggleWordWrap",
      "view.toggleWhitespace",
      "view.toggleLineNumbers",
      "compare.toggleIgnoreWhitespace",
      "compare.toggleIgnoreCase",
    ]),
    ...collectRegisteredContributions(registry, "view", included, ctx, overrides),
    separator("view:1"),
    roleItem("reload"),
    roleItem("forceReload"),
    ...(dynamic?.isPackaged ? [] : [roleItem("toggleDevTools")]),
    separator("view:2"),
    roleItem("resetZoom"),
    roleItem("zoomIn"),
    roleItem("zoomOut"),
    separator("view:3"),
    roleItem("togglefullscreen"),
  ];
  menus.push({
    id: "view",
    label: tc("commands.menu.view", "View"),
    items: cleanSeparators(viewItems),
  });

  if (isMac) {
    menus.push({
      id: "window",
      label: tc("commands.menu.window", "Window"),
      items: cleanSeparators([
        roleItem("minimize"),
        roleItem("zoom"),
        separator("window:1"),
        roleItem("front"),
        ...collectRegisteredContributions(registry, "window", included, ctx, overrides),
      ]),
    });
  } else {
    menus.push({
      id: "tools",
      label: tc("commands.menu.tools", "Tools"),
      items: cleanSeparators([
        ...pick(["palette.open", "settings.open", "settings.openAppearance", "help.shortcuts"]),
        separator("tools:1"),
        ...pick(["settings.resetAll"]),
        ...collectRegisteredContributions(registry, "tools", included, ctx, overrides),
      ]),
    });
  }

  // Help menu (includes Search Commands… which opens the Command Palette)
  const searchCmdItem = commandItem(
    registry,
    asCommandId("palette.open"),
    ctx,
    overrides,
    tc("commands.menu.searchCommands", "Search Commands…")
  );
  const helpItems: MenuItemModel[] = [
    ...(searchCmdItem ? [{ ...searchCmdItem, id: "help:search-commands" }] : []),
    ...pick(["help.shortcuts"]),
    ...collectRegisteredContributions(registry, "help", included, ctx, overrides),
  ];
  menus.push({
    id: "help",
    label: tc("commands.menu.help", "Help"),
    items: cleanSeparators(helpItems),
  });

  return {
    platform: ctx.platform,
    menus,
  };
}
