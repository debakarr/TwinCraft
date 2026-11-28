/**
 * Explicit registry of intentionally untranslated technical identifiers,
 * encodings, checksums, formats, and product names.
 *
 * Referenced by translators and `pnpm i18n:check` so technical terms are kept
 * consistent across locales rather than translated inconsistently.
 */
export const UNTRANSLATED_TERMS: readonly string[] = Object.freeze([
  "TwinCraft",
  "UTF-8",
  "UTF-16",
  "UTF-16LE",
  "UTF-16BE",
  "ASCII",
  "ISO-8859-1",
  "Windows-1252",
  "BOM",
  "LF",
  "CRLF",
  "CR",
  "CRC-32",
  "SHA-256",
  "MD5",
  "JSON",
  "CSV",
  "TSV",
  "XLSX",
  "ZIP",
  "TAR",
  "GZIP",
  "PDF",
  "POSIX",
  "BCP 47",
  "ICU",
  "WCAG",
  "Hex",
  "EOF",
]);
