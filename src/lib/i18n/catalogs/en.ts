/**
 * English source-of-truth message catalog (eagerly bundled in the main chunk
 * as the guaranteed fallback).
 *
 * `MessageKey` is derived directly from the English catalog so any typo or
 * missing key in `t(...)` is a compile-time TypeScript error.
 */

import common from "@/locales/en/common.json";
import text from "@/locales/en/text.json";
import folder from "@/locales/en/folder.json";
import merge from "@/locales/en/merge.json";
import errors from "@/locales/en/errors.json";
import settings from "@/locales/en/settings.json";
import commands from "@/locales/en/commands.json";
import formats from "@/locales/en/formats.json";
import feedback from "@/locales/en/feedback.json";
import type { CatalogEntry } from "../types";

export const EN_RAW_CATALOG = {
  ...common,
  ...text,
  ...folder,
  ...merge,
  ...errors,
  ...settings,
  ...commands,
  ...formats,
  ...feedback,
} as const satisfies Readonly<Record<string, CatalogEntry>>;

export type MessageKey = keyof typeof EN_RAW_CATALOG;

export function flattenCatalogEntries(
  raw: Readonly<Record<string, CatalogEntry | string>>
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(raw)) {
    if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
    if (typeof entry === "string") {
      out[key] = entry;
    } else if (entry && typeof entry === "object" && typeof entry.message === "string") {
      out[key] = entry.message;
    }
  }
  return out;
}

export const EN_MESSAGES: Readonly<Record<MessageKey, string>> = Object.freeze(
  flattenCatalogEntries(EN_RAW_CATALOG) as Record<MessageKey, string>
);
