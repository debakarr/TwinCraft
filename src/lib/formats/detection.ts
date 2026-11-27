import { DEFAULT_RULES, mergeRules, type ComparisonRules } from "@/lib/compare/rules";
import type {
  DetectionCandidateResult,
  DetectionExplanation,
  DetectionRule,
  FileFormat,
  MatchedRuleTrace,
  ResolveContext,
} from "./types";
import { parseHexBytes, validateFormatRegex } from "./validation";

export const DEFAULT_SNIFF_LIMIT_BYTES = 8192;
const MAX_RULE_SCAN_BYTES = 65_536;

function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
}

function maskToRegExp(mask: string, caseSensitive = false): RegExp {
  let pattern = "";
  let i = 0;
  while (i < mask.length) {
    const ch = mask[i];
    if (ch === "*") {
      if (mask[i + 1] === "*") {
        if (mask[i + 2] === "/") {
          pattern += "(?:.*/)?";
          i += 3;
        } else {
          pattern += ".*";
          i += 2;
        }
      } else {
        pattern += "[^/]*";
        i++;
      }
    } else if (ch === "?") {
      pattern += "[^/]";
      i++;
    } else if (".+^${}()|[]\\".includes(ch)) {
      pattern += `\\${ch}`;
      i++;
    } else {
      pattern += ch;
      i++;
    }
  }
  return new RegExp(`^${pattern}$`, caseSensitive ? "" : "i");
}

export interface MaskMatchResult {
  specificity: number;
  isCatchAll: boolean;
}

export function matchMaskPattern(
  mask: string,
  normPath: string,
  baseName: string,
  caseSensitive = false
): MaskMatchResult | null {
  const trimmed = mask.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!trimmed) return null;

  const hasSlash = trimmed.includes("/");
  const re = maskToRegExp(trimmed, caseSensitive);
  const matched = hasSlash ? re.test(normPath) : re.test(baseName);
  if (!matched) return null;

  let literalChars = 0;
  let doubleStars = 0;
  let singleStars = 0;
  let questions = 0;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === "*") {
      if (trimmed[i + 1] === "*") {
        doubleStars++;
        i++;
      } else {
        singleStars++;
      }
    } else if (ch === "?") {
      questions++;
    } else if (ch !== "/") {
      literalChars++;
    }
  }

  const isCatchAll = literalChars === 0;
  const exactBonus = doubleStars === 0 && singleStars === 0 && questions === 0 ? 1000 : 0;
  const pathBonus = hasSlash ? 100 : 0;
  const specificity =
    exactBonus + pathBonus + literalChars * 10 - doubleStars * 10 - singleStars * 2 - questions;

  return { specificity, isCatchAll };
}

function matchMagicRule(rule: DetectionRule, sample: Uint8Array | undefined): boolean {
  if (!sample || sample.byteLength === 0) return false;
  const offset = rule.offset ?? 0;
  if (offset < 0 || offset >= sample.byteLength) return false;

  let expected: Uint8Array;
  if (rule.signatureEncoding === "ascii") {
    expected = new TextEncoder().encode(rule.signature ?? "");
  } else {
    const parsed = parseHexBytes(rule.signature ?? "");
    if (parsed.error) return false;
    expected = parsed.bytes;
  }
  if (expected.byteLength === 0) return false;
  if (offset + expected.byteLength > sample.byteLength) return false;

  let maskBytes: Uint8Array | null = null;
  if (rule.signatureEncoding !== "ascii" && rule.mask && rule.mask.trim().length > 0) {
    const parsedMask = parseHexBytes(rule.mask);
    if (!parsedMask.error && parsedMask.bytes.byteLength === expected.byteLength) {
      maskBytes = parsedMask.bytes;
    }
  }

  for (let i = 0; i < expected.byteLength; i++) {
    const actual = sample[offset + i];
    const m = maskBytes ? maskBytes[i] : 0xff;
    if ((actual & m) !== (expected[i] & m)) {
      return false;
    }
  }
  return true;
}

function decodeBoundedSampleText(sample: Uint8Array | undefined, maxBytes: number): string | null {
  if (!sample || sample.byteLength === 0) return null;
  const cap = Math.min(sample.byteLength, Math.max(1, Math.min(maxBytes, MAX_RULE_SCAN_BYTES)));
  const slice = sample.subarray(0, cap);
  try {
    return new TextDecoder("utf-8", { fatal: false }).decode(slice);
  } catch {
    return null;
  }
}

function matchMimeRule(pattern: string, mimeType: string | undefined): boolean {
  if (!mimeType) return false;
  const normMime = mimeType.split(";")[0].trim().toLowerCase();
  const normPat = pattern.trim().toLowerCase();
  if (!normPat || !normMime) return false;
  const re = maskToRegExp(normPat, false);
  return re.test(normMime);
}

/**
 * Evaluate a single `DetectionRule` against a detection context.
 * Returns specificity and detail when matched, or null when not matched.
 */
export function evaluateDetectionRule(
  rule: DetectionRule,
  ctx: ResolveContext,
  normPath: string,
  baseName: string
): { matched: boolean; specificity: number; detail: string } {
  switch (rule.kind) {
    case "filename": {
      const m = matchMaskPattern(rule.pattern ?? "", normPath, baseName, rule.caseSensitive ?? false);
      if (!m) return { matched: false, specificity: 0, detail: `Filename "${rule.pattern ?? ""}"` };
      // Exact filename specificity (1200+ for exact, 900+ for glob)
      return {
        matched: true,
        specificity: m.specificity + 200,
        detail: `Filename matched "${rule.pattern}"`,
      };
    }
    case "extension": {
      const m = matchMaskPattern(rule.pattern ?? "", normPath, baseName, rule.caseSensitive ?? false);
      if (!m) return { matched: false, specificity: 0, detail: `Extension "${rule.pattern ?? ""}"` };
      return {
        matched: true,
        specificity: m.specificity,
        detail: `Extension matched "${rule.pattern}"`,
      };
    }
    case "path": {
      const pat = rule.pattern ?? "";
      const check = validateFormatRegex(pat, rule.flags, { allowGlobalFlag: false });
      if (!check.valid) return { matched: false, specificity: 0, detail: "Invalid path regex" };
      const flagSet = new Set(["u"]);
      if (rule.flags) {
        for (const ch of rule.flags) {
          if (ch !== "g" && ch !== "y") flagSet.add(ch);
        }
      }
      if (!rule.caseSensitive && !flagSet.has("i")) flagSet.add("i");
      const re = new RegExp(pat, Array.from(flagSet).sort().join(""));
      const matched = re.test(normPath);
      return {
        matched,
        specificity: matched ? 950 : 0,
        detail: matched ? `Path regex /${pat}/ matched` : `Path regex /${pat}/`,
      };
    }
    case "magic": {
      const matched = matchMagicRule(rule, ctx.sample);
      return {
        matched,
        specificity: matched ? 750 : 0,
        detail: matched
          ? `Magic signature at offset ${rule.offset ?? 0}`
          : `Magic signature at offset ${rule.offset ?? 0}`,
      };
    }
    case "content": {
      const pat = rule.pattern ?? "";
      const check = validateFormatRegex(pat, rule.flags, { allowGlobalFlag: false });
      if (!check.valid) return { matched: false, specificity: 0, detail: "Invalid content regex" };
      const text = decodeBoundedSampleText(ctx.sample, rule.maxScanBytes ?? DEFAULT_SNIFF_LIMIT_BYTES);
      if (text === null) {
        return { matched: false, specificity: 0, detail: "No text sample for content rule" };
      }
      const flagSet = new Set(["u"]);
      if (rule.flags) {
        for (const ch of rule.flags) {
          if (ch !== "g" && ch !== "y") flagSet.add(ch);
        }
      }
      const re = new RegExp(pat, Array.from(flagSet).sort().join(""));
      const matched = re.test(text);
      return {
        matched,
        specificity: matched ? 600 : 0,
        detail: matched ? `Content regex /${pat}/ matched` : `Content regex /${pat}/`,
      };
    }
    case "mime": {
      const matched = matchMimeRule(rule.pattern ?? "", ctx.mimeType);
      return {
        matched,
        specificity: matched ? 500 : 0,
        detail: matched ? `MIME matched "${rule.pattern}"` : `MIME "${rule.pattern ?? ""}"`,
      };
    }
    case "size": {
      const size = ctx.fileSize ?? ctx.sample?.byteLength;
      if (size === undefined) {
        return { matched: false, specificity: 0, detail: "File size unknown" };
      }
      const minOk = rule.minBytes === undefined || size >= rule.minBytes;
      const maxOk = rule.maxBytes === undefined || size <= rule.maxBytes;
      const matched = minOk && maxOk;
      return {
        matched,
        specificity: matched ? 300 : 0,
        detail: matched ? `Size ${size} B in range` : `Size outside bounds`,
      };
    }
  }
}

export interface FormatMatchEvaluation {
  matched: boolean;
  excluded: boolean;
  isCatchAllOnly: boolean;
  score: number;
  specificity: number;
  matchedRules: MatchedRuleTrace[];
  reason: string;
}

export function evaluateFormatMatch(
  fmt: FileFormat,
  ctx: ResolveContext,
  normPath: string,
  baseName: string,
  allowCatchAll: boolean
): FormatMatchEvaluation {
  if (!fmt.enabled) {
    return {
      matched: false,
      excluded: false,
      isCatchAllOnly: false,
      score: 0,
      specificity: -Infinity,
      matchedRules: [],
      reason: "Format is disabled",
    };
  }

  const matchedRules: MatchedRuleTrace[] = [];
  let bestSpec = -Infinity;
  let totalScore = 0;
  let anyNonCatchAll = false;
  let anyMatched = false;

  // Evaluate structured detection rules first (can exclude)
  if (fmt.detection && fmt.detection.length > 0) {
    for (let i = 0; i < fmt.detection.length; i++) {
      const rule = fmt.detection[i];
      const res = evaluateDetectionRule(rule, ctx, normPath, baseName);
      if (!res.matched) continue;

      if (!rule.include) {
        matchedRules.push({
          ruleIndex: i,
          source: rule.kind,
          include: false,
          detail: res.detail,
          specificity: res.specificity,
          score: 0,
        });
        return {
          matched: false,
          excluded: true,
          isCatchAllOnly: false,
          score: 0,
          specificity: -Infinity,
          matchedRules,
          reason: `Excluded by ${rule.kind} rule #${i + 1}`,
        };
      }

      anyMatched = true;
      anyNonCatchAll = true;
      totalScore += rule.score;
      if (res.specificity > bestSpec) bestSpec = res.specificity;
      matchedRules.push({
        ruleIndex: i,
        source: rule.kind,
        include: true,
        detail: res.detail,
        specificity: res.specificity,
        score: rule.score,
      });
    }
  }

  // Evaluate masks
  for (let i = 0; i < fmt.masks.length; i++) {
    const mask = fmt.masks[i];
    const m = matchMaskPattern(mask, normPath, baseName);
    if (!m) continue;
    if (!allowCatchAll && m.isCatchAll) continue;
    anyMatched = true;
    if (!m.isCatchAll) anyNonCatchAll = true;
    const maskScore = m.isCatchAll ? 10 : 100;
    totalScore += maskScore;
    if (m.specificity > bestSpec) bestSpec = m.specificity;
    matchedRules.push({
      ruleIndex: i,
      source: "mask",
      include: true,
      detail: `Mask "${mask}"`,
      specificity: m.specificity,
      score: maskScore,
    });
  }

  if (!anyMatched) {
    const hasAnyRule = fmt.masks.length > 0 || Boolean(fmt.detection && fmt.detection.length > 0);
    return {
      matched: false,
      excluded: false,
      isCatchAllOnly: false,
      score: 0,
      specificity: -Infinity,
      matchedRules: [],
      reason: hasAnyRule ? "No rules matched" : "No detection rules (manual only)",
    };
  }

  return {
    matched: true,
    excluded: false,
    isCatchAllOnly: !anyNonCatchAll,
    score: totalScore,
    specificity: bestSpec,
    matchedRules,
    reason: matchedRules.map((r) => r.detail).join("; "),
  };
}

export function resolveInheritedRulesForFormat(
  format: FileFormat,
  allFormats: readonly FileFormat[]
): ComparisonRules {
  const byId = new Map(allFormats.map((f) => [f.id, f]));
  const chain: FileFormat[] = [];
  const visited = new Set<string>();
  let cur: FileFormat | undefined = format;
  while (cur && !visited.has(cur.id) && chain.length < 8) {
    visited.add(cur.id);
    chain.unshift(cur);
    cur = cur.parentFormatId ? byId.get(cur.parentFormatId) : undefined;
  }
  let merged = mergeRules(DEFAULT_RULES);
  for (const item of chain) {
    merged = mergeRules(merged, item.rules);
  }
  return merged;
}

/**
 * Explain format detection for a path/sample/metadata against a list of formats.
 * Returns the winning format, reason, effective rules, and per-candidate breakdown.
 */
export function explainFormatDetection(
  ctx: ResolveContext,
  formats: readonly FileFormat[],
  resolveWinner: (ctx: ResolveContext) => { format: FileFormat; reason: DetectionExplanation["winnerReason"] }
): DetectionExplanation {
  const normPath = normalizePath(ctx.path);
  const slashIdx = normPath.lastIndexOf("/");
  const baseName = slashIdx === -1 ? normPath : normPath.slice(slashIdx + 1);
  const scannedBytes = Math.min(ctx.sample?.byteLength ?? 0, MAX_RULE_SCAN_BYTES);

  const { format: winner, reason: winnerReason } = resolveWinner(ctx);

  const rawCandidates = formats.map((fmt): DetectionCandidateResult => {
    const evalRes = evaluateFormatMatch(fmt, ctx, normPath, baseName, !fmt.builtin);
    return {
      format: fmt,
      matched: evalRes.matched,
      excluded: evalRes.excluded,
      score: evalRes.score,
      specificity: Number.isFinite(evalRes.specificity) ? evalRes.specificity : 0,
      priority: fmt.priority,
      matchedRules: evalRes.matchedRules,
      reason: evalRes.reason,
    };
  });

  // Sort candidates: winner first, then matched before unmatched, user before builtin, priority desc, specificity desc
  const candidates = rawCandidates
    .map((c) => {
      if (c.format.id === winner.id) {
        return {
          ...c,
          matched: true,
          reason:
            c.matchedRules.length > 0
              ? `Winner (${winnerReason}): ${c.reason}`
              : `Winner (${winnerReason})`,
        };
      }
      if (c.matched) {
        let lossReason = c.reason;
        if (winnerReason === "override") {
          lossReason = `Lost to explicit override (${winner.label})`;
        } else if (!winner.builtin && c.format.builtin) {
          lossReason = `Shadowed by custom format "${winner.label}"`;
        } else if (c.specificity < (rawCandidates.find((x) => x.format.id === winner.id)?.specificity ?? 0)) {
          lossReason = `Lower specificity (${c.specificity}) than "${winner.label}"`;
        } else if (c.priority < winner.priority) {
          lossReason = `Lower priority (${c.priority}) than "${winner.label}" (${winner.priority})`;
        } else {
          lossReason = `Lost tie-break to "${winner.label}"`;
        }
        return { ...c, reason: lossReason };
      }
      return c;
    })
    .sort((a, b) => {
      if (a.format.id === winner.id) return -1;
      if (b.format.id === winner.id) return 1;
      if (a.matched !== b.matched) return a.matched ? -1 : 1;
      if (a.format.builtin !== b.format.builtin) return a.format.builtin ? 1 : -1;
      if (a.priority !== b.priority) return b.priority - a.priority;
      if (a.specificity !== b.specificity) return b.specificity - a.specificity;
      return a.format.label.localeCompare(b.format.label);
    });

  const effectiveRules = mergeRules(
    resolveInheritedRulesForFormat(winner, formats),
    ctx.override?.rules
  );

  return {
    winner,
    winnerReason,
    view: winner.view,
    effectiveRules,
    effectiveGrammarId: winner.grammarId,
    scannedBytes,
    candidates,
  };
}
