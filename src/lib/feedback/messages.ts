import { EN_MESSAGES } from "@/lib/i18n/catalogs/en";
import { registerDefaultFeedbackMessages } from "./i18n";

/**
 * English fallback for Activity Center, notifications, error taxonomy and
 * recovery flows (#35). The strings live in `src/locales/en/feedback.json`
 * and are translated per locale (#33); `tf()` falls back to this catalog.
 */
export const DEFAULT_FEEDBACK_MESSAGES: Readonly<Record<string, string>> = Object.freeze(
  Object.fromEntries(Object.entries(EN_MESSAGES).filter(([key]) => key.startsWith("feedback.")))
);

registerDefaultFeedbackMessages(DEFAULT_FEEDBACK_MESSAGES);
