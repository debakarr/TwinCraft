/**
 * Shared locale-aware file size and timestamp formatters.
 * Delegates to `@/lib/i18n/format` so every existing caller automatically
 * uses the active locale and native `Intl` formatters (#33).
 */
export { formatBytes, formatTimestamp, type FormatBytesOptions } from "@/lib/i18n/format";
