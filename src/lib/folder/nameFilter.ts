/**
 * Pure, worker-safe, ReDoS-safe structured name filter engine (issue #21).
 *
 * Mask syntax:
 * - `*` matches within a path segment (any chars except `/`).
 * - `**` spans path segments (zero or more segments).
 * - `?` matches a single non-`/` character.
 * - Trailing `/` matches folders only.
 * - Leading `!` negates within a list: rules in a list are evaluated in order and
 *   the last matching rule determines the list outcome. If a list contains only
 *   negated patterns (e.g. `["!*.tmp"]`), any item NOT matching those patterns is
 *   considered matched by the list.
 * - `p/f` matches relative paths (anchored to compared root when `relative: true`).
 * - `./f` matches strictly at the compared root regardless of `relative`.
 * - `.../f` matches at any depth (equivalent to `**\/f`).
 * - Bare `name` (no `/`) matches the basename at any depth.
 * - Escapes: `\*`, `\?`, `\\` match literal `*`, `?`, `\`.
 *
 * All matching uses deterministic linear-time dynamic programming / two-pointer
 * algorithms — zero backtracking regexes, immune to ReDoS.
 */

export const MAX_MASK_LENGTH = 500;
export const MAX_MASKS_PER_LIST = 200;

export interface NameFilter {
  includeFiles: string[];
  excludeFiles: string[];
  includeFolders: string[];
  excludeFolders: string[];
  /** Relative masks (`p/f`) are anchored to the compared root. */
  relative: boolean;
  caseSensitive: boolean;
  /** Exclude a match even if included. */
  excludeWins: boolean;
}

export const DEFAULT_NAME_FILTER: NameFilter = Object.freeze({
  includeFiles: [],
  excludeFiles: [],
  includeFolders: [],
  excludeFolders: [],
  relative: true,
  caseSensitive: false,
  excludeWins: true,
}) as NameFilter;

export function createDefaultNameFilter(): NameFilter {
  return {
    includeFiles: [],
    excludeFiles: [],
    includeFolders: [],
    excludeFolders: [],
    relative: true,
    caseSensitive: false,
    excludeWins: true,
  };
}

export function isNameFilterActive(filter?: NameFilter | null): boolean {
  if (!filter) return false;
  return (
    filter.includeFiles.length > 0 ||
    filter.excludeFiles.length > 0 ||
    filter.includeFolders.length > 0 ||
    filter.excludeFolders.length > 0
  );
}

/** Token in a single path segment pattern (linear-time matcher, no regex). */
type SegToken =
  | { kind: "lit"; ch: string }
  | { kind: "any1" } // ?
  | { kind: "star" }; // *

export interface CompiledMask {
  raw: string;
  negated: boolean;
  folderOnly: boolean;
  /** `basename`: match basename at any depth; `root`: anchored at root; `any-depth`: match suffix segments; `subpath`: match contiguous segment slice. */
  anchor: "basename" | "root" | "any-depth" | "subpath";
  /** Segment patterns: either `"**"` globstar or a parsed token array. */
  segments: Array<"**" | SegToken[]>;
  caseSensitive: boolean;
  /** Fast-path matcher for common basename masks (`*.ext`, `prefix*`, `prefix*suffix`, literal). */
  fastBasename?: {
    kind: "literal" | "prefix-suffix";
    prefix: string;
    suffix: string;
    minLen: number;
  };
}

export interface NameMaskValidation {
  valid: boolean;
  errors: string[];
}

function normalizePathSlashes(path: string): string {
  if (
    path.indexOf("\\") === -1 &&
    path.charCodeAt(0) !== 47 &&
    path.charCodeAt(path.length - 1) !== 47
  ) {
    return path;
  }
  let s = path.replace(/\\/g, "/");
  while (s.startsWith("/")) s = s.slice(1);
  while (s.endsWith("/")) s = s.slice(0, -1);
  return s;
}

/** Parse a single path segment into linear-time wildcard tokens (`*`, `?`, escapes `\*`, `\?`, `\\`). */
function tokenizeSegment(seg: string, caseSensitive: boolean): SegToken[] {
  const tokens: SegToken[] = [];
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (ch === "\\" && i + 1 < seg.length) {
      const next = seg[i + 1];
      if (next === "*" || next === "?" || next === "\\" || next === "!") {
        tokens.push({ kind: "lit", ch: caseSensitive ? next : next.toLowerCase() });
        i++;
        continue;
      }
    }
    if (ch === "*") {
      // Collapse consecutive `*` within a segment to prevent redundant work.
      if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "star") {
        tokens.push({ kind: "star" });
      }
    } else if (ch === "?") {
      tokens.push({ kind: "any1" });
    } else {
      tokens.push({ kind: "lit", ch: caseSensitive ? ch : ch.toLowerCase() });
    }
  }
  return tokens;
}

/**
 * Deterministic O(N*M) worst-case (O(N+M) typical) wildcard matcher for a single segment.
 * Immune to catastrophic backtracking.
 */
export function matchSegmentTokens(tokens: readonly SegToken[], text: string): boolean {
  let ti = 0;
  let si = 0;
  let starTi = -1;
  let starSi = -1;

  while (si < text.length) {
    if (ti < tokens.length) {
      const tok = tokens[ti];
      if (tok.kind === "lit" && tok.ch === text[si]) {
        ti++;
        si++;
        continue;
      }
      if (tok.kind === "any1") {
        ti++;
        si++;
        continue;
      }
      if (tok.kind === "star") {
        starTi = ti;
        starSi = si;
        ti++;
        continue;
      }
    }
    if (starTi !== -1) {
      ti = starTi + 1;
      starSi++;
      si = starSi;
      continue;
    }
    return false;
  }

  while (ti < tokens.length && tokens[ti].kind === "star") {
    ti++;
  }
  return ti === tokens.length;
}

/**
 * Split a glob pattern into segments while preserving escaped backslashes (`\\`, `\*`, `\?`).
 */
function splitMaskSegments(pattern: string): string[] {
  const parts: string[] = [];
  let cur = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      const next = pattern[i + 1];
      if (next === "*" || next === "?" || next === "\\" || next === "!") {
        cur += ch + next;
        i++;
        continue;
      }
    }
    if (ch === "/") {
      parts.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

/**
 * Compile a single mask string into a linear-time `CompiledMask`.
 * Returns `null` for empty/whitespace-only patterns.
 */
export function compileNameMask(
  raw: string,
  opts: { relative?: boolean; caseSensitive?: boolean } = {}
): CompiledMask | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_MASK_LENGTH) {
    throw new Error(`Filter mask exceeds maximum length of ${MAX_MASK_LENGTH} characters.`);
  }

  const relative = opts.relative ?? true;
  const caseSensitive = opts.caseSensitive ?? false;

  let body = trimmed;
  let negated = false;
  if (body.startsWith("!")) {
    negated = true;
    body = body.slice(1).trim();
  } else if (body.startsWith("\\!")) {
    body = body.slice(1);
  }
  if (!body) return null;

  let folderOnly = false;
  if (body.endsWith("/")) {
    folderOnly = true;
    while (body.endsWith("/")) body = body.slice(0, -1);
  }
  if (!body) return null;

  let anchor: CompiledMask["anchor"];
  if (body.startsWith("./")) {
    anchor = "root";
    body = body.slice(2);
  } else if (body.startsWith(".../")) {
    anchor = "any-depth";
    body = body.slice(4);
  } else if (body.startsWith("/")) {
    anchor = "root";
    while (body.startsWith("/")) body = body.slice(1);
  } else if (!body.includes("/")) {
    anchor = "basename";
  } else {
    anchor = relative ? "root" : "subpath";
  }

  if (!body) return null;

  const rawSegs = splitMaskSegments(body).filter((s) => s.length > 0);
  if (rawSegs.length === 0) return null;

  const segments: Array<"**" | SegToken[]> = [];
  for (const seg of rawSegs) {
    if (seg === "**" || seg === "...") {
      // Collapse consecutive globstars.
      if (segments.length === 0 || segments[segments.length - 1] !== "**") {
        segments.push("**");
      }
    } else {
      segments.push(tokenizeSegment(seg, caseSensitive));
    }
  }

  // If anchor is "any-depth", prepend a leading "**" so it matches at root or any subdirectory.
  if (anchor === "any-depth" && segments[0] !== "**") {
    segments.unshift("**");
  }

  // Detect fast-path basename masks (literal or single-`*` without `?`) for O(1) prefix/suffix checks.
  let fastBasename: CompiledMask["fastBasename"];
  if (anchor === "basename" && segments.length === 1 && segments[0] !== "**") {
    const toks = segments[0];
    let stars = 0;
    let starIdx = -1;
    let hasAny1 = false;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i].kind === "any1") {
        hasAny1 = true;
        break;
      }
      if (toks[i].kind === "star") {
        stars++;
        starIdx = i;
      }
    }
    if (!hasAny1 && stars === 0) {
      let lit = "";
      for (let i = 0; i < toks.length; i++) lit += (toks[i] as { kind: "lit"; ch: string }).ch;
      fastBasename = { kind: "literal", prefix: lit, suffix: "", minLen: lit.length };
    } else if (!hasAny1 && stars === 1) {
      let prefix = "";
      let suffix = "";
      for (let i = 0; i < starIdx; i++) prefix += (toks[i] as { kind: "lit"; ch: string }).ch;
      for (let i = starIdx + 1; i < toks.length; i++) suffix += (toks[i] as { kind: "lit"; ch: string }).ch;
      fastBasename = { kind: "prefix-suffix", prefix, suffix, minLen: prefix.length + suffix.length };
    }
  }

  return {
    raw: trimmed,
    negated,
    folderOnly,
    anchor,
    segments,
    caseSensitive,
    ...(fastBasename ? { fastBasename } : {}),
  };
}

/**
 * Linear-time segment-list glob matcher (handles `**` spanning 0..N segments).
 */
function matchSegments(
  patSegs: ReadonlyArray<"**" | SegToken[]>,
  pathSegs: readonly string[]
): boolean {
  let pi = 0;
  let si = 0;
  let starPi = -1;
  let starSi = -1;

  while (si < pathSegs.length) {
    if (pi < patSegs.length) {
      const p = patSegs[pi];
      if (p === "**") {
        starPi = pi;
        starSi = si;
        pi++;
        continue;
      }
      if (matchSegmentTokens(p, pathSegs[si])) {
        pi++;
        si++;
        continue;
      }
    }
    if (starPi !== -1) {
      pi = starPi + 1;
      starSi++;
      si = starSi;
      continue;
    }
    return false;
  }

  while (pi < patSegs.length && patSegs[pi] === "**") {
    pi++;
  }
  return pi === patSegs.length;
}

/** Test a compiled mask against a relative path (ignoring `mask.negated`). */
export function testCompiledMask(
  mask: CompiledMask,
  relativePath: string,
  isDirectory: boolean
): boolean {
  if (mask.folderOnly && !isDirectory) return false;
  const clean = normalizePathSlashes(relativePath);
  if (!clean) return false;

  if (mask.anchor === "basename") {
    const slash = clean.lastIndexOf("/");
    const rawBase = slash >= 0 ? clean.slice(slash + 1) : clean;
    const basename = mask.caseSensitive ? rawBase : rawBase.toLowerCase();
    if (mask.fastBasename) {
      const fb = mask.fastBasename;
      if (fb.kind === "literal") return basename === fb.prefix;
      if (basename.length < fb.minLen) return false;
      if (fb.prefix.length > 0 && !basename.startsWith(fb.prefix)) return false;
      if (fb.suffix.length > 0 && !basename.endsWith(fb.suffix)) return false;
      return true;
    }
    const seg = mask.segments[0];
    if (seg === "**") return true;
    return matchSegmentTokens(seg, basename);
  }

  const cased = mask.caseSensitive ? clean : clean.toLowerCase();
  const pathSegs = cased.split("/");

  if (mask.anchor === "root" || mask.anchor === "any-depth") {
    return matchSegments(mask.segments, pathSegs);
  }

  // `subpath`: match anchored at any starting segment offset
  for (let offset = 0; offset < pathSegs.length; offset++) {
    if (matchSegments(mask.segments, pathSegs.slice(offset))) return true;
  }
  return false;
}

/**
 * Evaluate a compiled mask list with ordered `!` negation precedence:
 * - If the list has no masks, returns `false`.
 * - If the list has ONLY negated masks (e.g. `["!*.min.js"]`), starts matched=true
 *   and any matching `!pattern` flips matched to false.
 * - Otherwise starts matched=false; positive masks set matched=true, negated masks set matched=false.
 */
function evaluateMaskList(
  masks: readonly CompiledMask[],
  allNegated: boolean,
  relativePath: string,
  isDirectory: boolean,
  precomputedBasename?: string
): boolean {
  const len = masks.length;
  if (len === 0) return false;
  let matched = allNegated;
  for (let i = 0; i < len; i++) {
    const m = masks[i];
    if (testCompiledMaskFast(m, relativePath, isDirectory, precomputedBasename)) {
      matched = !m.negated;
    }
  }
  return matched;
}

function testCompiledMaskFast(
  mask: CompiledMask,
  clean: string,
  isDirectory: boolean,
  precomputedBasename?: string
): boolean {
  if (mask.folderOnly && !isDirectory) return false;
  if (!clean) return false;

  if (mask.anchor === "basename") {
    let rawBase = precomputedBasename;
    if (rawBase === undefined) {
      const slash = clean.lastIndexOf("/");
      rawBase = slash >= 0 ? clean.slice(slash + 1) : clean;
    }
    const basename = mask.caseSensitive ? rawBase : rawBase.toLowerCase();
    if (mask.fastBasename) {
      const fb = mask.fastBasename;
      if (fb.kind === "literal") return basename === fb.prefix;
      if (basename.length < fb.minLen) return false;
      if (fb.prefix.length > 0 && !basename.startsWith(fb.prefix)) return false;
      if (fb.suffix.length > 0 && !basename.endsWith(fb.suffix)) return false;
      return true;
    }
    const seg = mask.segments[0];
    if (seg === "**") return true;
    return matchSegmentTokens(seg, basename);
  }

  return testCompiledMask(mask, clean, isDirectory);
}

export interface CompiledNameFilter {
  readonly source: NameFilter;
  readonly includeFiles: readonly CompiledMask[];
  readonly excludeFiles: readonly CompiledMask[];
  readonly includeFolders: readonly CompiledMask[];
  readonly excludeFolders: readonly CompiledMask[];
  readonly includeFilesAllNegated: boolean;
  readonly excludeFilesAllNegated: boolean;
  readonly includeFoldersAllNegated: boolean;
  readonly excludeFoldersAllNegated: boolean;
  readonly active: boolean;
}

export function validateNameFilter(filter: NameFilter): NameMaskValidation {
  const errors: string[] = [];
  const lists: Array<[string, string[]]> = [
    ["Include files", filter.includeFiles],
    ["Exclude files", filter.excludeFiles],
    ["Include folders", filter.includeFolders],
    ["Exclude folders", filter.excludeFolders],
  ];
  for (const [label, list] of lists) {
    if (list.length > MAX_MASKS_PER_LIST) {
      errors.push(`${label} exceeds limit of ${MAX_MASKS_PER_LIST} masks.`);
    }
    for (const raw of list) {
      if (raw.trim().length > MAX_MASK_LENGTH) {
        errors.push(`${label} mask "${raw.slice(0, 32)}…" exceeds ${MAX_MASK_LENGTH} characters.`);
      }
    }
  }
  return { valid: errors.length === 0, errors };
}

export function compileNameFilter(filter: NameFilter): CompiledNameFilter {
  const opts = { relative: filter.relative, caseSensitive: filter.caseSensitive };
  const compileList = (list: readonly string[]): CompiledMask[] => {
    const out: CompiledMask[] = [];
    const limit = Math.min(list.length, MAX_MASKS_PER_LIST);
    for (let i = 0; i < limit; i++) {
      const trimmed = list[i].trim();
      if (!trimmed || trimmed.length > MAX_MASK_LENGTH) continue;
      const m = compileNameMask(trimmed, opts);
      if (m) out.push(m);
    }
    return out;
  };

  const includeFiles = compileList(filter.includeFiles);
  const excludeFiles = compileList(filter.excludeFiles);
  const includeFolders = compileList(filter.includeFolders);
  const excludeFolders = compileList(filter.excludeFolders);

  return {
    source: filter,
    includeFiles,
    excludeFiles,
    includeFolders,
    excludeFolders,
    includeFilesAllNegated: includeFiles.length > 0 && includeFiles.every((m) => m.negated),
    excludeFilesAllNegated: excludeFiles.length > 0 && excludeFiles.every((m) => m.negated),
    includeFoldersAllNegated: includeFolders.length > 0 && includeFolders.every((m) => m.negated),
    excludeFoldersAllNegated: excludeFolders.length > 0 && excludeFolders.every((m) => m.negated),
    active:
      includeFiles.length > 0 ||
      excludeFiles.length > 0 ||
      includeFolders.length > 0 ||
      excludeFolders.length > 0,
  };
}

export interface NameFilterMatchResult {
  passed: boolean;
  reason?: string;
}

const PASS_NAME_FILTER: NameFilterMatchResult = Object.freeze({ passed: true });
const FAIL_FILE_EXC: NameFilterMatchResult = Object.freeze({ passed: false, reason: "excluded by file mask" });
const FAIL_FILE_INC: NameFilterMatchResult = Object.freeze({ passed: false, reason: "not matched by file include mask" });
const FAIL_DIR_EXC: NameFilterMatchResult = Object.freeze({ passed: false, reason: "excluded by folder mask" });
const FAIL_DIR_INC: NameFilterMatchResult = Object.freeze({ passed: false, reason: "not matched by folder include mask" });

/**
 * Evaluate a compiled `NameFilter` against an entry path (file or directory).
 * Also checks ancestor folder exclusions for files inside excluded folders.
 */
export function evaluateCompiledNameFilter(
  compiled: CompiledNameFilter,
  relativePath: string,
  isDirectory: boolean,
  basenameHint?: string
): NameFilterMatchResult {
  if (!compiled.active) return PASS_NAME_FILTER;

  const clean = normalizePathSlashes(relativePath);

  // Check if any ancestor folder is explicitly excluded by `excludeFolders`.
  if (compiled.excludeFolders.length > 0 && clean.indexOf("/") !== -1) {
    const segs = clean.split("/");
    for (let i = 1; i < segs.length; i++) {
      const ancPath = segs.slice(0, i).join("/");
      if (evaluateMaskList(compiled.excludeFolders, compiled.excludeFoldersAllNegated, ancPath, true, segs[i - 1])) {
        const incAnc =
          compiled.includeFolders.length > 0 &&
          evaluateMaskList(compiled.includeFolders, compiled.includeFoldersAllNegated, ancPath, true, segs[i - 1]);
        if (compiled.source.excludeWins || !incAnc) {
          return { passed: false, reason: `excluded folder: ${ancPath}` };
        }
      }
    }
  }

  if (isDirectory) {
    const hasInc = compiled.includeFolders.length > 0;
    const hasExc = compiled.excludeFolders.length > 0;
    const included = hasInc
      ? evaluateMaskList(compiled.includeFolders, compiled.includeFoldersAllNegated, clean, true, basenameHint)
      : true;
    const excluded = hasExc
      ? evaluateMaskList(compiled.excludeFolders, compiled.excludeFoldersAllNegated, clean, true, basenameHint)
      : false;

    if (compiled.source.excludeWins) {
      if (excluded) return FAIL_DIR_EXC;
      if (hasInc && !included) return FAIL_DIR_INC;
      return PASS_NAME_FILTER;
    }
    if (hasInc && included) return PASS_NAME_FILTER;
    if (excluded) return FAIL_DIR_EXC;
    if (hasInc && !included) return FAIL_DIR_INC;
    return PASS_NAME_FILTER;
  }

  // File evaluation: check file masks (short-circuit when excludeWins and excluded/not-included)
  const hasInc = compiled.includeFiles.length > 0;
  const hasExc = compiled.excludeFiles.length > 0;

  if (compiled.source.excludeWins) {
    if (
      hasExc &&
      evaluateMaskList(compiled.excludeFiles, compiled.excludeFilesAllNegated, clean, false, basenameHint)
    ) {
      return FAIL_FILE_EXC;
    }
    if (
      hasInc &&
      !evaluateMaskList(compiled.includeFiles, compiled.includeFilesAllNegated, clean, false, basenameHint)
    ) {
      return FAIL_FILE_INC;
    }
    return PASS_NAME_FILTER;
  }

  const included = hasInc
    ? evaluateMaskList(compiled.includeFiles, compiled.includeFilesAllNegated, clean, false, basenameHint)
    : true;
  if (hasInc && included) return PASS_NAME_FILTER;
  if (
    hasExc &&
    evaluateMaskList(compiled.excludeFiles, compiled.excludeFilesAllNegated, clean, false, basenameHint)
  ) {
    return FAIL_FILE_EXC;
  }
  if (hasInc && !included) return FAIL_FILE_INC;
  return PASS_NAME_FILTER;
}

/** Parse semicolon/pipe/newline-separated mask text into clean string array. */
export function parseMaskInputList(input: string): string[] {
  return input
    .split(/[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, MAX_MASKS_PER_LIST);
}

/** Convert legacy `file_filter` / `exclude_filter` strings to a structured `NameFilter`. */
export function nameFilterFromLegacy(
  fileFilter: string,
  excludeFilter: string,
  caseSensitive = false
): NameFilter {
  const incRaw = parseMaskInputList(fileFilter);
  const excRaw = parseMaskInputList(excludeFilter);

  const includeFiles: string[] = [];
  const includeFolders: string[] = [];
  for (const p of incRaw) {
    if (p.endsWith("/")) includeFolders.push(p);
    else includeFiles.push(p);
  }

  const excludeFiles: string[] = [];
  const excludeFolders: string[] = [];
  for (const p of excRaw) {
    if (p.endsWith("/")) excludeFolders.push(p);
    else {
      excludeFiles.push(p);
      excludeFolders.push(p);
    }
  }

  return {
    includeFiles,
    excludeFiles,
    includeFolders,
    excludeFolders,
    relative: true,
    caseSensitive,
    excludeWins: true,
  };
}

export function sanitizeNameFilter(raw: unknown): NameFilter {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return createDefaultNameFilter();
  }
  const r = raw as Record<string, unknown>;
  const cleanList = (v: unknown): string[] =>
    Array.isArray(v)
      ? v
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.trim().length <= MAX_MASK_LENGTH)
          .map((x) => x.trim())
          .slice(0, MAX_MASKS_PER_LIST)
      : [];

  return {
    includeFiles: cleanList(r.includeFiles),
    excludeFiles: cleanList(r.excludeFiles),
    includeFolders: cleanList(r.includeFolders),
    excludeFolders: cleanList(r.excludeFolders),
    relative: typeof r.relative === "boolean" ? r.relative : true,
    caseSensitive: typeof r.caseSensitive === "boolean" ? r.caseSensitive : false,
    excludeWins: typeof r.excludeWins === "boolean" ? r.excludeWins : true,
  };
}
