import { formatMessageTemplate, getSettingsTranslator, t as tSettings } from "@/lib/settings/i18n";

/**
 * Minimal localization seam for the Application Command System (#31 -> #33).
 *
 * Command definitions store message keys only (never raw English).
 * When the localization layer (#33) lands, it installs its translator via
 * `setCommandTranslator`. Until then, `tc()` resolves keys from the separated
 * default English catalog (or falls back to the settings catalog for `settings.*` keys).
 */
export type CommandTranslator = (
  key: string,
  params?: Record<string, string | number>
) => string | undefined;

let externalTranslator: CommandTranslator | null = null;
let defaultCatalog: Readonly<Record<string, string>> = {};

export function registerDefaultCommandMessages(
  catalog: Readonly<Record<string, string>>
): void {
  defaultCatalog = catalog;
}

export function setCommandTranslator(translator: CommandTranslator | null): void {
  externalTranslator = translator;
}

export function getCommandTranslator(): CommandTranslator | null {
  return externalTranslator;
}

export function tc(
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
  if (key.startsWith("settings.")) {
    const settingsTr = getSettingsTranslator();
    if (settingsTr) {
      const translated = settingsTr(key, params);
      if (typeof translated === "string" && translated.length > 0) {
        return formatMessageTemplate(translated, params);
      }
    }
    const fromSettings = tSettings(key, undefined, params);
    if (fromSettings !== key) {
      return fromSettings;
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
