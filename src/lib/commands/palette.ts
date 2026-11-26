import { tc } from "./i18n";
import {
  formatChordForDisplay,
  formatChordForScreenReader,
  resolveCommandKeybindings,
} from "./keybindings";
import type { CommandRegistry } from "./registry";
import type {
  CommandContext,
  CommandId,
  KeybindingOverrideMap,
  MatchRange,
  PaletteItem,
} from "./types";

export interface FuzzyMatchResult {
  score: number;
  ranges: MatchRange[];
}

/**
 * Fast, deterministic fuzzy matcher with highlighted ranges.
 * Prefers exact prefix > word-boundary match > contiguous substring > subsequence.
 */
export function fuzzyMatch(rawQuery: string, text: string): FuzzyMatchResult | null {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return { score: 0, ranges: [] };
  const target = text.toLowerCase();
  if (!target) return null;

  // Fast path: exact substring match
  const subIdx = target.indexOf(query);
  if (subIdx !== -1) {
    let score = 200;
    if (subIdx === 0) {
      score += target.length === query.length ? 300 : 200;
    } else {
      const prev = target.charCodeAt(subIdx - 1);
      // Word boundary bonus
      if (prev === 32 || prev === 46 || prev === 45 || prev === 95 || prev === 47) {
        score += 120;
      }
    }
    // Mild preference for shorter titles
    score -= Math.min(40, target.length - query.length);
    return {
      score,
      ranges: [{ start: subIdx, end: subIdx + query.length }],
    };
  }

  // Subsequence fuzzy match
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  let firstIdx = -1;
  const rawIndices: number[] = [];

  for (let ti = 0; ti < target.length && qi < query.length; ti++) {
    if (target.charCodeAt(ti) === query.charCodeAt(qi)) {
      if (firstIdx === -1) firstIdx = ti;
      rawIndices.push(ti);
      score += 10;
      if (ti === 0) {
        score += 25;
      } else {
        const prev = target.charCodeAt(ti - 1);
        if (prev === 32 || prev === 46 || prev === 45 || prev === 95 || prev === 47) {
          score += 20;
        }
      }
      if (rawIndices.length > 1 && rawIndices[rawIndices.length - 2] === ti - 1) {
        consecutive++;
        score += 15 + consecutive * 4;
      } else {
        consecutive = 0;
      }
      qi++;
    }
  }

  if (qi < query.length) return null;

  // Penalize wide spread
  const span = rawIndices[rawIndices.length - 1] - firstIdx + 1;
  score -= Math.min(50, span - query.length);

  // Merge adjacent indices into contiguous MatchRange spans
  const ranges: MatchRange[] = [];
  for (const idx of rawIndices) {
    const last = ranges[ranges.length - 1];
    if (last && last.end === idx) {
      last.end = idx + 1;
    } else {
      ranges.push({ start: idx, end: idx + 1 });
    }
  }

  return { score, ranges };
}

export interface SearchCommandsOptions {
  overrides?: KeybindingOverrideMap;
  recentIds?: readonly CommandId[];
  maxRecent?: number;
}

/**
 * Search and rank visible commands for the Command Palette.
 *
 * - Includes disabled commands with their reason so users learn preconditions.
 * - Matches across title, description, category label, keywords, command id, and shortcut.
 * - Ranks by recency, context relevance (view-specific boost), and exact prefix / fuzzy score.
 * - When `query` is empty, puts recent commands first (bounded), then orders by category and title.
 */
export function searchCommands(
  registry: CommandRegistry,
  ctx: CommandContext,
  query: string,
  options?: SearchCommandsOptions
): PaletteItem[] {
  const trimmed = query.trim();
  const overrides = options?.overrides;
  const recentIds = options?.recentIds ?? [];
  const maxRecent = options?.maxRecent ?? 8;

  const recentRank = new Map<string, number>();
  for (let i = 0; i < Math.min(recentIds.length, maxRecent); i++) {
    recentRank.set(recentIds[i], maxRecent - i);
  }

  const visibleDefs = registry.list({ visibleIn: ctx });
  const results: PaletteItem[] = [];

  for (const def of visibleDefs) {
    const title = tc(def.titleKey, def.id);
    const description = def.descriptionKey ? tc(def.descriptionKey, "") : "";
    const categoryLabel = tc(`commands.category.${def.category}`, def.category);
    const chords = resolveCommandKeybindings(def, overrides, ctx.platform);
    const primary = chords[0];
    const shortcutDisplay = primary ? formatChordForDisplay(primary, ctx.platform) : undefined;
    const shortcutScreenReader = primary
      ? formatChordForScreenReader(primary, ctx.platform)
      : undefined;

    const enabledState = registry.getEnabledState(def.id, ctx);
    const enabled = enabledState === true;
    const checked = registry.isChecked(def.id, ctx);
    const recencyWeight = recentRank.get(def.id) ?? 0;
    const isRecent = recencyWeight > 0;

    // Context relevance boost for commands scoped specifically to the active view
    const contextBoost =
      def.when?.view && def.when.view.includes(ctx.view) ? 35 : enabled ? 10 : 0;

    if (!trimmed) {
      results.push({
        command: def,
        title,
        description,
        categoryLabel,
        enabled,
        disabledReason: enabled ? undefined : enabledState,
        checked,
        shortcutDisplay,
        shortcutScreenReader,
        titleRanges: [],
        score: (isRecent ? 1000 + recencyWeight * 10 : 0) + contextBoost,
        isRecent,
      });
      continue;
    }

    let bestScore = -Infinity;
    let titleRanges: MatchRange[] = [];

    const titleMatch = fuzzyMatch(trimmed, title);
    if (titleMatch) {
      bestScore = Math.max(bestScore, titleMatch.score + 100);
      titleRanges = titleMatch.ranges;
    }

    const categoryTitleMatch = fuzzyMatch(trimmed, `${categoryLabel}: ${title}`);
    if (categoryTitleMatch) {
      bestScore = Math.max(bestScore, categoryTitleMatch.score + 70);
    }

    if (description) {
      const descMatch = fuzzyMatch(trimmed, description);
      if (descMatch) {
        bestScore = Math.max(bestScore, descMatch.score + 20);
      }
    }

    const catMatch = fuzzyMatch(trimmed, categoryLabel);
    if (catMatch) {
      bestScore = Math.max(bestScore, catMatch.score + 15);
    }

    const idMatch = fuzzyMatch(trimmed, def.id);
    if (idMatch) {
      bestScore = Math.max(bestScore, idMatch.score + 30);
    }

    if (def.keywords) {
      for (const kw of def.keywords) {
        const resolvedKw = tc(kw, kw);
        const kwMatch = fuzzyMatch(trimmed, resolvedKw);
        if (kwMatch) {
          bestScore = Math.max(bestScore, kwMatch.score + 40);
        }
      }
    }

    if (shortcutDisplay) {
      const kbMatch = fuzzyMatch(trimmed, shortcutDisplay);
      if (kbMatch) {
        bestScore = Math.max(bestScore, kbMatch.score + 25);
      }
    }
    if (primary) {
      const rawKbMatch = fuzzyMatch(trimmed, primary);
      if (rawKbMatch) {
        bestScore = Math.max(bestScore, rawKbMatch.score + 25);
      }
    }

    if (bestScore === -Infinity) continue;

    const totalScore = bestScore + contextBoost + recencyWeight * 8 + (enabled ? 5 : -15);
    results.push({
      command: def,
      title,
      description,
      categoryLabel,
      enabled,
      disabledReason: enabled ? undefined : enabledState,
      checked,
      shortcutDisplay,
      shortcutScreenReader,
      titleRanges,
      score: totalScore,
      isRecent,
    });
  }

  if (!trimmed) {
    results.sort((a, b) => {
      if (a.isRecent !== b.isRecent) return a.isRecent ? -1 : 1;
      if (a.isRecent && b.isRecent && b.score !== a.score) return b.score - a.score;
      const catCmp = a.categoryLabel.localeCompare(b.categoryLabel);
      if (catCmp !== 0) return catCmp;
      return a.title.localeCompare(b.title);
    });
  } else {
    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return a.title.localeCompare(b.title);
    });
  }

  return results;
}
