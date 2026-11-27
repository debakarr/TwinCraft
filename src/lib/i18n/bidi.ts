/**
 * Bidirectional (bidi) text isolation utilities using standard Unicode
 * First-Strong / Left-to-Right / Right-to-Left Isolate characters (UAX #9).
 *
 * Isolates file paths, filenames, and code fragments so RTL characters
 * (e.g. Arabic or Hebrew filenames) never reorder surrounding UI punctuation.
 */

/** Left-to-Right Isolate (U+2066). */
export const LRI = "\u2066";
/** Right-to-Left Isolate (U+2067). */
export const RLI = "\u2067";
/** First Strong Isolate (U+2068). */
export const FSI = "\u2068";
/** Pop Directional Isolate (U+2069). */
export const PDI = "\u2069";

export type BidiIsolateDir = "auto" | "ltr" | "rtl";

/**
 * Wrap `text` in Unicode directional isolate characters so its internal
 * directionality cannot leak into or reorder surrounding UI prose.
 */
export function isolateBidi(text: string, dir: BidiIsolateDir = "auto"): string {
  if (text.length === 0) return text;
  const open = dir === "ltr" ? LRI : dir === "rtl" ? RLI : FSI;
  return `${open}${text}${PDI}`;
}

/**
 * Isolate a file or folder path as an LTR island (`U+2066 ... U+2069`).
 * Path separators (`/`, `\`) and drive prefixes (`C:\`) stay in logical order
 * even when embedded inside RTL UI prose or when containing RTL filenames.
 */
export function isolatePath(path: string): string {
  return isolateBidi(path, "ltr");
}

/**
 * Strip Unicode directional isolate characters when comparing or exporting plain text.
 */
export function stripBidiIsolates(text: string): string {
  return text.replace(/[\u2066-\u2069]/g, "");
}
