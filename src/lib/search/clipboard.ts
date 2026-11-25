/**
 * Memory-only ephemeral text store for Clipboard and Selection comparisons.
 *
 * SECURITY / PRIVACY INVARIANT:
 * Clipboard and selection contents are held strictly in process memory (`Map`).
 * They are NEVER persisted to IndexedDB, localStorage, session exports, or logs.
 */

export const CLIPBOARD_CURRENT_PATH = "clipboard://current";

const ephemeralStore = new Map<string, string>();
let selectionSeq = 0;

export function isClipboardKey(key: string | undefined | null): boolean {
  return typeof key === "string" && key.startsWith("clipboard://");
}

export function isSelectionKey(key: string | undefined | null): boolean {
  return typeof key === "string" && key.startsWith("selection://");
}

export function isEphemeralKey(key: string | undefined | null): boolean {
  return isClipboardKey(key) || isSelectionKey(key);
}

/** Store clipboard text in memory only under `clipboard://current` (or a custom `clipboard://` key). */
export function setClipboardText(text: string, key: string = CLIPBOARD_CURRENT_PATH): string {
  ephemeralStore.set(key, text);
  return key;
}

/** Store a selection snapshot in memory only and return its `selection://` key. */
export function setSelectionText(text: string): string {
  selectionSeq += 1;
  const key = `selection://s${selectionSeq}`;
  ephemeralStore.set(key, text);
  return key;
}

export function getEphemeralText(key: string): string | undefined {
  return ephemeralStore.get(key);
}

export function hasEphemeralText(key: string): boolean {
  return ephemeralStore.has(key);
}

export function ephemeralDisplayName(key: string): string {
  if (isClipboardKey(key)) return "Clipboard";
  if (isSelectionKey(key)) return "Selection";
  return key;
}

export function clearEphemeralText(key?: string): void {
  if (key) ephemeralStore.delete(key);
  else ephemeralStore.clear();
}

export type ClipboardReadResult =
  | { ok: true; text: string }
  | { ok: false; denied: boolean; message: string };

/**
 * Read plain text from the system clipboard on a user gesture.
 * Never throws; returns structured denial/error details so the UI can offer a
 * "Paste into a new session" fallback.
 */
export async function readSystemClipboardText(): Promise<ClipboardReadResult> {
  if (typeof navigator === "undefined" || !navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
    return {
      ok: false,
      denied: true,
      message:
        "Clipboard reading is unavailable in this browser context. Paste your text below to start a comparison.",
    };
  }
  try {
    const text = await navigator.clipboard.readText();
    return { ok: true, text };
  } catch (err) {
    const name = (err as { name?: string })?.name ?? "";
    const denied = name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError";
    return {
      ok: false,
      denied,
      message: denied
        ? "Clipboard permission was denied. Allow clipboard access or paste text into a new session below."
        : "Could not read clipboard text. Paste your text below to start a comparison.",
    };
  }
}
