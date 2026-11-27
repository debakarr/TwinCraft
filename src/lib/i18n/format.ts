/**
 * Locale-aware formatting helpers powered exclusively by native `Intl` APIs (#33).
 *
 * - Never calls `toFixed()` or `toLocaleString()` without an explicit locale.
 * - Caches `Intl.*` formatter instances per `(locale, options)` and clears automatically
 *   whenever the active locale changes.
 * - Provides display-only `Intl.Collator` without altering comparison equality semantics.
 */

import { getLocale, subscribeLocale, t } from "./runtime";
import type { LocaleCode } from "./types";

const numberFormatCache = new Map<string, Intl.NumberFormat>();
const dateFormatCache = new Map<string, Intl.DateTimeFormat>();
const relativeTimeFormatCache = new Map<string, Intl.RelativeTimeFormat>();
const listFormatCache = new Map<string, Intl.ListFormat>();
const collatorCache = new Map<string, Intl.Collator>();

export function clearFormatterCache(): void {
  numberFormatCache.clear();
  dateFormatCache.clear();
  relativeTimeFormatCache.clear();
  listFormatCache.clear();
  collatorCache.clear();
}

// Clear cached Intl instances whenever the global locale changes.
subscribeLocale(clearFormatterCache);

function resolveIntlLocale(locale?: LocaleCode): string {
  const raw = locale ?? getLocale();
  // Synthetic pseudo-locales use their base language for Intl formatting rules.
  if (raw.endsWith("-XA") || raw.endsWith("-XB")) {
    return raw.split("-")[0] || "en";
  }
  return raw || "en";
}

function stableOptionsKey(options: object | undefined): string {
  if (!options) return "";
  const keys = Object.keys(options).sort();
  const rec = options as Record<string, unknown>;
  return keys.map((k) => `${k}=${String(rec[k])}`).join("&");
}

function getNumberFormatter(
  locale: string,
  options?: Intl.NumberFormatOptions
): Intl.NumberFormat {
  const key = `${locale}|${stableOptionsKey(options)}`;
  let fmt = numberFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.NumberFormat(locale, options);
    numberFormatCache.set(key, fmt);
  }
  return fmt;
}

export function formatNumber(
  value: number,
  options?: Intl.NumberFormatOptions,
  locale?: LocaleCode
): string {
  const loc = resolveIntlLocale(locale);
  return getNumberFormatter(loc, options).format(value);
}

/**
 * Format a ratio (e.g. `0.425` -> `43%`) or percentage using `Intl.NumberFormat`
 * with `style: "percent"`.
 */
export function formatPercent(
  ratio: number,
  options?: Intl.NumberFormatOptions,
  locale?: LocaleCode
): string {
  const loc = resolveIntlLocale(locale);
  return getNumberFormatter(loc, { style: "percent", ...options }).format(ratio);
}

export interface FormatBytesOptions {
  /** Use binary base 1024 (default `true`) or decimal base 1000 (`false`). */
  binary?: boolean;
  locale?: LocaleCode;
  maximumFractionDigits?: number;
}

const BYTE_INTL_UNITS = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"] as const;

/**
 * Format a byte count with localized decimal separators and localized unit names.
 * Keeps the binary (1024) vs decimal (1000) choice explicit.
 */
export function formatBytes(
  bytes: number | null,
  options: FormatBytesOptions = {}
): string {
  if (bytes === null) return "";
  if (!Number.isFinite(bytes)) return "";

  const loc = resolveIntlLocale(options.locale);
  const base = options.binary === false ? 1000 : 1024;
  const maxFrac = options.maximumFractionDigits ?? 1;

  const sign = bytes < 0 ? -1 : 1;
  let value = Math.abs(bytes);
  let unitIdx = 0;

  while (value >= base && unitIdx < BYTE_INTL_UNITS.length - 1) {
    value /= base;
    unitIdx += 1;
  }

  const signed = sign * value;
  const unit = BYTE_INTL_UNITS[unitIdx];

  if (unitIdx === 0) {
    return getNumberFormatter(loc, {
      style: "unit",
      unit: "byte",
      unitDisplay: "short",
      maximumFractionDigits: 0,
    }).format(signed);
  }

  return getNumberFormatter(loc, {
    style: "unit",
    unit,
    unitDisplay: "short",
    maximumFractionDigits: maxFrac,
    minimumFractionDigits: 0,
  }).format(signed);
}

export function formatDate(
  value: number | Date,
  options?: Intl.DateTimeFormatOptions,
  locale?: LocaleCode
): string {
  const loc = resolveIntlLocale(locale);
  const resolvedOpts: Intl.DateTimeFormatOptions = options ?? {
    dateStyle: "medium",
  };
  const key = `${loc}|${stableOptionsKey(resolvedOpts)}`;
  let fmt = dateFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(loc, resolvedOpts);
    dateFormatCache.set(key, fmt);
  }
  const date = value instanceof Date ? value : new Date(value);
  return fmt.format(date);
}

/**
 * Locale-aware timestamp formatter replacing hard-coded `YYYY-MM-DD HH:mm`.
 */
export function formatTimestamp(
  ms: number | null,
  options?: Intl.DateTimeFormatOptions & { locale?: LocaleCode }
): string {
  if (ms === null || !Number.isFinite(ms)) return "";
  const { locale, ...dtOptions } = options ?? {};
  const hasExplicitParts = Object.keys(dtOptions).length > 0;
  return formatDate(
    ms,
    hasExplicitParts ? dtOptions : { dateStyle: "short", timeStyle: "short" },
    locale
  );
}

export function formatRelativeTime(
  value: number,
  unit: Intl.RelativeTimeFormatUnit,
  options?: Intl.RelativeTimeFormatOptions,
  locale?: LocaleCode
): string {
  const loc = resolveIntlLocale(locale);
  const resolvedOpts: Intl.RelativeTimeFormatOptions = options ?? { numeric: "auto" };
  const key = `${loc}|${stableOptionsKey(resolvedOpts)}`;
  let fmt = relativeTimeFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.RelativeTimeFormat(loc, resolvedOpts);
    relativeTimeFormatCache.set(key, fmt);
  }
  return fmt.format(value, unit);
}

export function formatList(
  items: string[],
  type: Intl.ListFormatType = "conjunction",
  locale?: LocaleCode,
  style: Intl.ListFormatStyle = "long"
): string {
  if (items.length === 0) return "";
  const loc = resolveIntlLocale(locale);
  const key = `${loc}|${type}|${style}`;
  let fmt = listFormatCache.get(key);
  if (!fmt) {
    fmt = new Intl.ListFormat(loc, { type, style });
    listFormatCache.set(key, fmt);
  }
  return fmt.format(items);
}

/**
 * Format a duration in milliseconds using native `Intl` unit formatters and `Intl.ListFormat`
 * instead of concatenating `"3m 12s"` by hand.
 */
export function formatDuration(ms: number, locale?: LocaleCode): string {
  const loc = resolveIntlLocale(locale);
  const clamped = Math.max(0, Math.round(ms));

  if (clamped < 1000) {
    return getNumberFormatter(loc, {
      style: "unit",
      unit: "millisecond",
      unitDisplay: "short",
      maximumFractionDigits: 0,
    }).format(clamped);
  }

  const totalSeconds = Math.floor(clamped / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;

  const parts: string[] = [];
  if (hours > 0) {
    parts.push(
      getNumberFormatter(loc, { style: "unit", unit: "hour", unitDisplay: "short" }).format(hours)
    );
  }
  if (minutes > 0) {
    parts.push(
      getNumberFormatter(loc, { style: "unit", unit: "minute", unitDisplay: "short" }).format(
        minutes
      )
    );
  }
  if (seconds > 0 || parts.length === 0) {
    parts.push(
      getNumberFormatter(loc, { style: "unit", unit: "second", unitDisplay: "short" }).format(
        seconds
      )
    );
  }

  return formatList(parts, "unit", loc, "short");
}

/**
 * Format an ordinal number (e.g. "1st", "2nd", "3rd" in English; "1." in German)
 * via ICU `selectordinal` backed by `Intl.PluralRules({ type: "ordinal" })`.
 */
export function formatOrdinal(value: number, locale?: LocaleCode): string {
  if (!locale || locale === getLocale()) {
    return t("common.ordinal", { value });
  }
  const loc = resolveIntlLocale(locale);
  const pr = new Intl.PluralRules(loc, { type: "ordinal" });
  const cat = pr.select(value);
  const formatted = formatNumber(value, undefined, loc);
  if (loc.startsWith("de")) return `${formatted}.`;
  if (loc.startsWith("fr")) return value === 1 ? `${formatted}er` : `${formatted}e`;
  if (loc.startsWith("en")) {
    const suffix = cat === "one" ? "st" : cat === "two" ? "nd" : cat === "few" ? "rd" : "th";
    return `${formatted}${suffix}`;
  }
  return formatted;
}

/**
 * Return a cached, locale-aware display collator (`numeric: true`, `sensitivity: "base"`).
 * Use ONLY for UI display sorting — never for comparison equality semantics.
 */
export function createDisplayCollator(
  locale?: LocaleCode,
  options: Intl.CollatorOptions = { numeric: true, sensitivity: "base" }
): Intl.Collator {
  const loc = resolveIntlLocale(locale);
  const key = `${loc}|${stableOptionsKey(options)}`;
  let collator = collatorCache.get(key);
  if (!collator) {
    collator = new Intl.Collator(loc, options);
    collatorCache.set(key, collator);
  }
  return collator;
}
