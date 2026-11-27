import { tc } from "./i18n";
import {
  formatChordForDisplay,
  formatChordForScreenReader,
  resolveCommandKeybindings,
} from "./keybindings";
import type { CommandRegistry } from "./registry";
import {
  asCommandId,
  type CommandContext,
  type CommandId,
  type CommandView,
  type KeybindingOverrideMap,
  type ToolbarItem,
  type ToolbarLayout,
  type ToolbarLayoutOverride,
} from "./types";

export const DEFAULT_TOOLBAR_LAYOUTS: Readonly<Record<string, ToolbarLayout>> = {
  home: {
    view: "home",
    overflow: "menu",
    items: [
      { commandId: asCommandId("palette.open"), showLabel: "auto" },
      { commandId: asCommandId("file.compareClipboard"), showLabel: "auto" },
      { commandId: asCommandId("session.manage"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("workspace.manage"), showLabel: "auto" },
      { commandId: asCommandId("settings.open"), showLabel: "never", separatorBefore: true },
    ],
  },
  text: {
    view: "text",
    overflow: "menu",
    items: [
      { commandId: asCommandId("compare.prevDiff"), showLabel: "never" },
      { commandId: asCommandId("compare.nextDiff"), showLabel: "never" },
      { commandId: asCommandId("compare.copyBlockLeftToRight"), showLabel: "never", separatorBefore: true },
      { commandId: asCommandId("compare.copyBlockRightToLeft"), showLabel: "never" },
      { commandId: asCommandId("edit.undo"), showLabel: "never", separatorBefore: true },
      { commandId: asCommandId("edit.redo"), showLabel: "never" },
      { commandId: asCommandId("search.find"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("search.goto"), showLabel: "auto" },
      { commandId: asCommandId("compare.toggleIgnoreWhitespace"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("compare.toggleIgnoreCase"), showLabel: "auto" },
      { commandId: asCommandId("file.saveLeft"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("file.saveRight"), showLabel: "auto" },
      { commandId: asCommandId("file.exportReport"), showLabel: "auto", separatorBefore: true },
    ],
  },
  merge: {
    view: "merge",
    overflow: "menu",
    items: [
      { commandId: asCommandId("compare.prevDiff"), showLabel: "never" },
      { commandId: asCommandId("compare.nextDiff"), showLabel: "never" },
      { commandId: asCommandId("merge.takeLeft"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("merge.takeRight"), showLabel: "auto" },
      { commandId: asCommandId("merge.takeBase"), showLabel: "auto" },
      { commandId: asCommandId("merge.takeBoth"), showLabel: "auto" },
      { commandId: asCommandId("edit.undo"), showLabel: "never", separatorBefore: true },
      { commandId: asCommandId("edit.redo"), showLabel: "never" },
      { commandId: asCommandId("search.find"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("file.saveMerged"), showLabel: "always", separatorBefore: true },
      { commandId: asCommandId("file.exportReport"), showLabel: "auto" },
    ],
  },
  folder: {
    view: "folder",
    overflow: "menu",
    items: [
      { commandId: asCommandId("folder.copyLeftToRight"), showLabel: "auto" },
      { commandId: asCommandId("folder.copyRightToLeft"), showLabel: "auto" },
      { commandId: asCommandId("folder.mirrorLeftToRight"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("folder.expandAll"), showLabel: "never", separatorBefore: true },
      { commandId: asCommandId("folder.collapseAll"), showLabel: "never" },
      { commandId: asCommandId("session.refresh"), showLabel: "never", separatorBefore: true },
      { commandId: asCommandId("file.exportReport"), showLabel: "auto", separatorBefore: true },
    ],
  },
  hex: {
    view: "hex",
    overflow: "menu",
    items: [
      { commandId: asCommandId("compare.prevDiff"), showLabel: "never" },
      { commandId: asCommandId("compare.nextDiff"), showLabel: "never" },
      { commandId: asCommandId("search.find"), showLabel: "auto", separatorBefore: true },
      { commandId: asCommandId("search.goto"), showLabel: "auto" },
      { commandId: asCommandId("edit.undo"), showLabel: "never", separatorBefore: true },
      { commandId: asCommandId("edit.redo"), showLabel: "never" },
      { commandId: asCommandId("file.exportReport"), showLabel: "auto", separatorBefore: true },
    ],
  },
};

export interface ResolvedToolbarItem {
  commandId: CommandId;
  label: string;
  description?: string;
  icon?: string;
  showLabel: "always" | "never" | "auto";
  separatorBefore: boolean;
  enabled: boolean;
  disabledReason?: string;
  checked?: boolean;
  shortcutDisplay?: string;
  shortcutScreenReader?: string;
  tooltip: string;
}

/** Parse persisted toolbar layout override map from JSON string safely. */
export function parseToolbarOverrides(raw: unknown): Record<string, ToolbarLayoutOverride> {
  if (typeof raw !== "string" || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, ToolbarLayoutOverride> = {};
    for (const [view, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      if (view === "__proto__" || view === "constructor" || view === "prototype") continue;
      const obj = val as Record<string, unknown>;
      const entry: ToolbarLayoutOverride = {};
      if (Array.isArray(obj.order) && obj.order.every((x) => typeof x === "string")) {
        entry.order = obj.order as string[];
      }
      if (Array.isArray(obj.hidden) && obj.hidden.every((x) => typeof x === "string")) {
        entry.hidden = obj.hidden as string[];
      }
      if (obj.showLabel === "always" || obj.showLabel === "never" || obj.showLabel === "auto") {
        entry.showLabel = obj.showLabel;
      }
      out[view] = entry;
    }
    return out;
  } catch {
    return {};
  }
}

export function serializeToolbarOverrides(
  overrides: Readonly<Record<string, ToolbarLayoutOverride>>
): string {
  return JSON.stringify(overrides);
}

/**
 * Resolve toolbar items for a view by combining the default layout,
 * optional user customization override, `CommandRegistry`, and `CommandContext`.
 */
export function resolveToolbarItems(
  view: CommandView,
  registry: CommandRegistry,
  ctx: CommandContext,
  keybindingOverrides?: KeybindingOverrideMap,
  userLayoutOverride?: ToolbarLayoutOverride,
  customLayout?: ToolbarLayout
): ResolvedToolbarItem[] {
  const baseLayout = customLayout ?? DEFAULT_TOOLBAR_LAYOUTS[view];
  if (!baseLayout) return [];

  const hiddenSet = new Set(userLayoutOverride?.hidden ?? []);
  const itemById = new Map<string, ToolbarItem>();
  for (const item of baseLayout.items) {
    itemById.set(item.commandId, item);
  }

  let orderedItems: ToolbarItem[];
  if (userLayoutOverride?.order && userLayoutOverride.order.length > 0) {
    orderedItems = [];
    const seen = new Set<string>();
    for (const id of userLayoutOverride.order) {
      const found = itemById.get(id);
      if (found && !seen.has(id)) {
        orderedItems.push(found);
        seen.add(id);
      }
    }
    for (const item of baseLayout.items) {
      if (!seen.has(item.commandId)) {
        orderedItems.push(item);
      }
    }
  } else {
    orderedItems = [...baseLayout.items];
  }

  const resolved: ResolvedToolbarItem[] = [];
  for (const item of orderedItems) {
    if (hiddenSet.has(item.commandId)) continue;
    const def = registry.get(item.commandId);
    if (!def) continue;
    if (!registry.isVisible(item.commandId, ctx)) continue;

    const label = tc(def.titleKey, def.id);
    const description = def.descriptionKey ? tc(def.descriptionKey) : undefined;
    const enabledState = registry.getEnabledState(item.commandId, ctx);
    const enabled = enabledState === true;
    const checked = registry.isChecked(item.commandId, ctx);
    const chords = resolveCommandKeybindings(def, keybindingOverrides, ctx.platform);
    const primary = chords[0];
    const shortcutDisplay = primary ? formatChordForDisplay(primary, ctx.platform) : undefined;
    const shortcutScreenReader = primary
      ? formatChordForScreenReader(primary, ctx.platform)
      : undefined;

    const tooltip = !enabled
      ? `${label} — ${enabledState}`
      : shortcutDisplay
        ? `${label} (${shortcutDisplay})`
        : label;

    resolved.push({
      commandId: def.id,
      label,
      description,
      icon: def.icon,
      showLabel: userLayoutOverride?.showLabel ?? item.showLabel ?? "auto",
      separatorBefore: Boolean(item.separatorBefore),
      enabled,
      disabledReason: enabled ? undefined : enabledState,
      checked,
      shortcutDisplay,
      shortcutScreenReader,
      tooltip,
    });
  }

  return resolved;
}
