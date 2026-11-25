/**
 * Minimal localization seam for settings (#30 -> #33).
 *
 * Schema definitions store message keys only (never hardcoded English).
 * When the localization layer (#33) lands, it installs its translator via
 * `setSettingsTranslator`. Until then, `t()` looks up the key in the
 * separated default message catalog and falls back to the caller's fallback
 * or the key itself.
 */

export type SettingsTranslator = (
  key: string,
  params?: Record<string, string | number>
) => string | undefined;

let externalTranslator: SettingsTranslator | null = null;
let defaultCatalog: Readonly<Record<string, string>> = {};

export function registerDefaultSettingsMessages(
  catalog: Readonly<Record<string, string>>
): void {
  defaultCatalog = catalog;
}

export function setSettingsTranslator(translator: SettingsTranslator | null): void {
  externalTranslator = translator;
}

export function getSettingsTranslator(): SettingsTranslator | null {
  return externalTranslator;
}

export function formatMessageTemplate(
  template: string,
  params?: Record<string, string | number>
): string {
  if (!params) return template;
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, name: string) => {
    if (Object.prototype.hasOwnProperty.call(params, name)) {
      return String(params[name]);
    }
    return match;
  });
}

export function t(
  key: string,
  fallback?: string,
  params?: Record<string, string | number>
): string {
  if (externalTranslator) {
    const translated = externalTranslator(key, params);
    if (typeof translated === "string" && translated.length > 0) {
      return formatMessageTemplate(translated, params);
    }
  }
  if (Object.prototype.hasOwnProperty.call(defaultCatalog, key)) {
    return formatMessageTemplate(defaultCatalog[key], params);
  }
  if (fallback !== undefined) {
    return formatMessageTemplate(fallback, params);
  }
  return key;
}
