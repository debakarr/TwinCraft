import { describe, it, expect } from "vitest";
import { asCommandId, type CommandDefinition } from "@/lib/commands";
import { buildShortcutRows, filterShortcutRows, shortcutsToMarkdown } from "../shortcuts";

const def = (id: string, keys: string[] | undefined, extra: Partial<CommandDefinition> = {}): CommandDefinition => ({
  id: asCommandId(id),
  titleKey: `t.${id}`,
  category: "compare",
  ...(keys ? { defaultKeybindings: { default: keys } } : {}),
  run: () => {},
  ...extra,
});

describe("shortcut rows", () => {
  const cmds = [
    def("compare.next", ["Alt+ArrowDown"], { when: { view: ["text"] } }),
    def("compare.prev", ["Alt+ArrowUp"]),
    def("misc.unbound", undefined),
    def("misc.clash", ["Alt+ArrowDown"]),
  ];

  it("lists default chords for the platform", () => {
    const rows = buildShortcutRows(cmds, "web");
    const next = rows.find((r) => r.id === "compare.next")!;
    expect(next.chords.length).toBe(1);
    expect(rows.find((r) => r.id === "misc.unbound")!.chords).toEqual([]);
  });

  it("reflects user overrides, including unbinding", () => {
    const rows = buildShortcutRows(cmds, "web", { "compare.next": "Ctrl+J", "compare.prev": null });
    expect(rows.find((r) => r.id === "compare.next")!.chords[0]).toMatch(/J/);
    expect(rows.find((r) => r.id === "compare.prev")!.chords).toEqual([]);
  });

  it("reports conflicts only when scopes overlap and filters by query and view", () => {
    const rows = buildShortcutRows(cmds, "web");
    expect(rows.find((r) => r.id === "misc.clash")!.conflictsWith.length).toBe(1);
    expect(filterShortcutRows(rows, "", "folder").some((r) => r.id === "compare.next")).toBe(false);
    expect(filterShortcutRows(rows, "prev", null).map((r) => r.id)).toEqual(["compare.prev"]);
  });

  it("exports Markdown with bound commands only", () => {
    const md = shortcutsToMarkdown(buildShortcutRows(cmds, "web"));
    expect(md).toContain("| compare.prev |");
    expect(md).not.toContain("misc.unbound");
  });
});
