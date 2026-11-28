/**
 * Lazy-loaded German (`de`) message catalog chunk.
 *
 * Imported exclusively via dynamic `import()` from `LocaleDefinition.load()`
 * so Vite splits it out of the initial English bundle.
 */

import common from "@/locales/de/common.json";
import text from "@/locales/de/text.json";
import folder from "@/locales/de/folder.json";
import merge from "@/locales/de/merge.json";
import errors from "@/locales/de/errors.json";
import settings from "@/locales/de/settings.json";
import commands from "@/locales/de/commands.json";
import formats from "@/locales/de/formats.json";
import feedback from "@/locales/de/feedback.json";
import { flattenCatalogEntries } from "./en";

export function loadDeCatalog(): Record<string, string> {
  return flattenCatalogEntries({
    ...common,
    ...text,
    ...folder,
    ...merge,
    ...errors,
    ...settings,
    ...commands,
    ...formats,
    ...feedback,
  });
}
