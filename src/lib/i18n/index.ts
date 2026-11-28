/**
 * Public API surface for TwinCraft internationalization and localization (#33).
 */

export type {
  CatalogEntry,
  FlatCatalog,
  LocaleCode,
  LocaleDefinition,
  LocaleStatus,
  MessageValues,
  RawCatalog,
  RichTextSegment,
  TextDirection,
  TranslateFn,
} from "./types";

export type { MessageKey } from "./catalogs/en";
export { EN_MESSAGES, EN_RAW_CATALOG, flattenCatalogEntries } from "./catalogs/en";

export { UNTRANSLATED_TERMS } from "./untranslated";

export {
  FSI,
  LRI,
  PDI,
  RLI,
  isolateBidi,
  isolatePath,
  stripBidiIsolates,
  type BidiIsolateDir,
} from "./bidi";

export {
  ALLOWED_RICH_TEXT_TAGS,
  IcuSyntaxError,
  containsRawHtml,
  extractPlaceholders,
  formatIcuAst,
  formatIcuMessage,
  parseIcuMessage,
  type FormatIcuResult,
  type IcuArgKind,
  type IcuNode,
} from "./icu";

export { pseudoLocalizeCatalog, pseudoLocalizeMessage } from "./pseudo";
export { parseRichText } from "./richText";

export {
  DEFAULT_LOCALE,
  LOCALE_SYSTEM,
  buildFallbackChain,
  canonicalizeLocaleTag,
  detectSystemLocales,
  getDirectionForLocale,
  getLocaleDefinition,
  listLocales,
  registerLocale,
  resolveLocale,
  unregisterLocale,
  validateCatalogData,
  type ResolveLocaleOptions,
} from "./locale";

export {
  connectI18nSeams,
  createI18nRuntime,
  disconnectI18nSeams,
  getDirection,
  getLocale,
  getLocaleSetting,
  i18n,
  setLocale,
  subscribeLocale,
  t,
  tDynamic,
  type I18nRuntime,
  type I18nRuntimeOptions,
} from "./runtime";

export {
  clearFormatterCache,
  createDisplayCollator,
  formatBytes,
  formatDate,
  formatDuration,
  formatList,
  formatNumber,
  formatOrdinal,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  type FormatBytesOptions,
} from "./format";

export {
  toUserMessage,
  type LocalizedErrorShape,
  type UserErrorMessage,
} from "./errors";

export {
  BidiText,
  FormattedMessage,
  I18nProvider,
  useLocale,
  useT,
  type BidiTextProps,
  type FormattedMessageProps,
  type RichTextRenderer,
  type UseLocaleResult,
} from "./react";
