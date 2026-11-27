/**
 * Locale registry, BCP 47 canonicalization, fallback chain walking,
 * catalog validation, and system locale detection (#33).
 */

import { DEFAULT_COMMAND_MESSAGES } from "@/lib/commands/messages";
import { DEFAULT_SETTINGS_MESSAGES } from "@/lib/settings/messages";
import { EN_MESSAGES } from "./catalogs/en";
import { containsRawHtml, parseIcuMessage } from "./icu";
import type { LocaleCode, LocaleDefinition, TextDirection } from "./types";

/** Setting sentinel meaning "resolve from Electron / browser OS locale". */
export const LOCALE_SYSTEM = "system";

/** Guaranteed fallback locale bundled eagerly with the application. */
export const DEFAULT_LOCALE: LocaleCode = "en";

/**
 * Canonicalize a BCP 47 locale tag cleanly (e.g. "pt_br" -> "pt-BR",
 * "zh_hant_hk" -> "zh-Hant-HK"). Returns empty string for invalid inputs.
 */
export function canonicalizeLocaleTag(raw: string): string {
  const cleaned = raw.trim().replace(/_/g, "-");
  if (!cleaned || cleaned.length > 64) return "";
  if (cleaned.toLowerCase() === LOCALE_SYSTEM) return LOCALE_SYSTEM;
  if (!/^[a-zA-Z]{2,8}(-[a-zA-Z0-9]{1,8})*$/.test(cleaned)) return "";

  try {
    const canonical = Intl.getCanonicalLocales(cleaned);
    if (canonical.length > 0) return canonical[0];
  } catch {
    // Fall through to manual BCP 47 casing for private/pseudo tags like en-XA.
  }

  const parts = cleaned.split("-");
  return parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 4) {
        return part[0].toUpperCase() + part.slice(1).toLowerCase();
      }
      if (part.length === 2) return part.toUpperCase();
      return part;
    })
    .join("-");
}

/**
 * Build a progressive BCP 47 fallback chain terminating in `DEFAULT_LOCALE`.
 * Example: "zh-Hant-HK" -> ["zh-Hant-HK", "zh-Hant", "zh", "en"].
 * Example: "fr-CA" -> ["fr-CA", "fr", "en"].
 */
export function buildFallbackChain(rawTag: string): LocaleCode[] {
  const canonical = canonicalizeLocaleTag(rawTag);
  if (!canonical || canonical === LOCALE_SYSTEM) return [DEFAULT_LOCALE];

  const chain: LocaleCode[] = [];
  const pushUnique = (code: string) => {
    if (code && !chain.includes(code)) chain.push(code);
  };

  const parts = canonical.split("-");
  for (let len = parts.length; len >= 1; len--) {
    pushUnique(parts.slice(0, len).join("-"));
  }
  pushUnique(DEFAULT_LOCALE);
  return chain;
}

/**
 * Validate a loaded message catalog as pure data.
 * Rejects non-objects, strips prototype-pollution keys, drops entries with raw HTML
 * or invalid ICU syntax, and returns a clean string map.
 */
export function validateCatalogData(raw: unknown): {
  messages: Record<string, string>;
  invalidKeys: string[];
} {
  const messages: Record<string, string> = {};
  const invalidKeys: string[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { messages, invalidKeys: ["<root>"] };
  }

  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof value !== "string") {
      invalidKeys.push(key);
      continue;
    }
    if (containsRawHtml(value)) {
      invalidKeys.push(key);
      continue;
    }
    try {
      parseIcuMessage(value);
      messages[key] = value;
    } catch {
      invalidKeys.push(key);
    }
  }

  return { messages, invalidKeys };
}

function getAllPseudoSourceMessages(): Record<string, string> {
  return {
    ...DEFAULT_SETTINGS_MESSAGES,
    ...DEFAULT_COMMAND_MESSAGES,
    ...EN_MESSAGES,
  };
}

/**
 * Built-in locale definitions.
 * Adding a language requires only adding a JSON catalog and a LocaleDefinition entry here
 * (or calling `registerLocale`), with zero component changes.
 */
const BUILTIN_LOCALE_LIST: readonly LocaleDefinition[] = [
  {
    code: "en",
    nativeName: "English",
    englishName: "English",
    direction: "ltr",
    status: "complete",
    fallback: ["en"],
    load: async () => ({ ...EN_MESSAGES }),
  },
  {
    code: "de",
    nativeName: "Deutsch",
    englishName: "German",
    direction: "ltr",
    status: "complete",
    fallback: ["de", "en"],
    load: async () => {
      const mod = await import("./catalogs/de");
      return mod.loadDeCatalog();
    },
  },
  {
    code: "en-XA",
    nativeName: "Pseudo (Expanded)",
    englishName: "Pseudo-English (~40% expansion)",
    direction: "ltr",
    status: "pseudo",
    fallback: ["en-XA", "en"],
    load: async () => {
      const mod = await import("./pseudo");
      return mod.pseudoLocalizeCatalog(getAllPseudoSourceMessages(), "expanded");
    },
  },
  {
    code: "ar-XB",
    nativeName: "العربية (RTL Pseudo)",
    englishName: "Pseudo-Arabic (RTL)",
    direction: "rtl",
    status: "pseudo",
    fallback: ["ar-XB", "en"],
    load: async () => {
      const mod = await import("./pseudo");
      return mod.pseudoLocalizeCatalog(getAllPseudoSourceMessages(), "rtl");
    },
  },
];

const localeRegistry = new Map<string, LocaleDefinition>(
  BUILTIN_LOCALE_LIST.map((def) => [def.code.toLowerCase(), def])
);

export function listLocales(): readonly LocaleDefinition[] {
  return Array.from(localeRegistry.values());
}

export function getLocaleDefinition(code: LocaleCode): LocaleDefinition | undefined {
  const canonical = canonicalizeLocaleTag(code);
  if (!canonical) return undefined;
  return localeRegistry.get(canonical.toLowerCase());
}

/**
 * Register an additional locale at runtime (data-only extension point).
 */
export function registerLocale(def: LocaleDefinition): void {
  const canonical = canonicalizeLocaleTag(def.code);
  if (!canonical || canonical === LOCALE_SYSTEM) {
    throw new Error(`Invalid locale code: "${def.code}"`);
  }
  localeRegistry.set(canonical.toLowerCase(), {
    ...def,
    code: canonical,
    fallback: def.fallback.length > 0 ? def.fallback : buildFallbackChain(canonical),
  });
}

export function unregisterLocale(code: LocaleCode): boolean {
  const canonical = canonicalizeLocaleTag(code);
  if (!canonical || canonical.toLowerCase() === DEFAULT_LOCALE) return false;
  return localeRegistry.delete(canonical.toLowerCase());
}

/**
 * Detect preferred system locales from browser `navigator.languages` (or optional
 * Electron main-process locale passed in first).
 */
export function detectSystemLocales(electronLocale?: string | null): LocaleCode[] {
  const candidates: LocaleCode[] = [];
  if (typeof electronLocale === "string" && electronLocale.trim().length > 0) {
    candidates.push(electronLocale.trim());
  }
  if (typeof navigator !== "undefined") {
    if (Array.isArray(navigator.languages)) {
      for (const lang of navigator.languages) {
        if (typeof lang === "string" && lang.trim().length > 0) {
          candidates.push(lang.trim());
        }
      }
    }
    if (typeof navigator.language === "string" && navigator.language.trim().length > 0) {
      candidates.push(navigator.language.trim());
    }
  }
  return candidates;
}

export interface ResolveLocaleOptions {
  /** User preference from settings (e.g. "system", "de", "pt-BR"). */
  userSetting?: string | null;
  /** System/OS candidate locales in preference order. */
  systemLocales?: readonly string[];
  /** Supported locale definitions (defaults to registered locales). */
  supported?: readonly LocaleDefinition[];
}

/**
 * Resolve the best supported locale following:
 * explicit user setting -> system locales (Electron / navigator.languages) -> "en".
 * Walks each candidate's BCP 47 fallback chain until a supported locale matches.
 */
export function resolveLocale(opts: ResolveLocaleOptions = {}): LocaleCode {
  const supportedList = opts.supported ?? listLocales();
  const byLower = new Map<string, LocaleDefinition>(
    supportedList.map((d) => [d.code.toLowerCase(), d])
  );

  const matchCandidate = (raw: string): LocaleCode | null => {
    const chain = buildFallbackChain(raw);
    for (const candidate of chain) {
      if (candidate === DEFAULT_LOCALE && raw.toLowerCase() !== DEFAULT_LOCALE && !raw.toLowerCase().startsWith("en-")) {
        // Don't prematurely collapse to "en" while other system candidates might match.
        continue;
      }
      const hit = byLower.get(candidate.toLowerCase());
      if (hit) return hit.code;
    }
    return null;
  };

  if (typeof opts.userSetting === "string") {
    const trimmed = opts.userSetting.trim();
    if (trimmed.length > 0 && trimmed.toLowerCase() !== LOCALE_SYSTEM) {
      const matched = matchCandidate(trimmed);
      if (matched) return matched;
      // Explicit user setting did not match directly — check if its explicit fallback includes "en".
      return DEFAULT_LOCALE;
    }
  }

  const sys = opts.systemLocales ?? [];
  for (const cand of sys) {
    const matched = matchCandidate(cand);
    if (matched) return matched;
  }

  return DEFAULT_LOCALE;
}

export function getDirectionForLocale(code: LocaleCode): TextDirection {
  const def = getLocaleDefinition(code);
  if (def) return def.direction;
  const primary = canonicalizeLocaleTag(code).split("-")[0]?.toLowerCase();
  if (primary === "ar" || primary === "he" || primary === "fa" || primary === "ur") {
    return "rtl";
  }
  return "ltr";
}
