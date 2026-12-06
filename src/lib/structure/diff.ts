/**
 * Structural (path-level) comparison of two parsed JSON documents.
 *
 * Objects are compared by key, so key order and formatting never count as a
 * difference. Arrays are compared by index by default; `arrayMatch: "unordered"`
 * treats them as multisets, and `arrayMatch: "key"` pairs object items by the
 * value of `arrayKey` (for example `id`) so an inserted record does not make
 * every later index look changed.
 */
import type { StructureNode } from "./parse";

export type PathSegment = string | number;

export type StructureChangeKind = "added" | "removed" | "changed" | "type";

export interface StructureChange {
  kind: StructureChangeKind;
  path: PathSegment[];
  pathText: string;
  leftLine?: number;
  rightLine?: number;
  /** Short, single-line preview of the left value. */
  leftPreview?: string;
  rightPreview?: string;
}

export type ArrayMatchMode = "index" | "unordered" | "key";

export interface StructureCompareOptions {
  arrayMatch?: ArrayMatchMode;
  /** Object property used to pair array items when `arrayMatch` is "key". */
  arrayKey?: string;
  /** Absolute tolerance for numbers; 0 means exact. */
  numericTolerance?: number;
  /** Compare strings ignoring case. */
  ignoreCase?: boolean;
  /** Property names skipped wherever they appear (e.g. timestamps). */
  ignoreKeys?: string[];
  /** Stop collecting after this many changes (the summary says so). */
  maxChanges?: number;
}

export interface StructureSummary {
  added: number;
  removed: number;
  changed: number;
  type: number;
  total: number;
}

export interface StructureCompareResult {
  equal: boolean;
  changes: StructureChange[];
  summary: StructureSummary;
  truncated: boolean;
}

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

export function formatPath(path: readonly PathSegment[]): string {
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") out += `[${seg}]`;
    else if (IDENT.test(seg)) out += `.${seg}`;
    else out += `[${JSON.stringify(seg)}]`;
  }
  return out;
}

export function nodeToValue(node: StructureNode): unknown {
  switch (node.type) {
    case "object": {
      const out: Record<string, unknown> = {};
      for (const e of node.entries) out[e.key] = nodeToValue(e.value);
      return out;
    }
    case "array":
      return node.items.map(nodeToValue);
    case "null":
      return null;
    default:
      return node.value;
  }
}

/** Canonical form: keys sorted so key order never changes identity. */
function canonical(node: StructureNode, opts: ResolvedOptions): string {
  switch (node.type) {
    case "object": {
      const parts = node.entries
        .filter((e) => !opts.ignoreKeys.has(e.key))
        .map((e) => [e.key, canonical(e.value, opts)] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .map(([k, v]) => `${JSON.stringify(k)}:${v}`);
      return `{${parts.join(",")}}`;
    }
    case "array": {
      const items = node.items.map((n) => canonical(n, opts));
      if (opts.arrayMatch === "unordered") items.sort();
      return `[${items.join(",")}]`;
    }
    case "string":
      return JSON.stringify(opts.ignoreCase ? node.value.toLowerCase() : node.value);
    case "number":
      return String(node.value);
    case "boolean":
      return String(node.value);
    case "null":
      return "null";
  }
}

export function previewNode(node: StructureNode, max = 80): string {
  let text: string;
  switch (node.type) {
    case "object":
      text = node.entries.length === 0 ? "{}" : `{… ${node.entries.length} keys}`;
      break;
    case "array":
      text = node.items.length === 0 ? "[]" : `[… ${node.items.length} items]`;
      break;
    case "string":
      text = JSON.stringify(node.value);
      break;
    case "number":
      text = node.raw;
      break;
    case "boolean":
      text = String(node.value);
      break;
    case "null":
      text = "null";
      break;
  }
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

interface ResolvedOptions {
  arrayMatch: ArrayMatchMode;
  arrayKey: string;
  numericTolerance: number;
  ignoreCase: boolean;
  ignoreKeys: Set<string>;
  maxChanges: number;
}

class Collector {
  readonly changes: StructureChange[] = [];
  truncated = false;
  constructor(private readonly max: number) {}
  get full(): boolean {
    return this.changes.length >= this.max;
  }
  push(change: Omit<StructureChange, "pathText">): void {
    if (this.full) {
      this.truncated = true;
      return;
    }
    this.changes.push({ ...change, pathText: formatPath(change.path) });
  }
}

function scalarEqual(a: StructureNode, b: StructureNode, opts: ResolvedOptions): boolean {
  if (a.type === "number" && b.type === "number") {
    return opts.numericTolerance > 0
      ? Math.abs(a.value - b.value) <= opts.numericTolerance
      : a.value === b.value;
  }
  if (a.type === "string" && b.type === "string") {
    return opts.ignoreCase ? a.value.toLowerCase() === b.value.toLowerCase() : a.value === b.value;
  }
  if (a.type === "boolean" && b.type === "boolean") return a.value === b.value;
  if (a.type === "null" && b.type === "null") return true;
  return false;
}

function walk(
  left: StructureNode,
  right: StructureNode,
  path: PathSegment[],
  opts: ResolvedOptions,
  out: Collector
): void {
  if (out.full) {
    out.truncated = true;
    return;
  }
  if (left.type !== right.type) {
    out.push({
      kind: "type",
      path,
      leftLine: left.line,
      rightLine: right.line,
      leftPreview: previewNode(left),
      rightPreview: previewNode(right),
    });
    return;
  }
  if (left.type === "object" && right.type === "object") {
    const rightMap = new Map(right.entries.map((e) => [e.key, e]));
    const leftKeys = new Set<string>();
    for (const le of left.entries) {
      leftKeys.add(le.key);
      if (opts.ignoreKeys.has(le.key)) continue;
      const re = rightMap.get(le.key);
      if (!re) {
        out.push({
          kind: "removed",
          path: [...path, le.key],
          leftLine: le.keyLine,
          leftPreview: previewNode(le.value),
        });
      } else {
        walk(le.value, re.value, [...path, le.key], opts, out);
      }
    }
    for (const re of right.entries) {
      if (leftKeys.has(re.key) || opts.ignoreKeys.has(re.key)) continue;
      out.push({
        kind: "added",
        path: [...path, re.key],
        rightLine: re.keyLine,
        rightPreview: previewNode(re.value),
      });
    }
    return;
  }
  if (left.type === "array" && right.type === "array") {
    walkArray(left.items, right.items, path, opts, out);
    return;
  }
  if (!scalarEqual(left, right, opts)) {
    out.push({
      kind: "changed",
      path,
      leftLine: left.line,
      rightLine: right.line,
      leftPreview: previewNode(left),
      rightPreview: previewNode(right),
    });
  }
}

function itemKey(node: StructureNode, key: string): string | undefined {
  if (node.type !== "object") return undefined;
  const entry = node.entries.find((e) => e.key === key);
  if (!entry || entry.value.type === "object" || entry.value.type === "array") return undefined;
  return canonicalScalar(entry.value);
}

function canonicalScalar(node: StructureNode): string {
  switch (node.type) {
    case "null":
      return "null";
    case "string":
    case "number":
    case "boolean":
      return `${node.type}:${String(node.value)}`;
    default:
      return node.type;
  }
}

function walkArray(
  left: StructureNode[],
  right: StructureNode[],
  path: PathSegment[],
  opts: ResolvedOptions,
  out: Collector
): void {
  const removed = (i: number) =>
    out.push({
      kind: "removed",
      path: [...path, i],
      leftLine: left[i].line,
      leftPreview: previewNode(left[i]),
    });
  const added = (j: number) =>
    out.push({
      kind: "added",
      path: [...path, j],
      rightLine: right[j].line,
      rightPreview: previewNode(right[j]),
    });

  const useKey =
    opts.arrayMatch === "key" &&
    opts.arrayKey !== "" &&
    left.every((n) => itemKey(n, opts.arrayKey) !== undefined) &&
    right.every((n) => itemKey(n, opts.arrayKey) !== undefined);

  if (useKey) {
    const rightByKey = new Map<string, number>();
    right.forEach((n, j) => {
      const k = itemKey(n, opts.arrayKey)!;
      if (!rightByKey.has(k)) rightByKey.set(k, j);
    });
    const matchedRight = new Set<number>();
    left.forEach((n, i) => {
      const j = rightByKey.get(itemKey(n, opts.arrayKey)!);
      if (j === undefined || matchedRight.has(j)) {
        removed(i);
        return;
      }
      matchedRight.add(j);
      // Report the pair under the right-hand index: it is where the item lives now.
      walk(n, right[j], [...path, j], opts, out);
    });
    right.forEach((_, j) => {
      if (!matchedRight.has(j)) added(j);
    });
    return;
  }

  if (opts.arrayMatch === "unordered") {
    const pool = new Map<string, number[]>();
    right.forEach((n, j) => {
      const c = canonical(n, opts);
      const list = pool.get(c);
      if (list) list.push(j);
      else pool.set(c, [j]);
    });
    const matchedRight = new Set<number>();
    left.forEach((n, i) => {
      const list = pool.get(canonical(n, opts));
      const j = list?.shift();
      if (j === undefined) removed(i);
      else matchedRight.add(j);
    });
    right.forEach((_, j) => {
      if (!matchedRight.has(j)) added(j);
    });
    return;
  }

  const shared = Math.min(left.length, right.length);
  for (let i = 0; i < shared; i++) walk(left[i], right[i], [...path, i], opts, out);
  for (let i = shared; i < left.length; i++) removed(i);
  for (let j = shared; j < right.length; j++) added(j);
}

export function compareStructures(
  left: StructureNode,
  right: StructureNode,
  options: StructureCompareOptions = {}
): StructureCompareResult {
  const opts: ResolvedOptions = {
    arrayMatch: options.arrayMatch ?? "index",
    arrayKey: (options.arrayKey ?? "id").trim(),
    numericTolerance: Math.max(0, options.numericTolerance ?? 0),
    ignoreCase: options.ignoreCase ?? false,
    ignoreKeys: new Set((options.ignoreKeys ?? []).map((k) => k.trim()).filter(Boolean)),
    maxChanges: Math.max(1, options.maxChanges ?? 5000),
  };
  const out = new Collector(opts.maxChanges);
  walk(left, right, [], opts, out);
  const summary: StructureSummary = { added: 0, removed: 0, changed: 0, type: 0, total: 0 };
  for (const c of out.changes) {
    summary[c.kind]++;
    summary.total++;
  }
  return {
    equal: out.changes.length === 0 && !out.truncated,
    changes: out.changes,
    summary,
    truncated: out.truncated,
  };
}

/** Plain-text report, one change per line, used by "Copy as text". */
export function formatStructureReport(result: StructureCompareResult): string {
  if (result.equal) return "Structurally equal";
  const sign: Record<StructureChangeKind, string> = {
    added: "+",
    removed: "-",
    changed: "~",
    type: "!",
  };
  const lines = result.changes.map((c) => {
    if (c.kind === "added") return `${sign.added} ${c.pathText} = ${c.rightPreview}`;
    if (c.kind === "removed") return `${sign.removed} ${c.pathText} = ${c.leftPreview}`;
    return `${sign[c.kind]} ${c.pathText}: ${c.leftPreview} → ${c.rightPreview}`;
  });
  if (result.truncated) lines.push(`… stopped after ${result.changes.length} changes`);
  return lines.join("\n");
}
