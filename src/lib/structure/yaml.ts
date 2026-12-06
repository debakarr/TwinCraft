/**
 * YAML front end for the structure compare: parses with the `yaml` package and
 * converts its AST into the same position-carrying StructureNode tree the JSON
 * parser produces, so one diff engine serves both formats.
 *
 * Aliases are expanded in place (with a budget so a "billion laughs" document
 * cannot blow up memory). A stream with several documents becomes an array of
 * documents, so `$[1].key` addresses the second one.
 */
import {
  LineCounter,
  isAlias,
  isMap,
  isPair,
  isScalar,
  isSeq,
  parseAllDocuments,
  type Document,
} from "yaml";
import type { StructureNode, StructureParseResult } from "./parse";

const MAX_DEPTH = 512;
const MAX_NODES = 500_000;

class YamlFailure extends Error {}

export function parseYamlStructure(text: string): StructureParseResult {
  const lineCounter = new LineCounter();
  let docs: Document.Parsed[];
  try {
    docs = parseAllDocuments(text, { lineCounter, prettyErrors: false, uniqueKeys: false }) as Document.Parsed[];
  } catch (err) {
    return { ok: false, error: { message: String((err as Error).message), line: 1, column: 1 } };
  }
  if (!Array.isArray(docs)) docs = [];
  for (const doc of docs) {
    const first = doc.errors[0];
    if (first) {
      const pos = lineCounter.linePos(first.pos[0]);
      const message = first.message.split("\n")[0].replace(/ at line \d+, column \d+:?$/, "");
      return { ok: false, error: { message, line: pos.line, column: pos.col } };
    }
  }

  const lineOf = (node: unknown): number => {
    const range = (node as { range?: [number, number, number] } | null)?.range;
    return range ? lineCounter.linePos(range[0]).line : 1;
  };
  const duplicateKeys: string[] = [];
  let budget = MAX_NODES;

  const convert = (node: unknown, doc: Document.Parsed, depth: number, line?: number): StructureNode => {
    if (--budget < 0) throw new YamlFailure("Document expands to too many nodes (alias bomb?)");
    if (depth > MAX_DEPTH) throw new YamlFailure(`Nesting deeper than ${MAX_DEPTH} levels`);
    const at = line ?? lineOf(node);
    if (isAlias(node)) {
      const target = node.resolve(doc);
      return convert(target ?? null, doc, depth + 1, at);
    }
    if (isMap(node)) {
      const entries: Extract<StructureNode, { type: "object" }>["entries"] = [];
      const index = new Map<string, number>();
      for (const pair of node.items) {
        if (!isPair(pair)) continue;
        const keyNode = pair.key;
        const keyValue = isScalar(keyNode) ? keyNode.value : keyNode;
        const key = keyValue === null || keyValue === undefined ? "" : String(keyValue);
        const entry = {
          key,
          keyLine: lineOf(keyNode ?? pair.value),
          value: convert(pair.value ?? null, doc, depth + 1, pair.value ? undefined : lineOf(keyNode)),
        };
        const prior = index.get(key);
        if (prior !== undefined) {
          duplicateKeys.push(key);
          entries[prior] = entry;
        } else {
          index.set(key, entries.length);
          entries.push(entry);
        }
      }
      return { type: "object", line: at, entries };
    }
    if (isSeq(node)) {
      return {
        type: "array",
        line: at,
        items: node.items.map((item) => convert(item ?? null, doc, depth + 1)),
      };
    }
    const value = isScalar(node) ? node.value : node;
    if (value === null || value === undefined) return { type: "null", line: at };
    if (typeof value === "boolean") return { type: "boolean", line: at, value };
    if (typeof value === "number" || typeof value === "bigint") {
      const raw = isScalar(node) && typeof node.source === "string" ? node.source : String(value);
      return { type: "number", line: at, value: Number(value), raw };
    }
    if (value instanceof Date) return { type: "string", line: at, value: value.toISOString() };
    return { type: "string", line: at, value: String(value) };
  };

  try {
    if (docs.length === 0) return { ok: true, root: { type: "null", line: 1 }, duplicateKeys };
    if (docs.length === 1) {
      return { ok: true, root: convert(docs[0].contents, docs[0], 0), duplicateKeys };
    }
    const items = docs.map((doc) => convert(doc.contents, doc, 1));
    return { ok: true, root: { type: "array", line: 1, items }, duplicateKeys };
  } catch (err) {
    if (err instanceof YamlFailure) {
      return { ok: false, error: { message: err.message, line: 1, column: 1 } };
    }
    throw err;
  }
}
