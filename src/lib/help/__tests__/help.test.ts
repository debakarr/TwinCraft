import { describe, it, expect } from "vitest";
import { commandRegistry } from "@/lib/commands";
import { ensureBuiltinCommandsRegistered } from "@/lib/commands/builtinCommands";
import { getTopic, listTopics, parseBlocks, parseInline, parseTopic, searchTopics, topicForView } from "../index";

describe("help topics", () => {
  it("loads every topic with unique stable ids", () => {
    const topics = listTopics();
    expect(topics.length).toBeGreaterThanOrEqual(8);
    expect(new Set(topics.map((t) => t.id)).size).toBe(topics.length);
    expect(topics[0].id).toBe("getting-started");
  });

  it("only references related topics and commands that exist", () => {
    ensureBuiltinCommandsRegistered(commandRegistry);
    const ids = new Set(listTopics().map((t) => t.id));
    for (const t of listTopics()) {
      for (const r of t.related) expect(ids.has(r), `${t.id} -> ${r}`).toBe(true);
      for (const c of t.commands) {
        // help.center is registered by the Help entry points, the rest are built in.
        if (c === "help.center") continue;
        expect(commandRegistry.has(c as never), `${t.id} -> ${c}`).toBe(true);
      }
    }
  });

  it("falls back to the index for unknown ids and maps views to topics", () => {
    expect(getTopic("nope").id).toBe("getting-started");
    expect(getTopic(null).id).toBe("getting-started");
    expect(topicForView("folder").id).toBe("folder-statuses");
    expect(topicForView("merge").id).toBe("three-way-merge");
    expect(topicForView("text").id).toBe("what-is-compared");
    expect(topicForView("unknown-view").id).toBe("getting-started");
  });

  it("searches title, keywords and body, and requires every word", () => {
    expect(searchTopics("conflict")[0].topic.id).toBe("three-way-merge");
    expect(searchTopics("hotkeys")[0].topic.id).toBe("keyboard-shortcuts");
    expect(searchTopics("crc")[0].snippet.length).toBeGreaterThan(0);
    expect(searchTopics("conflict zzzzqq")).toEqual([]);
    expect(searchTopics("  ").length).toBe(listTopics().length);
  });

  it("rejects malformed topics", () => {
    expect(parseTopic("no frontmatter")).toBeNull();
    expect(parseTopic("---\nid: Bad Id\ntitle: x\n---\nbody")).toBeNull();
  });

  it("parses blocks and inline spans without producing HTML", () => {
    const blocks = parseBlocks("# T\n\nHello **bold** `code`\nsecond line\n\n1. a\n2. b\n\n- x");
    expect(blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "list", "list"]);
    expect(parseInline("a **b** `<script>`")).toEqual([
      { kind: "text", text: "a " },
      { kind: "bold", text: "b" },
      { kind: "text", text: " " },
      { kind: "code", text: "<script>" },
    ]);
  });
});
