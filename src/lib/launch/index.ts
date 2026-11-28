/**
 * Routes OS launch requests (argv, Finder open, `twincraft://`, drag and drop)
 * to a view (#28). The main process has already validated every path; this
 * module only decides what to open. It never reads files itself.
 */
import {
  buildSessionFromRequest,
  pathToInputRef,
  type CompareMode,
  type CompareRequest,
} from "@/lib/compare";
import type { FsPath } from "@/lib/fs";
import { createSession, makeSessionInput, type SessionDescriptor, type ViewKind } from "@/lib/views";

/** Renderer-facing payload from `window.twincraftDesktop.launch` (opaque root ids only). */
export interface LaunchPayload {
  source: "argv" | "open-file" | "url" | "drop";
  inputs: Array<{ rootId: string; name: string; kind: "file" | "dir" }>;
  sessionId?: string;
  /** Set (possibly empty) for `twincraft://help` links. */
  helpTopic?: string;
  helpView?: string;
  view?: string;
  formatId?: string;
  readOnly?: boolean;
  errors: string[];
}

export interface LaunchInput {
  path: FsPath;
  name: string;
  kind: "file" | "folder";
}

export type LaunchKind = "open" | "compare" | "merge" | "patch" | "session" | "help" | "none";

export interface LaunchRequest {
  kind: LaunchKind;
  source: LaunchPayload["source"];
  inputs: LaunchInput[];
  view?: ViewKind;
  formatId?: string;
  readOnly: boolean;
  sessionId?: string;
  helpTopic?: string;
  helpView?: string;
  errors: string[];
}

export interface LaunchDeps {
  openTab: (descriptor: SessionDescriptor) => void;
  openCompareDialog: (prefill: Partial<CompareRequest>) => void;
  openSavedSession: (sessionId: string) => unknown;
  /** Open the Help Center. `topicId`/`view` are resolved by the viewer, which falls back to its index. */
  openHelp: (topicId: string | null, view: string | null) => void;
  /** Called with a human-readable problem; the app stays usable. */
  report: (message: string) => void;
}

const PATCH_EXT_RE = /\.(diff|patch)$/i;

/** Convert a main-process payload; `registerPick` maps a root id to an `FsPath`. */
export function toLaunchRequest(
  payload: LaunchPayload,
  registerPick: (pick: { rootId: string; name: string; kind: "file" | "dir" }) => FsPath
): LaunchRequest {
  const inputs: LaunchInput[] = payload.inputs.map((i) => ({
    path: registerPick(i),
    name: i.name,
    kind: i.kind === "dir" ? "folder" : "file",
  }));

  let kind: LaunchKind = "none";
  if (payload.sessionId) kind = "session";
  else if (payload.helpTopic !== undefined) kind = "help";
  else if (inputs.length === 1) {
    kind = inputs[0].kind === "file" && PATCH_EXT_RE.test(inputs[0].name) ? "patch" : "open";
  } else if (inputs.length === 2) kind = "compare";
  else if (inputs.length >= 3) kind = "merge";

  return {
    kind,
    source: payload.source,
    inputs,
    ...(payload.view ? { view: payload.view as ViewKind } : {}),
    ...(payload.formatId ? { formatId: payload.formatId } : {}),
    readOnly: Boolean(payload.readOnly),
    ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
    ...(payload.helpTopic !== undefined
      ? { helpTopic: payload.helpTopic, ...(payload.helpView ? { helpView: payload.helpView } : {}) }
      : {}),
    errors: payload.errors,
  };
}

function withReadOnly(desc: SessionDescriptor, req: LaunchRequest): SessionDescriptor {
  return req.readOnly ? { ...desc, readOnly: true } : desc;
}

/**
 * Open the requested view. Links (`source: "url"`) never open directly: they
 * show the launcher prefilled so the user sees the paths before anything is read.
 */
export function routeLaunch(req: LaunchRequest, deps: LaunchDeps): void {
  for (const message of req.errors) deps.report(message);
  if (req.kind === "none") return;

  if (req.kind === "help") {
    deps.openHelp(req.helpTopic || null, req.helpView ?? null);
    return;
  }

  if (req.kind === "session") {
    if (req.sessionId && !deps.openSavedSession(req.sessionId)) {
      deps.report("The linked session was not found.");
    }
    return;
  }

  const [first, second, third, fourth] = req.inputs;

  if (req.kind === "patch" && req.source !== "url") {
    deps.openTab(
      withReadOnly(
        createSession({ left: makeSessionInput("left", first.path, first.name, "file") }, { view: "patch" }),
        req
      )
    );
    return;
  }

  if (req.kind === "open" || req.kind === "patch") {
    deps.openCompareDialog({
      mode: first.kind === "folder" ? "folders" : "files",
      left: pathToInputRef(first.path, first.name),
      right: null,
      ...(req.formatId ? { formatId: req.formatId } : {}),
    });
    return;
  }

  if (req.kind === "compare") {
    if (first.kind !== second.kind) {
      deps.report("Cannot compare a folder with a file. Pick two files or two folders.");
      deps.openCompareDialog({
        mode: first.kind === "folder" ? "folders" : "files",
        left: pathToInputRef(first.path, first.name),
        right: null,
      });
      return;
    }
    const mode: CompareMode = first.kind === "folder" ? "folders" : "files";
    const request: CompareRequest = {
      mode,
      left: pathToInputRef(first.path, first.name),
      right: pathToInputRef(second.path, second.name),
      ...(req.formatId ? { formatId: req.formatId } : {}),
      ...(req.view ? { viewOverride: req.view } : {}),
    };
    if (req.source === "url") {
      deps.openCompareDialog(request);
      return;
    }
    deps.openTab(withReadOnly(buildSessionFromRequest(request), req));
    return;
  }

  // merge: left, base, right [, output]
  if (![first, second, third].every((i) => i.kind === "file")) {
    deps.report("Merge needs three files.");
    return;
  }
  const request: CompareRequest = {
    mode: "merge",
    left: pathToInputRef(first.path, first.name),
    base: pathToInputRef(second.path, second.name),
    right: pathToInputRef(third.path, third.name),
    ...(req.formatId ? { formatId: req.formatId } : {}),
  };
  if (req.source === "url") {
    deps.openCompareDialog(request);
    return;
  }
  const desc = buildSessionFromRequest(request);
  if (fourth && fourth.kind === "file") {
    desc.inputs.output = makeSessionInput("output", fourth.path, fourth.name, "file");
  }
  deps.openTab(withReadOnly(desc, req));
}
