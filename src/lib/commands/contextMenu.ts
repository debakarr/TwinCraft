import { tc } from "./i18n";
import {
  formatChordForDisplay,
  formatChordForScreenReader,
  matchesWhen,
  resolveCommandKeybindings,
} from "./keybindings";
import type { CommandRegistry } from "./registry";
import type {
  CommandContext,
  CommandDefinition,
  CommandId,
  ContextMenuContribution,
  ContextMenuSurface,
  KeybindingOverrideMap,
} from "./types";

export interface ContextMenuItemModel {
  kind: "command";
  id: string;
  commandId: CommandId;
  label: string;
  icon?: string;
  group: string;
  order: number;
  enabled: boolean;
  disabledReason?: string;
  checked?: boolean;
  shortcutDisplay?: string;
  shortcutScreenReader?: string;
  separatorBefore?: boolean;
}

/**
 * Build a grouped, ordered context menu model for `surface` purely from registered
 * command `contextMenu` contributions.
 */
export function buildContextMenuModel(
  registry: CommandRegistry,
  surface: ContextMenuSurface,
  ctx: CommandContext,
  overrides?: KeybindingOverrideMap
): ContextMenuItemModel[] {
  const matched: Array<{ def: CommandDefinition; contrib: ContextMenuContribution }> = [];

  for (const def of registry.list({ visibleIn: ctx })) {
    if (!def.contextMenu) continue;
    const contribs = Array.isArray(def.contextMenu) ? def.contextMenu : [def.contextMenu];
    for (const c of contribs) {
      if (c.surface !== surface) continue;
      if (!matchesWhen(c.when, ctx)) continue;
      matched.push({ def, contrib: c });
      break;
    }
  }

  matched.sort((a, b) => {
    const gCmp = a.contrib.group.localeCompare(b.contrib.group);
    if (gCmp !== 0) return gCmp;
    return a.contrib.order - b.contrib.order;
  });

  const out: ContextMenuItemModel[] = [];
  let lastGroup: string | null = null;
  for (const { def, contrib } of matched) {
    const enabledState = registry.getEnabledState(def.id, ctx);
    const enabled = enabledState === true;
    const checked = registry.isChecked(def.id, ctx);
    const chords = resolveCommandKeybindings(def, overrides, ctx.platform);
    const primary = chords[0];

    out.push({
      kind: "command",
      id: `ctx:${surface}:${def.id}`,
      commandId: def.id,
      label: tc(def.titleKey, def.id),
      icon: def.icon,
      group: contrib.group,
      order: contrib.order,
      enabled,
      disabledReason: enabled ? undefined : enabledState,
      checked,
      shortcutDisplay: primary ? formatChordForDisplay(primary, ctx.platform) : undefined,
      shortcutScreenReader: primary ? formatChordForScreenReader(primary, ctx.platform) : undefined,
      separatorBefore: lastGroup !== null && lastGroup !== contrib.group,
    });
    lastGroup = contrib.group;
  }

  return out;
}
