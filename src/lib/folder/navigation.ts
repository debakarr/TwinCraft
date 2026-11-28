/**
 * Pure path formatting, breadcrumbs, address-bar resolution, per-pane history,
 * and sync-navigation helpers for Folder Compare (#36).
 *
 * Security & confinement invariants:
 * - Never exposes raw `mem://` or `browser://` internal keys as display labels
 *   when a logical display name is available.
 * - Clamps relative/parent/`~` resolution to the pane's authorized provider root
 *   so `..` can never escape above the picked root or archive boundary.
 */
import { displayName } from "@/lib/fileStore";
import { isProviderPath, joinFsPath, parseFsPath } from "@/lib/fs/registry";
import type { FsPath } from "@/lib/fs/types";

export const DEFAULT_PANE_HISTORY_LIMIT = 50;

export interface BreadcrumbSegment {
  label: string;
  path: FsPath;
  isRoot: boolean;
  isCurrent: boolean;
}

export interface CollapsedBreadcrumbs {
  /** Leading root segment (always visible when non-empty). */
  first: BreadcrumbSegment | null;
  /** Middle segments hidden under the "…" dropdown when collapsed. */
  collapsed: BreadcrumbSegment[];
  /** Trailing visible segments (always includes the current/last segment). */
  tail: BreadcrumbSegment[];
}

export interface PaneNavHistory {
  entries: FsPath[];
  index: number;
}

export type AddressResolutionResult =
  | { ok: true; path: FsPath }
  | { ok: false; reason: string };

/**
 * Determine the authorized root boundary for a provider-qualified `FsPath`.
 * E.g.:
 * - `browser://d1/left/sub/a` -> `browser://d1/left`
 * - `desktop://r1/proj/src` -> `desktop://r1/proj`
 * - `input://i1/dir/sub` -> `input://i1/dir`
 * - `mem://d1/dir/sub` -> `mem://d1/dir`
 * - `snapshot://snap1/sub` -> `snapshot://snap1`
 * - `zip+browser://d1/a.zip!/sub` -> `zip+browser://d1/a.zip!`
 * - `memory://left/sub` -> `memory://left`
 */
export function getPaneRootPath(path: FsPath): FsPath {
  if (!path || !isProviderPath(path)) return path;
  const { providerId, inner } = parseFsPath(path);

  const archiveBang = inner.endsWith("!") ? inner.length - 1 : inner.lastIndexOf("!/");
  if (archiveBang > 0 && providerId.includes("+")) {
    return `${providerId}://${inner.slice(0, archiveBang + 1)}`;
  }

  const parts = inner ? inner.split("/").filter(Boolean) : [];
  if (parts.length === 0) return `${providerId}://`;

  if (
    providerId === "browser" ||
    providerId === "desktop" ||
    providerId === "input" ||
    providerId === "mem"
  ) {
    const rootParts = parts.length >= 2 ? parts.slice(0, 2) : parts.slice(0, 1);
    return `${providerId}://${rootParts.join("/")}`;
  }

  // `snapshot://<id>` or `memory://<authority>`
  return `${providerId}://${parts[0]}`;
}

/**
 * Return the human-facing logical display path without raw `mem://` or `browser://` prefixes.
 */
export function formatLogicalDisplayPath(path: FsPath): string {
  if (!path) return "";
  if (!isProviderPath(path)) return path;
  const { providerId, inner } = parseFsPath(path);
  if (providerId === "snapshot") {
    const parts = inner.split("/").filter(Boolean);
    return parts.length > 0 ? parts.join("/") : path;
  }
  if (providerId === "memory") {
    return inner;
  }
  return displayName(path);
}

/**
 * Return the relative subpath under `baseRoot` (defaults to `getPaneRootPath(path)`),
 * or `null` if `path` is not under `baseRoot`.
 */
export function getRelativeFromRoot(path: FsPath, baseRoot?: FsPath): string | null {
  if (!path || !isProviderPath(path)) return null;
  const root = baseRoot ? baseRoot : getPaneRootPath(path);
  if (!isProviderPath(root)) return null;

  const p = parseFsPath(path);
  const r = parseFsPath(root);
  if (p.providerId !== r.providerId) return null;

  if (p.inner === r.inner) return "";
  if (r.inner === "") return p.inner;
  if (p.inner.startsWith(r.inner + "/")) {
    return p.inner.slice(r.inner.length + 1);
  }
  return null;
}

/**
 * Return the parent directory `FsPath`, or `null` if `path` is already at `minRoot`.
 */
export function getParentFolderPath(path: FsPath, minRoot?: FsPath): FsPath | null {
  if (!path || !isProviderPath(path)) return null;
  const root = minRoot ?? getPaneRootPath(path);
  const rel = getRelativeFromRoot(path, root);
  if (!rel) return null;
  const parts = rel.split("/").filter(Boolean);
  if (parts.length <= 1) return root;
  return joinFsPath(root, ...parts.slice(0, -1));
}

/**
 * Parent folders of two compared items, for "Compare Parent Folders". Both must have
 * a parent inside their own authorized root: a file picked on its own has none, since
 * its root is the file itself, and navigation never leaves the root.
 */
export function getParentFolderPair(
  left: FsPath | undefined,
  right: FsPath | undefined
): { left: FsPath; right: FsPath } | null {
  if (!left || !right) return null;
  const l = getParentFolderPath(left);
  const r = getParentFolderPath(right);
  return l && r ? { left: l, right: r } : null;
}

/**
 * Build breadcrumb segments from `minRoot` (inclusive) down to `path`.
 */
export function buildBreadcrumbSegments(
  path: FsPath,
  minRoot?: FsPath
): BreadcrumbSegment[] {
  if (!path) return [];
  if (!isProviderPath(path)) {
    const parts = path.split("/").filter(Boolean);
    return parts.map((label, idx) => ({
      label,
      path: parts.slice(0, idx + 1).join("/"),
      isRoot: idx === 0,
      isCurrent: idx === parts.length - 1,
    }));
  }

  const root = minRoot ?? getPaneRootPath(path);
  const rootLabel = formatLogicalDisplayPath(root) || root;
  const rel = getRelativeFromRoot(path, root);
  if (rel === null) {
    return [
      {
        label: formatLogicalDisplayPath(path) || path,
        path,
        isRoot: true,
        isCurrent: true,
      },
    ];
  }

  const relParts = rel ? rel.split("/").filter(Boolean) : [];
  const segments: BreadcrumbSegment[] = [
    {
      label: rootLabel,
      path: root,
      isRoot: true,
      isCurrent: relParts.length === 0,
    },
  ];

  for (let i = 0; i < relParts.length; i++) {
    const segPath = joinFsPath(root, ...relParts.slice(0, i + 1));
    segments.push({
      label: relParts[i],
      path: segPath,
      isRoot: false,
      isCurrent: i === relParts.length - 1,
    });
  }
  return segments;
}

/**
 * Collapse long breadcrumb trails so the first and last segments remain visible
 * and middle segments move into a `"…"` dropdown menu.
 */
export function collapseBreadcrumbs(
  segments: readonly BreadcrumbSegment[],
  maxVisible = 4
): CollapsedBreadcrumbs {
  if (segments.length === 0) {
    return { first: null, collapsed: [], tail: [] };
  }
  const limit = Math.max(2, maxVisible);
  if (segments.length <= limit) {
    return {
      first: segments[0],
      collapsed: [],
      tail: segments.slice(1),
    };
  }
  const tailCount = Math.max(1, limit - 1);
  const splitIdx = segments.length - tailCount;
  return {
    first: segments[0],
    collapsed: segments.slice(1, splitIdx),
    tail: segments.slice(splitIdx),
  };
}

/**
 * Resolve user-entered address-bar text against `currentPath` and `minRoot`.
 * Accepts:
 * - Canonical provider URLs (e.g. `browser://d1/root/sub`)
 * - `~` or `~/sub` (resolved to `minRoot` / `<minRoot>/sub`)
 * - `/` or `/sub` (resolved to `minRoot` / `<minRoot>/sub`)
 * - `<rootDisplayName>/sub` (the logical path pre-filled in the address bar)
 * - Relative paths (`sub`, `./sub`, `../other`, `..`) clamped to `minRoot`
 */
export function resolveAddressInput(
  rawInput: string,
  currentPath: FsPath,
  minRoot?: FsPath
): AddressResolutionResult {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, reason: "Path cannot be empty." };
  }
  if (trimmed.includes("\0")) {
    return { ok: false, reason: "Path contains invalid NUL bytes." };
  }

  if (isProviderPath(trimmed)) {
    try {
      const parsed = parseFsPath(trimmed);
      return { ok: true, path: `${parsed.providerId}://${parsed.inner}` };
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : "Invalid path." };
    }
  }

  if (!currentPath || !isProviderPath(currentPath)) {
    return { ok: false, reason: "Select a folder first." };
  }

  const root = minRoot ?? getPaneRootPath(currentPath);
  const normalized = trimmed.replace(/\\/g, "/");

  // `~` or `~/...` -> authorized root
  if (normalized === "~" || normalized.startsWith("~/")) {
    const tail = normalized.slice(1).replace(/^\/+/, "");
    return { ok: true, path: tail ? joinFsPath(root, tail) : root };
  }

  // Leading `/` -> root-relative inside provider unless it looks like an unmounted OS path
  if (normalized.startsWith("/")) {
    const rootLabel = formatLogicalDisplayPath(root);
    const stripped = normalized.replace(/^\/+/, "");
    if (!stripped) return { ok: true, path: root };
    // Reject obvious unmounted host paths like `/Users/...` or `/etc/...` unless root actually matches
    if (stripped === rootLabel || stripped.startsWith(rootLabel + "/")) {
      const rest = stripped.slice(rootLabel.length).replace(/^\/+/, "");
      return { ok: true, path: rest ? joinFsPath(root, rest) : root };
    }
    return { ok: true, path: joinFsPath(root, stripped) };
  }

  // Windows drive path (not provider-authorized)
  if (/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    return {
      ok: false,
      reason: "Path is outside the authorized folder root. Use Browse to pick a new folder.",
    };
  }

  // Logical path starting with `<rootLabel>` or `<rootLabel>/...`
  const rootLabel = formatLogicalDisplayPath(root);
  if (rootLabel && (normalized === rootLabel || normalized.startsWith(rootLabel + "/"))) {
    const rest = normalized.slice(rootLabel.length).replace(/^\/+/, "");
    return { ok: true, path: rest ? joinFsPath(root, rest) : root };
  }

  // Relative path against `currentPath` (clamped at `root`)
  const curRel = getRelativeFromRoot(currentPath, root) ?? "";
  const stack = curRel ? curRel.split("/").filter(Boolean) : [];
  for (const seg of normalized.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return {
    ok: true,
    path: stack.length > 0 ? joinFsPath(root, ...stack) : root,
  };
}

export function createPaneHistory(
  initialPath?: FsPath,
  maxEntries = DEFAULT_PANE_HISTORY_LIMIT
): PaneNavHistory {
  if (!initialPath) return { entries: [], index: -1 };
  void maxEntries;
  return { entries: [initialPath], index: 0 };
}

export function pushPaneHistory(
  history: PaneNavHistory,
  nextPath: FsPath,
  maxEntries = DEFAULT_PANE_HISTORY_LIMIT
): PaneNavHistory {
  if (!nextPath) return history;
  const limit = Math.max(1, maxEntries);
  const current = history.index >= 0 ? history.entries[history.index] : undefined;
  if (current === nextPath) return history;

  const prefix = history.index >= 0 ? history.entries.slice(0, history.index + 1) : [];
  prefix.push(nextPath);
  const trimmed = prefix.length > limit ? prefix.slice(prefix.length - limit) : prefix;
  return {
    entries: trimmed,
    index: trimmed.length - 1,
  };
}

export function canGoBackPane(history: PaneNavHistory): boolean {
  return history.index > 0;
}

export function canGoForwardPane(history: PaneNavHistory): boolean {
  return history.index >= 0 && history.index < history.entries.length - 1;
}

export function goBackPane(history: PaneNavHistory): { history: PaneNavHistory; path: FsPath | null } {
  if (!canGoBackPane(history)) return { history, path: null };
  const nextIndex = history.index - 1;
  return {
    history: { ...history, index: nextIndex },
    path: history.entries[nextIndex] ?? null,
  };
}

export function goForwardPane(
  history: PaneNavHistory
): { history: PaneNavHistory; path: FsPath | null } {
  if (!canGoForwardPane(history)) return { history, path: null };
  const nextIndex = history.index + 1;
  return {
    history: { ...history, index: nextIndex },
    path: history.entries[nextIndex] ?? null,
  };
}

export function sanitizePaneHistory(raw: unknown, maxEntries = DEFAULT_PANE_HISTORY_LIMIT): PaneNavHistory {
  if (!raw || typeof raw !== "object") return { entries: [], index: -1 };
  const obj = raw as { entries?: unknown; index?: unknown };
  const entries = Array.isArray(obj.entries)
    ? obj.entries.filter((p): p is string => typeof p === "string" && p.length > 0).slice(-maxEntries)
    : [];
  if (entries.length === 0) return { entries: [], index: -1 };
  const rawIdx = typeof obj.index === "number" && Number.isFinite(obj.index) ? Math.trunc(obj.index) : entries.length - 1;
  return {
    entries,
    index: Math.max(0, Math.min(entries.length - 1, rawIdx)),
  };
}

/**
 * Compute the counterpart path on `targetBaseRoot` mirroring `sourcePath`'s relative
 * position under `sourceBaseRoot`.
 */
export function computeSyncedCounterpartPath(
  sourcePath: FsPath,
  sourceBaseRoot: FsPath,
  targetBaseRoot: FsPath
): FsPath | null {
  const rel = getRelativeFromRoot(sourcePath, sourceBaseRoot);
  if (rel === null) return null;
  return rel ? joinFsPath(targetBaseRoot, rel) : targetBaseRoot;
}
