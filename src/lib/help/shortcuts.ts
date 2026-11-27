/**
 * Read-only keyboard shortcut listing generated from the command registry (#34).
 * Reflects the platform's default chords and the user's overrides.
 */
import {
  detectKeybindingConflicts,
  formatChordForDisplay,
  resolveCommandKeybindings,
  tc,
  type CommandCategory,
  type CommandDefinition,
  type CommandPlatform,
  type KeybindingOverrideMap,
} from "@/lib/commands";

export interface ShortcutRow {
  id: string;
  title: string;
  category: CommandCategory;
  categoryLabel: string;
  /** Display strings such as "⌥↓" or "Alt+ArrowDown". Empty when unbound. */
  chords: string[];
  /** Other command titles that share a chord while their scopes overlap. */
  conflictsWith: string[];
  views: readonly string[] | undefined;
}

export function buildShortcutRows(
  commands: readonly CommandDefinition[],
  platform: CommandPlatform,
  overrides: KeybindingOverrideMap = {}
): ShortcutRow[] {
  const titles = new Map(commands.map((c) => [c.id as string, tc(c.titleKey, c.id)]));
  const conflicts = detectKeybindingConflicts(commands, overrides, platform).filter((c) => c.scopesOverlap);
  const conflictMap = new Map<string, Set<string>>();
  for (const c of conflicts) {
    const a = c.commandA as string;
    const b = c.commandB as string;
    (conflictMap.get(a) ?? conflictMap.set(a, new Set()).get(a)!).add(titles.get(b) ?? b);
    (conflictMap.get(b) ?? conflictMap.set(b, new Set()).get(b)!).add(titles.get(a) ?? a);
  }
  return commands
    .map((def) => ({
      id: def.id as string,
      title: titles.get(def.id as string) ?? def.id,
      category: def.category,
      categoryLabel: tc(`commands.category.${def.category}`, def.category),
      chords: resolveCommandKeybindings(def, overrides, platform).map((raw) =>
        formatChordForDisplay(raw, platform)
      ),
      conflictsWith: [...(conflictMap.get(def.id as string) ?? [])],
      views: def.when?.view,
    }))
    .sort(
      (a, b) =>
        a.categoryLabel.localeCompare(b.categoryLabel) || a.title.localeCompare(b.title)
    );
}

/** Rows matching a text query (title, category or chord) and optionally a view. */
export function filterShortcutRows(
  rows: readonly ShortcutRow[],
  query: string,
  view: string | null
): ShortcutRow[] {
  const q = query.trim().toLowerCase();
  return rows.filter((r) => {
    if (view && r.views && !r.views.includes(view)) return false;
    if (!q) return true;
    return (
      r.title.toLowerCase().includes(q) ||
      r.categoryLabel.toLowerCase().includes(q) ||
      r.chords.some((c) => c.toLowerCase().includes(q))
    );
  });
}

/** Markdown table of the given rows (bound commands first in each category). */
export function shortcutsToMarkdown(rows: readonly ShortcutRow[]): string {
  const lines = ["# Keyboard shortcuts", ""];
  let category = "";
  for (const r of rows) {
    if (r.chords.length === 0) continue;
    if (r.categoryLabel !== category) {
      category = r.categoryLabel;
      lines.push("", `## ${category}`, "", "| Command | Shortcut |", "| --- | --- |");
    }
    lines.push(`| ${r.title.replace(/\|/g, "\\|")} | ${r.chords.map((c) => `\`${c}\``).join(", ")} |`);
  }
  return lines.join("\n") + "\n";
}
