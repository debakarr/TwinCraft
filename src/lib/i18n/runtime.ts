/**
 * Core localization runtime (#33).
 *
 * - Compiles and caches ICU MessageFormat ASTs per locale/key; clears caches on locale change.
 * - Lazy-loads non-English catalogs via `LocaleDefinition.load()` and validates them as pure data.
 * - Missing key or missing placeholder falls back to English; never renders raw keys or `{name}` literally.
 * - Connects the pre-existing Settings (#30) and Commands (#31) localization seams.
 */

import { setCommandTranslator } from "@/lib/commands/i18n";
import { setFeedbackTranslator } from "@/lib/feedback/i18n";
import { setSettingsTranslator } from "@/lib/settings/i18n";
import { EN_MESSAGES, type MessageKey } from "./catalogs/en";
import { formatIcuAst, parseIcuMessage, type IcuNode } from "./icu";
import {
  DEFAULT_LOCALE,
  detectSystemLocales,
  getDirectionForLocale,
  getLocaleDefinition,
  listLocales,
  LOCALE_SYSTEM,
  resolveLocale,
  validateCatalogData,
} from "./locale";
import type { LocaleCode, LocaleDefinition, MessageValues, TextDirection } from "./types";

const IS_DEV =
  typeof import.meta !== "undefined" &&
  Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);

export interface I18nRuntimeOptions {
  initialSetting?: LocaleCode;
  systemLocales?: readonly LocaleCode[];
  supportedLocales?: () => readonly LocaleDefinition[];
  englishFallback?: Readonly<Record<string, string>>;
  onWarn?: (message: string) => void;
}

export interface I18nRuntime {
  t(key: MessageKey, values?: MessageValues): string;
  tDynamic(key: string, values?: MessageValues): string | undefined;
  setLocale(code: LocaleCode, opts?: { systemLocales?: readonly LocaleCode[] }): Promise<void>;
  getLocale(): LocaleCode;
  getLocaleSetting(): LocaleCode;
  getDirection(): TextDirection;
  getRevision(): number;
  subscribe(listener: () => void): () => void;
  clearCaches(): void;
}

export function createI18nRuntime(options: I18nRuntimeOptions = {}): I18nRuntime {
  const getSupported = options.supportedLocales ?? listLocales;
  const englishCatalog: Readonly<Record<string, string>> =
    options.englishFallback ?? EN_MESSAGES;
  const warn =
    options.onWarn ??
    ((msg: string) => {
      if (IS_DEV) {
        console.warn(`[i18n] ${msg}`);
      }
    });

  let localeSetting: LocaleCode = options.initialSetting ?? DEFAULT_LOCALE;
  let activeLocale: LocaleCode = resolveLocale({
    userSetting: localeSetting,
    systemLocales: options.systemLocales,
    supported: getSupported(),
  });
  let direction: TextDirection = getDirectionForLocale(activeLocale);
  let activeCatalog: Readonly<Record<string, string>> =
    activeLocale === DEFAULT_LOCALE ? englishCatalog : englishCatalog;
  let revision = 0;
  let pendingRequestId = 0;

  // Compiled AST caches & native Intl formatter caches (cleared on every locale change).
  const activeAstCache = new Map<string, IcuNode[]>();
  const englishAstCache = new Map<string, IcuNode[]>();
  const intlCaches = {
    numberFormats: new Map<string, Intl.NumberFormat>(),
    dateFormats: new Map<string, Intl.DateTimeFormat>(),
    pluralRules: new Map<string, Intl.PluralRules>(),
  };

  const listeners = new Set<() => void>();

  const notify = () => {
    revision += 1;
    for (const cb of listeners) {
      try {
        cb();
      } catch {
        // Subscriber errors must not break locale switching.
      }
    }
  };

  const clearCaches = () => {
    activeAstCache.clear();
    intlCaches.numberFormats.clear();
    intlCaches.dateFormats.clear();
    intlCaches.pluralRules.clear();
  };

  const compileCached = (
    cache: Map<string, IcuNode[]>,
    key: string,
    pattern: string
  ): IcuNode[] | null => {
    const hit = cache.get(key);
    if (hit) return hit;
    try {
      const ast = parseIcuMessage(pattern);
      cache.set(key, ast);
      return ast;
    } catch (err) {
      warn(`Invalid ICU pattern for key "${key}": ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  };

  const formatFromCatalog = (
    catalog: Readonly<Record<string, string>>,
    astCache: Map<string, IcuNode[]>,
    locale: LocaleCode,
    key: string,
    values?: MessageValues
  ): { ok: true; text: string } | { ok: false; reason: "missing_key" | "missing_placeholder" | "syntax" } => {
    if (!Object.prototype.hasOwnProperty.call(catalog, key)) {
      return { ok: false, reason: "missing_key" };
    }
    const pattern = catalog[key];
    if (!pattern.includes("{") && !pattern.includes("'")) {
      return { ok: true, text: pattern };
    }
    const ast = compileCached(astCache, key, pattern);
    if (!ast) return { ok: false, reason: "syntax" };
    const formatted = formatIcuAst(ast, locale, values, intlCaches);
    if (formatted.missingPlaceholders.length > 0) {
      return { ok: false, reason: "missing_placeholder" };
    }
    return { ok: true, text: formatted.text };
  };

  const translateKey = (key: string, values?: MessageValues): string | undefined => {
    const intlLocale = activeLocale.endsWith("-XA") || activeLocale.endsWith("-XB")
      ? activeLocale.split("-")[0] || DEFAULT_LOCALE
      : activeLocale;

    if (activeLocale !== DEFAULT_LOCALE) {
      const res = formatFromCatalog(activeCatalog, activeAstCache, intlLocale, key, values);
      if (res.ok) return res.text;
      if (res.reason === "missing_placeholder") {
        warn(`Missing placeholder when formatting "${key}" in locale "${activeLocale}"; falling back to English.`);
      }
    }

    const enRes = formatFromCatalog(englishCatalog, englishAstCache, DEFAULT_LOCALE, key, values);
    if (enRes.ok) return enRes.text;

    if (enRes.reason === "missing_placeholder") {
      warn(`Missing placeholder value for key "${key}".`);
      // Render English message without leaving raw `{name}` tokens visible.
      const pattern = englishCatalog[key];
      const ast = compileCached(englishAstCache, key, pattern);
      if (ast) {
        return formatIcuAst(ast, DEFAULT_LOCALE, values, intlCaches).text.trim();
      }
    }

    return undefined;
  };

  const tDynamic = (key: string, values?: MessageValues): string | undefined => {
    return translateKey(key, values);
  };

  const t = (key: MessageKey, values?: MessageValues): string => {
    const resolved = translateKey(key, values);
    if (resolved !== undefined) return resolved;
    warn(`Missing translation key "${String(key)}".`);
    // Never show a raw dotted key if English somehow lacks it; degrade to readable last segment.
    const lastSegment = String(key).split(".").pop() ?? "";
    return lastSegment || "";
  };

  const setLocale = async (
    code: LocaleCode,
    opts?: { systemLocales?: readonly LocaleCode[] }
  ): Promise<void> => {
    const requestId = ++pendingRequestId;
    const normalizedSetting =
      code.trim().toLowerCase() === LOCALE_SYSTEM ? LOCALE_SYSTEM : code.trim() || LOCALE_SYSTEM;
    const sysLocales = opts?.systemLocales ?? options.systemLocales ?? detectSystemLocales();
    const resolved = resolveLocale({
      userSetting: normalizedSetting,
      systemLocales: sysLocales,
      supported: getSupported(),
    });

    localeSetting = normalizedSetting;

    if (resolved === DEFAULT_LOCALE) {
      if (requestId !== pendingRequestId) return;
      activeLocale = DEFAULT_LOCALE;
      direction = "ltr";
      activeCatalog = englishCatalog;
      clearCaches();
      notify();
      return;
    }

    const supportedList = getSupported();
    const def =
      supportedList.find((d) => d.code.toLowerCase() === resolved.toLowerCase()) ??
      getLocaleDefinition(resolved);

    if (!def) {
      if (requestId !== pendingRequestId) return;
      activeLocale = DEFAULT_LOCALE;
      direction = "ltr";
      activeCatalog = englishCatalog;
      clearCaches();
      notify();
      return;
    }

    try {
      const rawLoaded = await def.load();
      if (requestId !== pendingRequestId) return;
      const { messages, invalidKeys } = validateCatalogData(rawLoaded);
      if (invalidKeys.length > 0) {
        warn(`Skipped ${invalidKeys.length} invalid catalog entries in "${def.code}".`);
      }
      activeLocale = def.code;
      direction = def.direction;
      activeCatalog = messages;
      clearCaches();
      notify();
    } catch (err) {
      if (requestId !== pendingRequestId) return;
      warn(
        `Failed to load locale "${def.code}"; keeping English fallback: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      activeLocale = DEFAULT_LOCALE;
      direction = "ltr";
      activeCatalog = englishCatalog;
      clearCaches();
      notify();
    }
  };

  return {
    t,
    tDynamic,
    setLocale,
    getLocale: () => activeLocale,
    getLocaleSetting: () => localeSetting,
    getDirection: () => direction,
    getRevision: () => revision,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    clearCaches,
  };
}

/** Singleton application localization runtime. */
export const i18n: I18nRuntime = createI18nRuntime({
  initialSetting: DEFAULT_LOCALE,
});

export function t(key: MessageKey, values?: MessageValues): string {
  return i18n.t(key, values);
}

export function tDynamic(key: string, values?: MessageValues): string | undefined {
  return i18n.tDynamic(key, values);
}

export function setLocale(
  code: LocaleCode,
  opts?: { systemLocales?: readonly LocaleCode[] }
): Promise<void> {
  return i18n.setLocale(code, opts);
}

export function getLocale(): LocaleCode {
  return i18n.getLocale();
}

export function getLocaleSetting(): LocaleCode {
  return i18n.getLocaleSetting();
}

export function getDirection(): TextDirection {
  return i18n.getDirection();
}

export function subscribeLocale(listener: () => void): () => void {
  return i18n.subscribe(listener);
}

let seamsConnected = false;

/**
 * Wire the pre-existing Settings (#30) and Command System (#31) translator seams
 * into the active localization runtime. Idempotent.
 */
export function connectI18nSeams(): void {
  if (seamsConnected) return;
  seamsConnected = true;

  setSettingsTranslator((key, params) => i18n.tDynamic(key, params));
  setCommandTranslator((key, params) => i18n.tDynamic(key, params));
  setFeedbackTranslator((key, params) => i18n.tDynamic(key, params));
}

export function disconnectI18nSeams(): void {
  if (!seamsConnected) return;
  seamsConnected = false;
  setSettingsTranslator(null);
  setCommandTranslator(null);
  setFeedbackTranslator(null);
}
