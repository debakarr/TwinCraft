import { t } from "./i18n";
import { SETTINGS_CATEGORIES, type SettingDefinition } from "./schema";

export interface MatchSpan {
  start: number;
  end: number;
}

export interface SettingSearchHit {
  def: SettingDefinition;
  score: number;
  matchedFields: Array<"id" | "label" | "description" | "option" | "category">;
  labelSpans: MatchSpan[];
  descriptionSpans: MatchSpan[];
}

const CATEGORY_LABEL_KEY_BY_ID = new Map(
  SETTINGS_CATEGORIES.map((c) => [c.id, c.labelKey])
);

function findSubstringSpans(textLower: string, queryLower: string): MatchSpan[] {
  const idx = textLower.indexOf(queryLower);
  if (idx === -1) return [];
  return [{ start: idx, end: idx + queryLower.length }];
}

/**
 * Compute a fuzzy score + highlight spans for a single text field.
 * Exact substring scores highest, then word-prefix tokens, then ordered subsequence.
 * Returns 0 when not matched.
 */
function scoreField(
  textLower: string,
  queryLower: string,
  tokens: readonly string[],
  weight: number
): { score: number; spans: MatchSpan[] } {
  if (!textLower || !queryLower) return { score: 0, spans: [] };

  // 1. Direct substring match
  const directIdx = textLower.indexOf(queryLower);
  if (directIdx !== -1) {
    const startBonus = directIdx === 0 ? 40 : textLower[directIdx - 1] === " " || textLower[directIdx - 1] === "." ? 20 : 0;
    return {
      score: (100 + startBonus) * weight,
      spans: [{ start: directIdx, end: directIdx + queryLower.length }],
    };
  }

  // 2. Multi-token all-present substring match
  if (tokens.length > 1) {
    let allFound = true;
    const spans: MatchSpan[] = [];
    for (const tok of tokens) {
      const idx = textLower.indexOf(tok);
      if (idx === -1) {
        allFound = false;
        break;
      }
      spans.push({ start: idx, end: idx + tok.length });
    }
    if (allFound) {
      spans.sort((a, b) => a.start - b.start);
      return { score: 75 * weight, spans: mergeSpans(spans) };
    }
  }

  // 3. Ordered character subsequence (fuzzy)
  let qi = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  const spans: MatchSpan[] = [];
  for (let i = 0; i < textLower.length && qi < queryLower.length; i++) {
    if (textLower[i] === queryLower[qi]) {
      spans.push({ start: i, end: i + 1 });
      qi++;
      consecutive++;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 0;
    }
  }
  if (qi === queryLower.length) {
    // Require reasonable density so random long descriptions don't match noise.
    const spanLen = spans[spans.length - 1].end - spans[0].start;
    if (spanLen <= Math.max(queryLower.length * 4, 24)) {
      const densityBonus = Math.round((queryLower.length / Math.max(1, spanLen)) * 20);
      return {
        score: (25 + maxConsecutive * 4 + densityBonus) * weight,
        spans: mergeSpans(spans),
      };
    }
  }

  return { score: 0, spans: [] };
}

function mergeSpans(spans: MatchSpan[]): MatchSpan[] {
  if (spans.length <= 1) return spans;
  const out: MatchSpan[] = [spans[0]];
  for (let i = 1; i < spans.length; i++) {
    const prev = out[out.length - 1];
    const cur = spans[i];
    if (cur.start <= prev.end) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      out.push({ ...cur });
    }
  }
  return out;
}

/**
 * Search settings across label, description, id, option labels/descriptions,
 * and category label. Pure and synchronous; runs well under 16 ms for 500 defs.
 */
export function searchSettings(
  defs: readonly SettingDefinition[],
  rawQuery: string,
  translate: (key: string) => string = (k) => t(k)
): SettingSearchHit[] {
  const query = rawQuery.trim();
  if (!query) {
    return defs.map((def) => ({
      def,
      score: 1,
      matchedFields: [],
      labelSpans: [],
      descriptionSpans: [],
    }));
  }

  const queryLower = query.toLowerCase();
  const tokens = queryLower.split(/\s+/).filter(Boolean);
  const hits: SettingSearchHit[] = [];

  for (const def of defs) {
    const labelText = translate(def.labelKey).toLowerCase();
    const descText = translate(def.descriptionKey).toLowerCase();
    const idText = def.id.toLowerCase();
    const catKey = CATEGORY_LABEL_KEY_BY_ID.get(def.category);
    const catText = catKey ? translate(catKey).toLowerCase() : def.category.toLowerCase();

    const labelRes = scoreField(labelText, queryLower, tokens, 3);
    const idRes = scoreField(idText, queryLower, tokens, 2.5);
    const descRes = scoreField(descText, queryLower, tokens, 1.5);
    const catRes = scoreField(catText, queryLower, tokens, 1.0);

    let optionScore = 0;
    if (def.options) {
      for (const opt of def.options) {
        const optLabel = translate(opt.labelKey).toLowerCase();
        const optRes = scoreField(optLabel, queryLower, tokens, 1.8);
        if (optRes.score > optionScore) optionScore = optRes.score;
        if (opt.descriptionKey) {
          const optDesc = translate(opt.descriptionKey).toLowerCase();
          const dRes = scoreField(optDesc, queryLower, tokens, 1.2);
          if (dRes.score > optionScore) optionScore = dRes.score;
        }
        const valStr = String(opt.value).toLowerCase();
        if (valStr.includes(queryLower)) {
          const s = 140;
          if (s > optionScore) optionScore = s;
        }
      }
    }

    const total = labelRes.score + idRes.score + descRes.score + catRes.score + optionScore;
    if (total <= 0) continue;

    const matchedFields: SettingSearchHit["matchedFields"] = [];
    if (labelRes.score > 0) matchedFields.push("label");
    if (idRes.score > 0) matchedFields.push("id");
    if (descRes.score > 0) matchedFields.push("description");
    if (optionScore > 0) matchedFields.push("option");
    if (catRes.score > 0) matchedFields.push("category");

    hits.push({
      def,
      score: total,
      matchedFields,
      labelSpans:
        labelRes.spans.length > 0 ? labelRes.spans : findSubstringSpans(labelText, queryLower),
      descriptionSpans:
        descRes.spans.length > 0 ? descRes.spans : findSubstringSpans(descText, queryLower),
    });
  }

  hits.sort((a, b) => b.score - a.score || a.def.id.localeCompare(b.def.id));
  return hits;
}
