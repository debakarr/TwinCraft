/**
 * Pure, worker-safe folder comparison core.
 * Zero DOM, File, fileStore, React, Zustand, or Electron dependencies.
 */
import { contentEqual, getGrammar } from "./compare";
import { extractDocumentBytes } from "./convert/registry";
import { resolveFormat, rulesFor } from "./formats";
import { isIgnored, parseGitIgnore, type GitIgnoreMatcher } from "./gitignore";
import type {
  EntryStatus,
  FolderCompareOptions,
  FolderCompareResult,
  FolderContentMode,
  FolderEntry,
  FolderStats,
} from "@/types";
import type { FolderFileInput, FolderScanPayload } from "./jobs/protocol";

export const MTIME_SKEW_MS = 2000;
export const FORMAT_SAMPLE_BYTES = 8192;

export function resolveFolderContentMode(opts: FolderCompareOptions): FolderContentMode {
  if (opts.content === "rules") return "rules";
  if (opts.content === "none") return "none";
  if (!opts.compare_contents) return "none";
  return opts.content ?? "binary";
}

function hasHiddenSegment(relPath: string): boolean {
  return relPath.split("/").some((seg) => seg.startsWith("."));
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .trim()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0001")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0001/g, ".*")
    .replace(/\?/g, "[^/]");
  return new RegExp(`^${escaped}$`, "i");
}

function matchesAny(relPath: string, filterList: string): boolean {
  const patterns = filterList
    .split(/[;|]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (patterns.length === 0) return false;
  const name = relPath.split("/").pop() ?? relPath;
  return patterns.some((p) => {
    const re = globToRegExp(p);
    return re.test(relPath) || re.test(name);
  });
}

export function passesFolderFilters(relPath: string, opts: FolderCompareOptions): boolean {
  const depth = relPath.split("/").length;
  if (!opts.include_hidden && hasHiddenSegment(relPath)) return false;
  if (!opts.include_subfolders && depth > 1) return false;
  if (opts.exclude_filter && matchesAny(relPath, opts.exclude_filter)) return false;
  if (opts.file_filter && !matchesAny(relPath, opts.file_filter)) return false;
  return true;
}

export function buffersEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Async rules-aware pair comparison supporting built-in document text extractors.
 * Falls back cleanly to binary comparison with a recorded reason if extraction fails.
 */
export async function compareFilePairAsync(
  relPath: string,
  l: FolderFileInput | undefined,
  r: FolderFileInput | undefined,
  opts: FolderCompareOptions
): Promise<{ status: EntryStatus; conversionFallback?: string }> {
  if (!l || !r) {
    return { status: compareFilePairPure(relPath, l, r, opts) };
  }
  const mode = resolveFolderContentMode(opts);
  if (mode === "rules") {
    const lb = l.buffer ? new Uint8Array(l.buffer) : new Uint8Array(0);
    const rb = r.buffer ? new Uint8Array(r.buffer) : new Uint8Array(0);
    const sample =
      lb.byteLength > 0 ? lb.subarray(0, FORMAT_SAMPLE_BYTES) : rb.subarray(0, FORMAT_SAMPLE_BYTES);
    const format = resolveFormat({ path: relPath, sample });
    if (format.conversion?.kind === "builtin" && format.conversion.id) {
      try {
        const [leftEx, rightEx] = await Promise.all([
          extractDocumentBytes(lb, relPath, {
            extractorId: format.conversion.id,
            size: l.size,
            mtimeMs: l.lastModified,
          }),
          extractDocumentBytes(rb, relPath, {
            extractorId: format.conversion.id,
            size: r.size,
            mtimeMs: r.lastModified,
          }),
        ]);
        const effectiveRules = rulesFor(format, opts.rules ? { rules: opts.rules } : undefined);
        const grammar = format.grammarId ? getGrammar(format.grammarId) : undefined;
        const eq = contentEqual(
          { bytes: lb, text: leftEx.text },
          { bytes: rb, text: rightEx.text },
          effectiveRules,
          grammar
        );
        return { status: eq ? "equal" : "different" };
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        const binEq = l.size === r.size && buffersEqual(lb, rb);
        return {
          status: binEq ? "equal" : "different",
          conversionFallback: `Text extraction failed (${reason}); fell back to binary comparison.`,
        };
      }
    }
  }
  return { status: compareFilePairPure(relPath, l, r, opts) };
}

export function compareFilePairPure(
  relPath: string,
  l: FolderFileInput | undefined,
  r: FolderFileInput | undefined,
  opts: FolderCompareOptions
): EntryStatus {
  if (l && !r) return "left_only";
  if (!l && r) return "right_only";
  if (!l || !r) throw new Error("unreachable");

  const mode = resolveFolderContentMode(opts);

  if (mode === "rules") {
    const lb = l.buffer ? new Uint8Array(l.buffer) : new Uint8Array(0);
    const rb = r.buffer ? new Uint8Array(r.buffer) : new Uint8Array(0);
    const sample = lb.byteLength > 0 ? lb.subarray(0, FORMAT_SAMPLE_BYTES) : rb.subarray(0, FORMAT_SAMPLE_BYTES);
    const format = resolveFormat({ path: relPath, sample });
    if (format.view === "hex" || format.view === "picture") {
      if (l.size !== r.size) return "different";
      return buffersEqual(lb, rb) ? "equal" : "different";
    }
    const effectiveRules = rulesFor(format, opts.rules ? { rules: opts.rules } : undefined);
    const grammar = format.grammarId ? getGrammar(format.grammarId) : undefined;
    return contentEqual({ bytes: lb }, { bytes: rb }, effectiveRules, grammar)
      ? "equal"
      : "different";
  }

  if (l.size !== r.size) return "different";

  if (mode === "binary") {
    if (l.buffer && r.buffer) {
      return buffersEqual(new Uint8Array(l.buffer), new Uint8Array(r.buffer))
        ? "equal"
        : "different";
    }
    // Sizes equal and both buffers empty (0-byte files).
    if (l.size === 0) return "equal";
  }

  const lm = l.lastModified ?? 0;
  const rm = r.lastModified ?? 0;
  if (Math.abs(lm - rm) < MTIME_SKEW_MS) return "equal";
  return lm > rm ? "left_newer" : "right_newer";
}

interface Agg {
  hasLeft: boolean;
  hasRight: boolean;
  allEqual: boolean;
}

function aggregate(children: FolderEntry[]): Agg {
  let hasLeft = false;
  let hasRight = false;
  let allEqual = true;
  for (const c of children) {
    if (c.status !== "right_only" && c.status !== "folder_right_only") hasLeft = true;
    if (c.status !== "left_only" && c.status !== "folder_left_only") hasRight = true;
    if (c.status !== "equal" && c.status !== "folder_equal") allEqual = false;
  }
  return { hasLeft, hasRight, allEqual };
}

function folderStatusFrom(
  agg: Agg,
  onLeft: boolean,
  onRight: boolean,
  hasChildren: boolean
): EntryStatus {
  if (!hasChildren) {
    if (onLeft && onRight) return "folder_equal";
    if (onLeft) return "folder_left_only";
    if (onRight) return "folder_right_only";
    return "folder_equal";
  }
  if (agg.allEqual && onLeft === onRight) return "folder_equal";
  if (!agg.hasLeft && !onLeft) return "folder_right_only";
  if (!agg.hasRight && !onRight) return "folder_left_only";
  if (agg.allEqual) return "folder_equal";
  return "folder_different";
}

export interface FolderScanHooks {
  checkCancelled?: () => void;
  onProgress?: (done: number, total: number, phase: string) => void;
}

const YIELD_INTERVAL_MS = 8;

function yieldTick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function buildMatchersFromInputs(
  inputs: FolderScanPayload["leftGitIgnores"]
): GitIgnoreMatcher[] {
  if (!inputs || inputs.length === 0) return [];
  const sorted = [...inputs].sort(
    (a, b) =>
      (a.baseDir === "" ? 0 : a.baseDir.split("/").length) -
      (b.baseDir === "" ? 0 : b.baseDir.split("/").length)
  );
  const out: GitIgnoreMatcher[] = [];
  for (const item of sorted) {
    const matcher = parseGitIgnore(item.content, item.baseDir);
    if (matcher.patterns.length > 0) out.push(matcher);
  }
  return out;
}

/**
 * Pure async folder scan over serializable `FolderScanPayload`.
 * Yields periodically so cancellation messages can abort mid-tree.
 */
export async function compareFolderScanAsync(
  payload: FolderScanPayload,
  hooks?: FolderScanHooks
): Promise<FolderCompareResult> {
  const { options } = payload;
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, 1, "indexing");

  const norm = (p: string) => (options.respect_case ? p : p.toLowerCase());

  const leftByNorm = new Map<string, FolderFileInput>();
  const rightByNorm = new Map<string, FolderFileInput>();
  const displayByNorm = new Map<string, string>();

  for (const f of payload.leftFiles) {
    if (!passesFolderFilters(f.relPath, options)) continue;
    const k = norm(f.relPath);
    leftByNorm.set(k, f);
    displayByNorm.set(k, f.relPath);
  }
  for (const f of payload.rightFiles) {
    if (!passesFolderFilters(f.relPath, options)) continue;
    const k = norm(f.relPath);
    rightByNorm.set(k, f);
    if (!displayByNorm.has(k)) displayByNorm.set(k, f.relPath);
  }

  const respectGitIgnore = options.respect_gitignore !== false;
  const leftMatchers = respectGitIgnore ? buildMatchersFromInputs(payload.leftGitIgnores) : [];
  const rightMatchers = respectGitIgnore ? buildMatchersFromInputs(payload.rightGitIgnores) : [];

  const isPathIgnored = (displayPath: string, isDir: boolean): boolean =>
    isIgnored(displayPath, isDir, leftMatchers) ||
    isIgnored(displayPath, isDir, rightMatchers);

  const pairs: Array<[string, FolderFileInput | undefined, FolderFileInput | undefined]> = [];
  for (const [key, l] of leftByNorm) pairs.push([key, l, rightByNorm.get(key)]);
  for (const [key, r] of rightByNorm) {
    if (!leftByNorm.has(key)) pairs.push([key, undefined, r]);
  }

  type Node = {
    name: string;
    children: Map<string, Node>;
    entry?: FolderEntry;
    onLeft?: boolean;
    onRight?: boolean;
  };
  const root: Node = { name: "", children: new Map() };

  const ensureNode = (relPath: string): Node => {
    const parts = relPath.split("/");
    let node = root;
    for (const part of parts) {
      let child = node.children.get(part);
      if (!child) {
        child = { name: part, children: new Map() };
        node.children.set(part, child);
      }
      node = child;
    }
    return node;
  };

  if (options.include_subfolders !== false && !options.file_filter) {
    const leftDirNorms = new Set<string>();
    const rightDirNorms = new Set<string>();
    const dirDisplay = new Map<string, string>();
    for (const d of payload.leftDirs ?? []) {
      const n = norm(d);
      leftDirNorms.add(n);
      dirDisplay.set(n, d);
    }
    for (const d of payload.rightDirs ?? []) {
      const n = norm(d);
      rightDirNorms.add(n);
      if (!dirDisplay.has(n)) dirDisplay.set(n, d);
    }
    for (const [n, displayDir] of dirDisplay) {
      const node = ensureNode(displayDir);
      if (leftDirNorms.has(n)) node.onLeft = true;
      if (rightDirNorms.has(n)) node.onRight = true;
    }
  }

  const stats: FolderStats = {
    equal: 0,
    different: 0,
    left_only: 0,
    right_only: 0,
    folders_compared: 0,
  };

  const precomputed = payload.precomputedStatuses;
  const totalPairs = Math.max(1, pairs.length);
  let lastYield = Date.now();

  for (let i = 0; i < pairs.length; i++) {
    hooks?.checkCancelled?.();
    if (Date.now() - lastYield >= YIELD_INTERVAL_MS) {
      await yieldTick();
      lastYield = Date.now();
      hooks?.checkCancelled?.();
    }

    const [key, l, r] = pairs[i];
    const displayPath = displayByNorm.get(key) ?? key;
    const preStatus = precomputed?.[key] ?? precomputed?.[displayPath];
    let status: EntryStatus;
    let conversionFallback: string | undefined;
    if (preStatus !== undefined) {
      status = preStatus;
    } else {
      const cmp = await compareFilePairAsync(displayPath, l, r, options);
      status = cmp.status;
      conversionFallback = cmp.conversionFallback;
    }

    switch (status) {
      case "equal":
        stats.equal++;
        break;
      case "different":
      case "left_newer":
      case "right_newer":
        stats.different++;
        break;
      case "left_only":
        stats.left_only++;
        break;
      case "right_only":
        stats.right_only++;
        break;
    }

    const parts = displayPath.split("/");
    for (let p = 1; p < parts.length; p++) {
      const anc = ensureNode(parts.slice(0, p).join("/"));
      if (l) anc.onLeft = true;
      if (r) anc.onRight = true;
    }
    const node = ensureNode(displayPath);
    node.entry = {
      name: parts[parts.length - 1],
      relative_path: displayPath,
      is_directory: false,
      status,
      left_size: l ? l.size : null,
      right_size: r ? r.size : null,
      left_modified: l ? (l.lastModified ?? null) : null,
      right_modified: r ? (r.lastModified ?? null) : null,
      children: [],
      is_ignored: isPathIgnored(displayPath, false),
      ...(conversionFallback ? { conversion_fallback: conversionFallback } : {}),
    };

    hooks?.onProgress?.(i + 1, totalPairs, "comparing");
  }

  hooks?.checkCancelled?.();
  hooks?.onProgress?.(totalPairs, totalPairs, "building-tree");

  const buildTree = (node: Node, prefix: string): FolderEntry[] => {
    const entries: FolderEntry[] = [];
    for (const child of node.children.values()) {
      if (child.entry) {
        entries.push(child.entry);
      } else {
        const fullPath = prefix ? `${prefix}/${child.name}` : child.name;
        const children = buildTree(child, fullPath);
        const ignored = isPathIgnored(fullPath, true);
        entries.push({
          name: child.name,
          relative_path: fullPath,
          is_directory: true,
          status: folderStatusFrom(
            aggregate(children),
            Boolean(child.onLeft),
            Boolean(child.onRight),
            children.length > 0
          ),
          left_size: null,
          right_size: null,
          left_modified: null,
          right_modified: null,
          children,
          is_ignored: ignored,
        });
        stats.folders_compared++;
      }
    }
    entries.sort((a, b) =>
      a.is_directory !== b.is_directory ? (a.is_directory ? -1 : 1) : a.name.localeCompare(b.name)
    );
    return entries;
  };

  const entries = buildTree(root, "");
  return { entries, stats };
}
