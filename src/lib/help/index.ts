/**
 * Help content (#34). Topics live in `docs/help/*.md` with simple frontmatter
 * and are bundled at build time, so help always matches the running version and
 * needs no network.
 */
import type { ViewKind } from "@/lib/views";

export interface HelpTopic {
  id: string;
  title: string;
  keywords: string[];
  related: string[];
  views: string[];
  commands: string[];
  body: string;
}

const RAW = import.meta.glob("../../../docs/help/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

export const HELP_INDEX_ID = "getting-started";

function parseList(raw: string): string[] {
  const inner = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  return inner
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Parse one markdown file with `---` frontmatter. Returns null when `id`/`title` are missing. */
export function parseTopic(raw: string): HelpTopic | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return null;
  const meta: Record<string, string> = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  if (!meta.id || !meta.title || !/^[a-z0-9-]+$/.test(meta.id)) return null;
  return {
    id: meta.id,
    title: meta.title,
    keywords: parseList(meta.keywords ?? ""),
    related: parseList(meta.related ?? ""),
    views: parseList(meta.views ?? ""),
    commands: parseList(meta.commands ?? ""),
    body: m[2].trim(),
  };
}

let cache: HelpTopic[] | null = null;

/** All topics, ordered with getting-started first and the rest by title. */
export function listTopics(): HelpTopic[] {
  if (!cache) {
    cache = Object.values(RAW)
      .map(parseTopic)
      .filter((t): t is HelpTopic => t !== null)
      .sort((a, b) =>
        a.id === HELP_INDEX_ID ? -1 : b.id === HELP_INDEX_ID ? 1 : a.title.localeCompare(b.title)
      );
  }
  return cache;
}

/** Look up a topic. Unknown ids fall back to the index topic. */
export function getTopic(id: string | null | undefined): HelpTopic {
  const topics = listTopics();
  return topics.find((t) => t.id === id) ?? topics.find((t) => t.id === HELP_INDEX_ID) ?? topics[0];
}

/** The topic F1 should open for a view. */
export function topicForView(view: ViewKind | string): HelpTopic {
  const topics = listTopics();
  const primary: Record<string, string> = {
    home: "getting-started",
    text: "what-is-compared",
    hex: "what-is-compared",
    table: "what-is-compared",
    folder: "folder-statuses",
    merge: "three-way-merge",
    "folder-merge": "three-way-merge",
  };
  return (
    topics.find((t) => t.id === primary[view]) ??
    topics.find((t) => t.views.includes(view)) ??
    getTopic(null)
  );
}

export interface HelpSearchResult {
  topic: HelpTopic;
  score: number;
  snippet: string;
}

function snippetFor(body: string, query: string): string {
  const plain = body.replace(/[#*`>_]/g, "").replace(/\s+/g, " ");
  const idx = plain.toLowerCase().indexOf(query.toLowerCase());
  if (idx === -1) return plain.slice(0, 110);
  const start = Math.max(0, idx - 40);
  return (start > 0 ? "…" : "") + plain.slice(start, start + 120);
}

/** Case-insensitive search over title, keywords and body. Every query word must match somewhere. */
export function searchTopics(query: string, topics: readonly HelpTopic[] = listTopics()): HelpSearchResult[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return topics.map((topic) => ({ topic, score: 0, snippet: "" }));
  const results: HelpSearchResult[] = [];
  for (const topic of topics) {
    const title = topic.title.toLowerCase();
    const keywords = topic.keywords.join(" ").toLowerCase();
    const body = topic.body.toLowerCase();
    let score = 0;
    let all = true;
    for (const w of words) {
      let s = 0;
      if (title.includes(w)) s += title.startsWith(w) ? 60 : 40;
      if (keywords.includes(w)) s += 25;
      if (body.includes(w)) s += 5;
      if (s === 0) {
        all = false;
        break;
      }
      score += s;
    }
    if (all) results.push({ topic, score, snippet: snippetFor(topic.body, words[0]) });
  }
  return results.sort((a, b) => b.score - a.score || a.topic.title.localeCompare(b.topic.title));
}

export type HelpBlock =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] };

/** Tiny markdown subset (headings, paragraphs, lists). Inline formatting is handled by the renderer. */
export function parseBlocks(body: string): HelpBlock[] {
  const blocks: HelpBlock[] = [];
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ kind: "paragraph", text: para.join(" ") });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push({ kind: "list", ...list });
    list = null;
  };
  for (const line of body.split(/\r?\n/)) {
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    const li = /^\s*(?:(\d+)\.|[-*])\s+(.*)$/.exec(line);
    if (h) {
      flushPara();
      flushList();
      blocks.push({ kind: "heading", level: h[1].length as 1 | 2 | 3, text: h[2] });
    } else if (li) {
      flushPara();
      const ordered = li[1] !== undefined;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push(li[2]);
    } else if (line.trim() === "") {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line.trim());
    }
  }
  flushPara();
  flushList();
  return blocks;
}

/** Split inline `**bold**` and `` `code` `` spans. Never produces HTML. */
export function parseInline(text: string): Array<{ kind: "text" | "bold" | "code"; text: string }> {
  const out: Array<{ kind: "text" | "bold" | "code"; text: string }> = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m.index > last) out.push({ kind: "text", text: text.slice(last, m.index) });
    const tok = m[0];
    out.push(tok.startsWith("**") ? { kind: "bold", text: tok.slice(2, -2) } : { kind: "code", text: tok.slice(1, -1) });
    last = m.index + tok.length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}
