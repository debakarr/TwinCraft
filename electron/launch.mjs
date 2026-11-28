/**
 * OS launch integration (#28): turns untrusted argv, `open-file` paths, dropped
 * files and `twincraft://` URLs into a small renderer payload.
 *
 * Every input is treated as hostile: no shell is involved, NUL bytes are
 * rejected, only an allowlist of flags is read, and each path is registered as
 * a filesystem root through `registerRoot`. Roots that come from a URL are
 * registered read-only so a link can never write.
 */
import path from "node:path";

export const MAX_LAUNCH_INPUTS = 4;
export const PROTOCOL = "twincraft";
const MAX_URL_LENGTH = 8192;
const URL_ACTIONS = new Set(["open", "compare"]);
const VIEWS = new Set([
  "text",
  "hex",
  "table",
  "picture",
  "folder",
  "merge",
  "folder-merge",
  "sync",
  "patch",
]);
const FORMAT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const SESSION_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;
const HELP_TOPIC_RE = /^[a-z0-9-]{1,64}$/;

/**
 * @typedef {{ view?: string; formatId?: string; readOnly?: boolean }} LaunchOptions
 * @typedef {{
 *   source: "argv" | "open-file" | "url" | "drop";
 *   inputs: Array<{ rootId: string; name: string; kind: "file" | "dir" }>;
 *   sessionId?: string;
 *   helpTopic?: string;
 *   helpView?: string;
 *   errors: string[];
 * } & LaunchOptions} LaunchPayload
 */

/** @param {string} value */
function hasControlChars(value) {
  return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Split raw argv into candidate paths, `twincraft://` URLs and allowlisted flags.
 * Electron/Chromium switches (`--inspect`, `--no-sandbox`, ...) are ignored.
 *
 * @param {readonly string[]} argv
 * @param {{ defaultApp?: boolean }} [opts] `defaultApp` is true when running `electron .` (argv[1] is the app path).
 * @returns {{ paths: string[]; urls: string[]; options: LaunchOptions; errors: string[] }}
 */
export function parseLaunchArgv(argv, opts = {}) {
  // Skip the executable. When running `electron <app>` the app path is the
  // first non-switch argument (switches such as --user-data-dir may precede it).
  let rest = argv.slice(1);
  if (opts.defaultApp) {
    const appIdx = rest.findIndex((a) => typeof a === "string" && !a.startsWith("-"));
    if (appIdx !== -1) rest = rest.filter((_, i) => i !== appIdx);
  }
  /** @type {string[]} */
  const paths = [];
  /** @type {string[]} */
  const urls = [];
  /** @type {LaunchOptions} */
  const options = {};
  /** @type {string[]} */
  const errors = [];
  let literal = false;

  for (const arg of rest) {
    if (typeof arg !== "string" || arg.length === 0) continue;
    if (hasControlChars(arg)) {
      errors.push("Ignored an argument containing control characters.");
      continue;
    }
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (!literal && arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const value = eq === -1 ? "" : arg.slice(eq + 1);
      if (name === "view") {
        if (VIEWS.has(value)) options.view = value;
        else errors.push(`Unknown view "${value}".`);
      } else if (name === "format") {
        if (FORMAT_ID_RE.test(value)) options.formatId = value;
        else errors.push(`Invalid format id "${value}".`);
      } else if (name === "read-only") {
        options.readOnly = true;
      }
      continue;
    }
    if (arg.toLowerCase().startsWith(`${PROTOCOL}://`)) {
      urls.push(arg);
      continue;
    }
    paths.push(arg);
  }
  return { paths, urls, options, errors };
}

/**
 * Parse a `twincraft://` URL. Only `open`, `compare`, `session/<id>` and
 * `help[/<topic>]` exist; anything else is rejected.
 *
 * @param {string} raw
 * @returns {{ ok: true; action: "open" | "compare"; paths: string[]; options: LaunchOptions }
 *   | { ok: true; action: "session"; sessionId: string }
 *   | { ok: true; action: "help"; topic?: string; view?: string }
 *   | { ok: false; error: string }}
 */
export function parseTwinCraftUrl(raw) {
  if (typeof raw !== "string" || raw.length > MAX_URL_LENGTH || hasControlChars(raw)) {
    return { ok: false, error: "Malformed link." };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "Malformed link." };
  }
  if (url.protocol !== `${PROTOCOL}:`) return { ok: false, error: "Unsupported link scheme." };

  const segments = url.pathname.split("/").filter(Boolean);
  // `twincraft://session/<id>` has a host; `twincraft:///session/<id>` does not.
  const action = (url.hostname || segments.shift() || "").toLowerCase();
  if (action === "session") {
    let id = "";
    try {
      id = decodeURIComponent(segments[0] ?? "");
    } catch {
      // Falls through to the invalid-link result.
    }
    return SESSION_ID_RE.test(id)
      ? { ok: true, action: "session", sessionId: id }
      : { ok: false, error: "Invalid session link." };
  }
  if (action === "help") {
    // Unknown topics and views are not errors: the Help Center falls back to its index.
    const topic = segments[0] && HELP_TOPIC_RE.test(segments[0]) ? segments[0] : undefined;
    const viewParam = url.searchParams.get("view");
    const view = viewParam && VIEWS.has(viewParam) ? viewParam : undefined;
    return { ok: true, action: "help", ...(topic ? { topic } : {}), ...(view ? { view } : {}) };
  }
  if (!URL_ACTIONS.has(action)) return { ok: false, error: `Unsupported link action "${action}".` };

  const params = url.searchParams;
  /** @type {string[]} */
  const paths = [];
  // Order matters: compare = left, right; merge = left, base, right.
  for (const key of ["left", "base", "right"]) {
    const value = params.get(key);
    if (!value) continue;
    // Query values are decoded, so a `%00` only shows up here.
    if (hasControlChars(value)) return { ok: false, error: "Malformed link." };
    paths.push(value);
  }
  /** @type {LaunchOptions} */
  const options = {};
  const view = params.get("view");
  if (view) {
    if (!VIEWS.has(view)) return { ok: false, error: `Unknown view "${view}".` };
    options.view = view;
  }
  const format = params.get("format");
  if (format) {
    if (!FORMAT_ID_RE.test(format)) return { ok: false, error: `Invalid format id "${format}".` };
    options.formatId = format;
  }
  return { ok: true, action: /** @type {"open" | "compare"} */ (action), paths, options };
}

/**
 * Resolve a candidate path to an absolute one. Relative paths resolve against
 * `cwd`; `file://` URLs from `open-url`-style launches are accepted.
 *
 * @param {string} raw
 * @param {string} cwd
 * @returns {string | null}
 */
export function toAbsolutePath(raw, cwd) {
  if (typeof raw !== "string" || raw.length === 0 || hasControlChars(raw)) return null;
  let candidate = raw;
  if (/^file:\/\//i.test(candidate)) {
    try {
      const u = new URL(candidate);
      if (u.host && u.host !== "localhost") return null;
      candidate = decodeURIComponent(u.pathname);
      if (/^\/[a-zA-Z]:[\\/]/.test(candidate)) candidate = candidate.slice(1);
    } catch {
      return null;
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//.test(candidate)) return null;
  return path.resolve(cwd, candidate);
}

/**
 * Build the renderer payload. Paths that do not exist or cannot be registered
 * become `errors` entries; they never throw.
 *
 * @param {{
 *   source: LaunchPayload["source"];
 *   paths?: readonly string[];
 *   urls?: readonly string[];
 *   options?: LaunchOptions;
 *   cwd: string;
 *   registerRoot: (absPath: string, kind?: "file" | "dir", opts?: { readOnly?: boolean }) => Promise<{ rootId: string; name: string; kind: "file" | "dir" }>;
 *   errors?: readonly string[];
 * }} args
 * @returns {Promise<LaunchPayload | null>} null when there is nothing to open and nothing to report
 */
export async function buildLaunchPayload(args) {
  const errors = [...(args.errors ?? [])];
  let rawPaths = [...(args.paths ?? [])];
  let options = { ...(args.options ?? {}) };
  let source = args.source;
  let readOnlyRoots = false;
  /** @type {string | undefined} */
  let sessionId;
  /** @type {string | undefined} */
  let helpTopic;
  /** @type {string | undefined} */
  let helpView;
  let isHelp = false;

  const urls = args.urls ?? [];
  if (urls.length > 0) {
    // A link carries its own paths and options; only the first one is honoured.
    const parsed = parseTwinCraftUrl(urls[0]);
    if (!parsed.ok) {
      errors.push(parsed.error);
    } else if (parsed.action === "session") {
      sessionId = parsed.sessionId;
      source = "url";
    } else if (parsed.action === "help") {
      isHelp = true;
      helpTopic = parsed.topic;
      helpView = parsed.view;
      source = "url";
    } else {
      rawPaths = [...parsed.paths];
      options = { ...parsed.options };
      source = "url";
      readOnlyRoots = true;
    }
    if (urls.length > 1) errors.push("Only one link can be opened at a time.");
  }

  if (rawPaths.length > MAX_LAUNCH_INPUTS) {
    errors.push(`At most ${MAX_LAUNCH_INPUTS} inputs are supported; extra paths were ignored.`);
    rawPaths = rawPaths.slice(0, MAX_LAUNCH_INPUTS);
  }

  /** @type {LaunchPayload["inputs"]} */
  const inputs = [];
  for (const raw of rawPaths) {
    const abs = toAbsolutePath(raw, args.cwd);
    if (!abs) {
      errors.push("Ignored an invalid path.");
      continue;
    }
    try {
      const root = await args.registerRoot(abs, undefined, readOnlyRoots ? { readOnly: true } : undefined);
      inputs.push({ rootId: root.rootId, name: root.name, kind: root.kind });
    } catch {
      errors.push(`Cannot open "${path.basename(abs)}": not found or not accessible.`);
    }
  }

  if (inputs.length === 0 && !sessionId && !isHelp && errors.length === 0) return null;
  return {
    source,
    inputs,
    ...(sessionId ? { sessionId } : {}),
    ...(isHelp ? { helpTopic: helpTopic ?? "", ...(helpView ? { helpView } : {}) } : {}),
    ...options,
    ...(readOnlyRoots ? { readOnly: true } : {}),
    errors,
  };
}
