/**
 * Pure, worker-safe alignment overrides engine for folder comparisons (issue #21).
 *
 * Allows manual pairing of differently named entries (e.g. `*.js` <-> `*.ts`, or
 * explicit path pairs `src/old.txt` <-> `src/new.txt`) before standard path matching,
 * without changing default comparison results when no overrides are configured.
 *
 * Precedence:
 * 1. Explicit path pairs (`leftPath` & `rightPath`) take precedence over mask rules.
 * 2. Among enabled valid mask rules, the first matching rule wins.
 * 3. Remaining unmatched entries pair normally by normalized relative path.
 */

export const MAX_ALIGNMENT_OVERRIDES = 200;
export const MAX_ALIGNMENT_MASK_LENGTH = 256;

export interface AlignmentOverride {
  id: string;
  leftMask: string; // e.g. "*.js"
  rightMask: string; // e.g. "*.ts"
  /** Optional explicit paths for a one-off pair. */
  leftPath?: string;
  rightPath?: string;
  enabled: boolean;
}

export interface AlignmentDiagnostic {
  overrideId: string;
  severity: "error" | "warning";
  message: string;
}

export interface AlignmentValidationResult {
  valid: boolean;
  validOverrides: AlignmentOverride[];
  diagnostics: AlignmentDiagnostic[];
}

export interface AlignmentMatchMeta {
  overrideId: string;
  ruleLabel: string;
  explicit: boolean;
}

export interface AlignedPair<T> {
  /** Synthetic or canonical map key used for precomputed status lookup. */
  key: string;
  /** Display path shown in the tree (defaults to left relPath, or right relPath if right-only). */
  displayPath: string;
  left?: T;
  right?: T;
  alignment?: AlignmentMatchMeta;
}

function normalizePath(p: string): string {
  return p.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
}

function formatRuleLabel(rule: AlignmentOverride): string {
  if (rule.leftPath && rule.rightPath) {
    return `${rule.leftPath} ↔ ${rule.rightPath}`;
  }
  return `${rule.leftMask} ↔ ${rule.rightMask}`;
}

interface ParsedMaskRule {
  override: AlignmentOverride;
  label: string;
  /** Prefix before `*`, suffix after `*`. If `hasWildcard` is false, exact match on path or basename. */
  leftPrefix: string;
  leftSuffix: string;
  leftHasWildcard: boolean;
  leftHasSlash: boolean;
  rightPrefix: string;
  rightSuffix: string;
  rightHasWildcard: boolean;
  rightHasSlash: boolean;
}

function parseSingleMask(mask: string): {
  prefix: string;
  suffix: string;
  hasWildcard: boolean;
  hasSlash: boolean;
  error?: string;
} {
  const trimmed = mask.trim().replace(/\\/g, "/");
  if (!trimmed) {
    return { prefix: "", suffix: "", hasWildcard: false, hasSlash: false, error: "Mask cannot be empty." };
  }
  if (trimmed.length > MAX_ALIGNMENT_MASK_LENGTH) {
    return {
      prefix: "",
      suffix: "",
      hasWildcard: false,
      hasSlash: false,
      error: `Mask exceeds maximum length of ${MAX_ALIGNMENT_MASK_LENGTH} characters.`,
    };
  }
  if (trimmed.includes("\0") || trimmed.split("/").includes("..")) {
    return {
      prefix: "",
      suffix: "",
      hasWildcard: false,
      hasSlash: false,
      error: "Mask contains disallowed path characters or '..'.",
    };
  }
  const starCount = (trimmed.match(/\*/g) ?? []).length;
  if (starCount > 1) {
    return {
      prefix: "",
      suffix: "",
      hasWildcard: true,
      hasSlash: trimmed.includes("/"),
      error: "Alignment mask supports at most one '*' stem wildcard (e.g. '*.js' or 'dist/*.min.js').",
    };
  }
  if (starCount === 0) {
    return {
      prefix: trimmed,
      suffix: "",
      hasWildcard: false,
      hasSlash: trimmed.includes("/"),
    };
  }
  const idx = trimmed.indexOf("*");
  return {
    prefix: trimmed.slice(0, idx),
    suffix: trimmed.slice(idx + 1),
    hasWildcard: true,
    hasSlash: trimmed.includes("/"),
  };
}

/**
 * Validate alignment overrides and report invalid or overlapping rules.
 * Invalid overrides are excluded from `validOverrides` so they are never silently applied.
 */
export function validateAlignmentOverrides(
  overrides: readonly AlignmentOverride[]
): AlignmentValidationResult {
  const diagnostics: AlignmentDiagnostic[] = [];
  const validOverrides: AlignmentOverride[] = [];

  const seenExplicitLeft = new Map<string, string>();
  const seenExplicitRight = new Map<string, string>();
  const seenMasks = new Map<string, string>();

  const capped = overrides.slice(0, MAX_ALIGNMENT_OVERRIDES);
  if (overrides.length > MAX_ALIGNMENT_OVERRIDES) {
    diagnostics.push({
      overrideId: overrides[MAX_ALIGNMENT_OVERRIDES].id,
      severity: "error",
      message: `At most ${MAX_ALIGNMENT_OVERRIDES} alignment overrides are allowed.`,
    });
  }

  for (const rule of capped) {
    if (!rule.id || typeof rule.id !== "string") {
      diagnostics.push({
        overrideId: String(rule.id ?? ""),
        severity: "error",
        message: "Alignment override is missing an id.",
      });
      continue;
    }

    const hasLeftPath = typeof rule.leftPath === "string" && rule.leftPath.trim().length > 0;
    const hasRightPath = typeof rule.rightPath === "string" && rule.rightPath.trim().length > 0;

    if (hasLeftPath || hasRightPath) {
      if (!hasLeftPath || !hasRightPath) {
        diagnostics.push({
          overrideId: rule.id,
          severity: "error",
          message: "Explicit alignment requires both leftPath and rightPath.",
        });
        continue;
      }
      const lp = normalizePath(rule.leftPath!);
      const rp = normalizePath(rule.rightPath!);
      if (!lp || !rp || lp.split("/").includes("..") || rp.split("/").includes("..")) {
        diagnostics.push({
          overrideId: rule.id,
          severity: "error",
          message: "Explicit alignment paths must be valid relative paths without '..'.",
        });
        continue;
      }
      if (rule.enabled) {
        const keyL = lp.toLowerCase();
        const keyR = rp.toLowerCase();
        if (seenExplicitLeft.has(keyL)) {
          diagnostics.push({
            overrideId: rule.id,
            severity: "warning",
            message: `Overlaps with earlier rule for left path "${lp}"; first enabled rule wins.`,
          });
        } else {
          seenExplicitLeft.set(keyL, rule.id);
        }
        if (seenExplicitRight.has(keyR)) {
          diagnostics.push({
            overrideId: rule.id,
            severity: "warning",
            message: `Overlaps with earlier rule for right path "${rp}"; first enabled rule wins.`,
          });
        } else {
          seenExplicitRight.set(keyR, rule.id);
        }
      }
      validOverrides.push({ ...rule, leftPath: lp, rightPath: rp });
      continue;
    }

    const leftParsed = parseSingleMask(rule.leftMask);
    if (leftParsed.error) {
      diagnostics.push({
        overrideId: rule.id,
        severity: "error",
        message: `Left mask invalid: ${leftParsed.error}`,
      });
      continue;
    }
    const rightParsed = parseSingleMask(rule.rightMask);
    if (rightParsed.error) {
      diagnostics.push({
        overrideId: rule.id,
        severity: "error",
        message: `Right mask invalid: ${rightParsed.error}`,
      });
      continue;
    }
    if (leftParsed.hasWildcard !== rightParsed.hasWildcard) {
      diagnostics.push({
        overrideId: rule.id,
        severity: "error",
        message: "Both left and right masks must either include a '*' wildcard or both be literal names.",
      });
      continue;
    }

    if (rule.enabled) {
      const sig = `${rule.leftMask.trim().toLowerCase()}=>${rule.rightMask.trim().toLowerCase()}`;
      const leftSig = rule.leftMask.trim().toLowerCase();
      if (seenMasks.has(sig)) {
        diagnostics.push({
          overrideId: rule.id,
          severity: "warning",
          message: `Duplicate alignment rule "${formatRuleLabel(rule)}"; earlier rule takes precedence.`,
        });
      } else if (seenMasks.has(`left:${leftSig}`)) {
        diagnostics.push({
          overrideId: rule.id,
          severity: "warning",
          message: `Left mask "${rule.leftMask}" overlaps an earlier enabled rule; first enabled match wins.`,
        });
      }
      seenMasks.set(sig, rule.id);
      seenMasks.set(`left:${leftSig}`, rule.id);
    }

    validOverrides.push({
      ...rule,
      leftMask: rule.leftMask.trim(),
      rightMask: rule.rightMask.trim(),
    });
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  return { valid: !hasErrors, validOverrides, diagnostics };
}

function splitDirAndBase(relPath: string): { dir: string; base: string } {
  const idx = relPath.lastIndexOf("/");
  if (idx < 0) return { dir: "", base: relPath };
  return { dir: relPath.slice(0, idx), base: relPath.slice(idx + 1) };
}

/**
 * Given a left relative path and a parsed mask rule, compute the expected right relative path
 * (preserving directory prefix when the mask has no `/`, or mapping full path when mask includes `/`).
 * Returns `null` if `leftRelPath` does not match `rule.leftMask`.
 */
export function mapPathWithMaskRule(
  leftRelPath: string,
  rule: AlignmentOverride,
  caseSensitive: boolean
): string | null {
  const lp = parseSingleMask(rule.leftMask);
  const rp = parseSingleMask(rule.rightMask);
  if (lp.error || rp.error || lp.hasWildcard !== rp.hasWildcard) return null;

  const cmp = (s: string) => (caseSensitive ? s : s.toLowerCase());

  if (!lp.hasSlash && !rp.hasSlash) {
    // Basename-level rule (e.g. `*.js` <-> `*.ts`): stem includes directory prefix so `a/foo.js` -> `a/foo.ts`.
    const { dir, base } = splitDirAndBase(leftRelPath);
    const cBase = cmp(base);
    const cPref = cmp(lp.prefix);
    const cSuff = cmp(lp.suffix);

    if (!lp.hasWildcard) {
      if (cBase !== cPref) return null;
      return dir ? `${dir}/${rp.prefix}` : rp.prefix;
    }

    if (base.length < lp.prefix.length + lp.suffix.length) return null;
    if (!cBase.startsWith(cPref) || !cBase.endsWith(cSuff)) return null;
    const stem = base.slice(lp.prefix.length, base.length - lp.suffix.length);
    const nextBase = `${rp.prefix}${stem}${rp.suffix}`;
    return dir ? `${dir}/${nextBase}` : nextBase;
  }

  // Full relative-path rule (e.g. `dist/*.min.js` <-> `src/*.js`)
  const cPath = cmp(leftRelPath);
  const cPref = cmp(lp.prefix);
  const cSuff = cmp(lp.suffix);

  if (!lp.hasWildcard) {
    if (cPath !== cPref) return null;
    return rp.prefix;
  }

  if (leftRelPath.length < lp.prefix.length + lp.suffix.length) return null;
  if (!cPath.startsWith(cPref) || !cPath.endsWith(cSuff)) return null;
  const stem = leftRelPath.slice(lp.prefix.length, leftRelPath.length - lp.suffix.length);
  return `${rp.prefix}${stem}${rp.suffix}`;
}

/**
 * Resolve paired left/right file items honoring alignment overrides before default path matching.
 *
 * When `overrides` is empty or has no enabled valid entries, produces the exact same
 * pairing and keys as default path-equality matching.
 */
export function resolveAlignedPairs<T extends { relPath: string }>(
  leftItems: readonly T[],
  rightItems: readonly T[],
  overrides: readonly AlignmentOverride[] | undefined,
  caseSensitive: boolean
): AlignedPair<T>[] {
  const norm = (p: string) => (caseSensitive ? p : p.toLowerCase());

  const leftByNorm = new Map<string, T>();
  const rightByNorm = new Map<string, T>();
  for (const item of leftItems) leftByNorm.set(norm(item.relPath), item);
  for (const item of rightItems) rightByNorm.set(norm(item.relPath), item);

  const enabled = overrides?.filter((o) => o.enabled) ?? [];
  if (enabled.length === 0) {
    const out: AlignedPair<T>[] = [];
    for (const [k, l] of leftByNorm) {
      out.push({ key: k, displayPath: l.relPath, left: l, right: rightByNorm.get(k) });
    }
    for (const [k, r] of rightByNorm) {
      if (!leftByNorm.has(k)) {
        out.push({ key: k, displayPath: r.relPath, right: r });
      }
    }
    return out;
  }

  const { validOverrides } = validateAlignmentOverrides(enabled);
  const explicitRules = validOverrides.filter((o) => o.leftPath && o.rightPath);
  const maskRules: ParsedMaskRule[] = [];
  for (const o of validOverrides) {
    if (o.leftPath && o.rightPath) continue;
    const lp = parseSingleMask(o.leftMask);
    const rp = parseSingleMask(o.rightMask);
    if (!lp.error && !rp.error) {
      maskRules.push({
        override: o,
        label: formatRuleLabel(o),
        leftPrefix: lp.prefix,
        leftSuffix: lp.suffix,
        leftHasWildcard: lp.hasWildcard,
        leftHasSlash: lp.hasSlash,
        rightPrefix: rp.prefix,
        rightSuffix: rp.suffix,
        rightHasWildcard: rp.hasWildcard,
        rightHasSlash: rp.hasSlash,
      });
    }
  }

  const matchedLeft = new Set<string>();
  const matchedRight = new Set<string>();
  const out: AlignedPair<T>[] = [];

  // 1. Explicit path pairs take precedence over mask rules.
  for (const rule of explicitRules) {
    const lk = norm(rule.leftPath!);
    const rk = norm(rule.rightPath!);
    if (matchedLeft.has(lk) || matchedRight.has(rk)) continue;
    const lItem = leftByNorm.get(lk);
    const rItem = rightByNorm.get(rk);
    if (lItem && rItem) {
      matchedLeft.add(lk);
      matchedRight.add(rk);
      out.push({
        key: lk === rk ? lk : `${lk}\u0000${rk}`,
        displayPath: lItem.relPath,
        left: lItem,
        right: rItem,
        alignment: {
          overrideId: rule.id,
          ruleLabel: formatRuleLabel(rule),
          explicit: true,
        },
      });
    }
  }

  // 2. Mask rules: first enabled matching rule wins.
  if (maskRules.length > 0) {
    for (const [lk, lItem] of leftByNorm) {
      if (matchedLeft.has(lk)) continue;
      for (const parsed of maskRules) {
        const expectedRight = mapPathWithMaskRule(lItem.relPath, parsed.override, caseSensitive);
        if (!expectedRight) continue;
        const rk = norm(expectedRight);
        if (matchedRight.has(rk)) continue;
        const rItem = rightByNorm.get(rk);
        if (rItem) {
          matchedLeft.add(lk);
          matchedRight.add(rk);
          out.push({
            key: lk === rk ? lk : `${lk}\u0000${rk}`,
            displayPath: lItem.relPath,
            left: lItem,
            right: rItem,
            alignment: {
              overrideId: parsed.override.id,
              ruleLabel: parsed.label,
              explicit: false,
            },
          });
          break;
        }
      }
    }
  }

  // 3. Standard normalized path matching for all remaining entries.
  for (const [lk, lItem] of leftByNorm) {
    if (matchedLeft.has(lk)) continue;
    const rItem = !matchedRight.has(lk) ? rightByNorm.get(lk) : undefined;
    if (rItem) {
      matchedRight.add(lk);
    }
    matchedLeft.add(lk);
    out.push({
      key: lk,
      displayPath: lItem.relPath,
      left: lItem,
      right: rItem,
    });
  }

  for (const [rk, rItem] of rightByNorm) {
    if (matchedRight.has(rk)) continue;
    matchedRight.add(rk);
    out.push({
      key: rk,
      displayPath: rItem.relPath,
      right: rItem,
    });
  }

  return out;
}

export function sanitizeAlignmentOverrides(raw: unknown): AlignmentOverride[] {
  if (!Array.isArray(raw)) return [];
  const out: AlignmentOverride[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim()) continue;
    const leftMask = typeof rec.leftMask === "string" ? rec.leftMask.slice(0, MAX_ALIGNMENT_MASK_LENGTH) : "";
    const rightMask = typeof rec.rightMask === "string" ? rec.rightMask.slice(0, MAX_ALIGNMENT_MASK_LENGTH) : "";
    const leftPath = typeof rec.leftPath === "string" && rec.leftPath.trim() ? normalizePath(rec.leftPath) : undefined;
    const rightPath = typeof rec.rightPath === "string" && rec.rightPath.trim() ? normalizePath(rec.rightPath) : undefined;
    const enabled = typeof rec.enabled === "boolean" ? rec.enabled : true;
    out.push({
      id: rec.id.trim(),
      leftMask,
      rightMask,
      ...(leftPath ? { leftPath } : {}),
      ...(rightPath ? { rightPath } : {}),
      enabled,
    });
    if (out.length >= MAX_ALIGNMENT_OVERRIDES) break;
  }
  return out;
}

export function createAlignmentOverrideId(): string {
  return `align_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}
