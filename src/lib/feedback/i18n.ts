import { formatMessageTemplate } from "@/lib/settings/i18n";

/**
 * Minimal localization seam for Activity Center & Feedback (#35 -> #33).
 *
 * Events and errors store message keys only (never raw English).
 * When the localization layer (#33) lands, it installs its translator via
 * `setFeedbackTranslator`. Until then, `tf()` resolves keys from the separated
 * default English catalog.
 */
export type FeedbackTranslator = (
  key: string,
  params?: Record<string, string | number>
) => string | undefined;

let externalTranslator: FeedbackTranslator | null = null;
let defaultCatalog: Readonly<Record<string, string>> = {};

export function registerDefaultFeedbackMessages(
  catalog: Readonly<Record<string, string>>
): void {
  defaultCatalog = catalog;
}

export function setFeedbackTranslator(translator: FeedbackTranslator | null): void {
  externalTranslator = translator;
}

export function getFeedbackTranslator(): FeedbackTranslator | null {
  return externalTranslator;
}

function toTemplateParams(
  values?: Record<string, unknown>
): Record<string, string | number> | undefined {
  if (!values) return undefined;
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(values)) {
    if (typeof v === "string" || typeof v === "number") {
      out[k] = v;
    } else if (typeof v === "boolean") {
      out[k] = v ? "true" : "false";
    }
  }
  return out;
}

export function tf(
  key: string,
  values?: Record<string, unknown>,
  fallback?: string
): string {
  const params = toTemplateParams(values);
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
  return formatMessageTemplate(key, params);
}
