/**
 * Pure, worker-safe folder comparison core.
 * Zero DOM, File, fileStore, React, Zustand, or Electron dependencies.
 */
import {
  DEFAULT_TIMESTAMP_TOLERANCE_MS,
  FORMAT_SAMPLE_BYTES,
  aggregateFolderChildren,
  buildEntrySideInfo,
  combineVerdict,
  compareContentFromBuffers,
  evaluateQuickTest,
  folderStatusFrom,
  makeErrorOutcome,
  recordLeafStat,
  resolveFolderCriteria,
  shouldRunContentTest,
  type ComparisonDetail,
  type EntrySideInfo,
  type PairCompareOutcome,
} from "./folder";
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

export const MTIME_SKEW_MS = DEFAULT_TIMESTAMP_TOLERANCE_MS;
export { FORMAT_SAMPLE_BYTES };

export function resolveFolderContentMode(opts: FolderCompareOptions): FolderContentMode {
  return resolveFolderCriteria(opts).content;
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

function fileInputToSideInfo(f: FolderFileInput): EntrySideInfo {
  return buildEntrySideInfo({
    size: f.size,
    mtimeMs: f.lastModified ?? 0,
    kind: f.kind ?? "file",
    mode: f.mode,
    uid: f.uid,
    gid: f.gid,
    attrs: f.attrs,
    linkTarget: f.linkTarget,
    crc32: f.crc32,
    version: f.version,
  });
}

/**
 * Async criteria-aware pair comparison over serializable `FolderFileInput`s.
 * Supports all criteria modes (quick, binary, crc32, rules + built-in extractors, version, auto).
 */
export async function compareFilePairAsync(
  relPath: string,
  l: FolderFileInput | undefined,
  r: FolderFileInput | undefined,
  opts: FolderCompareOptions
): Promise<PairCompareOutcome> {
  if (l?.error) return makeErrorOutcome(l.error.code, l.error.message);
  if (r?.error) return makeErrorOutcome(r.error.code, r.error.message);

  if (l && !r) {
    return {
      status: "left_only",
      detail: {
        method: "none",
        quick: { result: "different", reasons: ["present on left side only"] },
      },
    };
  }
  if (!l && r) {
    return {
      status: "right_only",
      detail: {
        method: "none",
        quick: { result: "different", reasons: ["present on right side only"] },
      },
    };
  }
  if (!l || !r) throw new Error("unreachable");

  const criteria = resolveFolderCriteria(opts);
  const leftInfo = fileInputToSideInfo(l);
  const rightInfo = fileInputToSideInfo(r);
  const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);

  if (!shouldRunContentTest(quick, criteria)) {
    const verdict = combineVerdict(quick, undefined, criteria);
    return { status: verdict.status, detail: verdict.detail };
  }

  const lb = l.buffer ? new Uint8Array(l.buffer) : new Uint8Array(0);
  const rb = r.buffer ? new Uint8Array(r.buffer) : new Uint8Array(0);
  const content = await compareContentFromBuffers({
    leftPath: l.relPath || relPath,
    rightPath: r.relPath || relPath,
    leftInfo,
    rightInfo,
    leftBytes: lb,
    rightBytes: rb,
    criteria,
    rulesOverride: opts.rules,
  });
  const verdict = combineVerdict(quick, content, criteria);
  return {
    status: verdict.status,
    detail: verdict.detail,
    ...(content.leftCrc32 !== undefined ? { leftCrc32: content.leftCrc32 } : {}),
    ...(content.rightCrc32 !== undefined ? { rightCrc32: content.rightCrc32 } : {}),
    ...(content.leftVersion !== undefined ? { leftVersion: content.leftVersion } : {}),
    ...(content.rightVersion !== undefined ? { rightVersion: content.rightVersion } : {}),
    ...(content.conversionFallback ? { conversionFallback: content.conversionFallback } : {}),
  };
}

/** Synchronous quick/buffer pair helper preserved for direct callers. */
export function compareFilePairPure(
  _relPath: string,
  l: FolderFileInput | undefined,
  r: FolderFileInput | undefined,
  opts: FolderCompareOptions
): EntryStatus {
  if (l?.error || r?.error) return "error";
  if (l && !r) return "left_only";
  if (!l && r) return "right_only";
  if (!l || !r) throw new Error("unreachable");

  const criteria = resolveFolderCriteria(opts);
  const leftInfo = fileInputToSideInfo(l);
  const rightInfo = fileInputToSideInfo(r);
  const quick = evaluateQuickTest(leftInfo, rightInfo, criteria);

  if (!shouldRunContentTest(quick, criteria)) {
    return combineVerdict(quick, undefined, criteria).status;
  }

  if (criteria.content === "binary" || criteria.content === "auto") {
    if (l.size !== r.size) return "different";
    if (l.buffer && r.buffer) {
      const eq = buffersEqual(new Uint8Array(l.buffer), new Uint8Array(r.buffer));
      return combineVerdict(
        quick,
        { result: eq ? "equal" : "different", method: "binary" },
        criteria
      ).status;
    }
    if (l.size === 0) {
      return combineVerdict(quick, { result: "equal", method: "binary" }, criteria).status;
    }
  }

  return combineVerdict(quick, undefined, criteria).status;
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
  const criteria = resolveFolderCriteria(options);
  hooks?.checkCancelled?.();
  hooks?.onProgress?.(0, 1, "indexing");

  const caseSensitive = criteria.quick.caseSensitiveNames;
  const norm = (p: string) => (caseSensitive ? p : p.toLowerCase());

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
  const precomputedDetails = payload.precomputedDetails;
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
    const preDetail = precomputedDetails?.[key] ?? precomputedDetails?.[displayPath];
    const preStatus = preDetail?.status ?? precomputed?.[key] ?? precomputed?.[displayPath];

    let status: EntryStatus;
    let detail: ComparisonDetail | undefined;
    let leftCrc32: number | undefined;
    let rightCrc32: number | undefined;
    let leftVersion = l?.version;
    let rightVersion = r?.version;
    let conversionFallback: string | undefined;

    if (preDetail) {
      status = preDetail.status;
      detail = preDetail.detail;
      leftCrc32 = preDetail.leftCrc32;
      rightCrc32 = preDetail.rightCrc32;
      if (preDetail.leftVersion !== undefined) leftVersion = preDetail.leftVersion;
      if (preDetail.rightVersion !== undefined) rightVersion = preDetail.rightVersion;
      conversionFallback = preDetail.conversionFallback;
    } else if (preStatus !== undefined) {
      status = preStatus;
    } else {
      const cmp = await compareFilePairAsync(displayPath, l, r, options);
      status = cmp.status;
      detail = cmp.detail;
      leftCrc32 = cmp.leftCrc32;
      rightCrc32 = cmp.rightCrc32;
      if (cmp.leftVersion !== undefined) leftVersion = cmp.leftVersion;
      if (cmp.rightVersion !== undefined) rightVersion = cmp.rightVersion;
      conversionFallback = cmp.conversionFallback;
    }

    recordLeafStat(stats, status);

    const parts = displayPath.split("/");
    for (let p = 1; p < parts.length; p++) {
      const anc = ensureNode(parts.slice(0, p).join("/"));
      if (l) anc.onLeft = true;
      if (r) anc.onRight = true;
    }
    const node = ensureNode(displayPath);
    const leftSide = l
      ? buildEntrySideInfo({
          size: l.size,
          mtimeMs: l.lastModified ?? 0,
          kind: l.kind ?? "file",
          mode: l.mode,
          uid: l.uid,
          gid: l.gid,
          attrs: l.attrs,
          linkTarget: l.linkTarget,
          crc32: leftCrc32 ?? l.crc32,
          version: leftVersion,
        })
      : undefined;
    const rightSide = r
      ? buildEntrySideInfo({
          size: r.size,
          mtimeMs: r.lastModified ?? 0,
          kind: r.kind ?? "file",
          mode: r.mode,
          uid: r.uid,
          gid: r.gid,
          attrs: r.attrs,
          linkTarget: r.linkTarget,
          crc32: rightCrc32 ?? r.crc32,
          version: rightVersion,
        })
      : undefined;

    node.entry = {
      name: parts[parts.length - 1],
      relative_path: displayPath,
      is_directory: false,
      status,
      left_size: l ? l.size : null,
      right_size: r ? r.size : null,
      left_modified: l ? (l.lastModified ?? null) : null,
      right_modified: r ? (r.lastModified ?? null) : null,
      ...(leftSide ? { left: leftSide } : {}),
      ...(rightSide ? { right: rightSide } : {}),
      ...(detail ? { detail } : {}),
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
        const agg = aggregateFolderChildren(children);
        entries.push({
          name: child.name,
          relative_path: fullPath,
          is_directory: true,
          status: folderStatusFrom(
            agg,
            Boolean(child.onLeft),
            Boolean(child.onRight),
            children.length > 0
          ),
          left_size: null,
          right_size: null,
          left_modified: null,
          right_modified: null,
          rollup: agg.rollup,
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
