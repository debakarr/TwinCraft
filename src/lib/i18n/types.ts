/**
 * Core type definitions for the TwinCraft internationalization layer (#33).
 *
 * Pure data/types only — zero DOM, React, Zustand, or Electron dependencies.
 */

/** BCP 47 locale tag, e.g. "en", "de", "pt-BR", "zh-Hans", "en-XA", "ar-XB". */
export type LocaleCode = string;

export type TextDirection = "ltr" | "rtl";

/** Translation completeness status displayed in the language picker and enforced by CI. */
export type LocaleStatus = "complete" | "partial" | "experimental" | "pseudo";

export interface CatalogEntry {
  /** ICU MessageFormat string. */
  message: string;
  /** Translator description explaining usage and tone. */
  description?: string;
  /** Optional UI context (e.g. "Text Compare toolbar", "Home sidebar"). */
  context?: string;
  /** Optional screenshot or design reference for translators. */
  screenshot?: string;
}

export type RawCatalog = Readonly<Record<string, CatalogEntry>>;

export type FlatCatalog = Readonly<Record<string, string>>;

export interface LocaleDefinition {
  code: LocaleCode;
  /** Native name, never translated: "English", "Deutsch", "日本語", "Português (Brasil)". */
  nativeName: string;
  /** English name for the language picker's secondary label. */
  englishName: string;
  direction: TextDirection;
  /** Translation completeness status. */
  status: LocaleStatus;
  /** Fallback chain, e.g. ["pt-BR", "pt", "en"]. */
  fallback: LocaleCode[];
  /** Message catalog loader; lazy so the initial bundle stays small. */
  load(): Promise<Record<string, string>>;
}

export type MessageValues = Record<string, unknown>;

export type TranslateFn = (key: string, values?: MessageValues) => string;

export interface RichTextSegment {
  type: "text" | "tag";
  text: string;
  tag?: string;
}
