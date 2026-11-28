import { INPUT_SLOTS } from "./registry";
import { createSession, makeSessionInput } from "./resolve";
import type { InputSlot, SessionDescriptor, SessionInput, ViewKind } from "./types";

export const SESSION_URL_SCHEME = "twincraft:";
export const SESSION_URL_ACTION = "open";

const VALID_VIEW_KINDS: ReadonlySet<ViewKind> = new Set<ViewKind>([
  "folder",
  "folder-merge",
  "sync",
  "text",
  "merge",
  "patch",
  "editor",
  "hex",
  "table",
  "picture",
  "archive",
]);

export class InvalidSessionUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSessionUrlError";
  }
}

export function isSessionUrl(raw: string): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase().startsWith(`${SESSION_URL_SCHEME}//`);
}

/**
 * Serialize a `SessionDescriptor` into a shareable deep-link URL:
 * `twincraft://open?view=text&left=...&right=...&format=text.typescript`
 *
 * Security: URLs only name paths; they never grant filesystem access.
 */
export function serializeSessionUrl(session: SessionDescriptor): string {
  const params = new URLSearchParams();
  params.set("view", session.view);
  for (const slot of INPUT_SLOTS) {
    const inp = session.inputs[slot];
    if (inp?.path) {
      params.set(slot, inp.path);
    }
  }
  if (session.formatId) {
    params.set("format", session.formatId);
  }
  if (session.readOnly) {
    params.set("readOnly", "1");
  }
  if (session.title) {
    params.set("title", session.title);
  }
  return `${SESSION_URL_SCHEME}//${SESSION_URL_ACTION}?${params.toString()}`;
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Parse a `twincraft://open?...` URL into a `SessionDescriptor`.
 * Never grants filesystem access — callers must still authorize/read paths
 * through the active provider.
 */
export function parseSessionUrl(rawUrl: string): SessionDescriptor {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new InvalidSessionUrlError(`Malformed session URL: "${rawUrl}"`);
  }

  if (parsed.protocol !== SESSION_URL_SCHEME) {
    throw new InvalidSessionUrlError(
      `Unsupported URL scheme "${parsed.protocol}"; expected "${SESSION_URL_SCHEME}".`
    );
  }

  const action = parsed.hostname || parsed.pathname.replace(/^\/+/, "");
  if (action !== SESSION_URL_ACTION) {
    throw new InvalidSessionUrlError(
      `Unsupported session URL action "${action}"; expected "${SESSION_URL_ACTION}".`
    );
  }

  const params = parsed.searchParams;
  const rawView = params.get("view") ?? undefined;
  let view: ViewKind | undefined;
  if (rawView !== undefined && rawView !== "") {
    if (!VALID_VIEW_KINDS.has(rawView as ViewKind)) {
      throw new InvalidSessionUrlError(`Unknown view "${rawView}" in session URL.`);
    }
    view = rawView as ViewKind;
  }

  const inputs: Partial<Record<InputSlot, SessionInput>> = {};
  const isFolderView = view === "folder" || view === "folder-merge" || view === "sync";
  for (const slot of INPUT_SLOTS) {
    const value = params.get(slot);
    if (!value) continue;
    if (hasControlChars(value)) {
      throw new InvalidSessionUrlError(`Invalid control character in "${slot}" path.`);
    }
    inputs[slot] = makeSessionInput(
      slot,
      value,
      undefined,
      isFolderView ? "folder" : undefined
    );
  }

  const formatId = params.get("format") || undefined;
  const readOnlyParam = params.get("readOnly");
  const readOnly =
    readOnlyParam === "1" || readOnlyParam === "true"
      ? true
      : readOnlyParam === "0" || readOnlyParam === "false"
        ? false
        : undefined;
  const title = params.get("title") || undefined;

  return createSession(inputs, {
    view,
    formatId,
    readOnly,
    title,
  });
}
