/**
 * Patch path resolution and validation (issue #14).
 *
 * Rules (security boundary, enforced before any filesystem access):
 * - NUL bytes, absolute paths (`/x`, `\x`, `C:\x`, UNC) and any `..` segment are refused.
 * - `a/` / `b/` style prefixes are removed with "strip components" (0-3).
 * - The result is always a normalized, relative, `/`-separated path under the target root.
 */
import type { PatchSet } from "./parse";

export type ResolvedPatchPath = { ok: true; path: string } | { ok: false; reason: string };

export const MAX_STRIP = 3;

export function resolvePatchPath(raw: string | null, strip: number): ResolvedPatchPath {
  if (raw === null || raw === "") return { ok: false, reason: "Patch entry has no path." };
  if (raw.includes("\0")) return { ok: false, reason: "Path contains a NUL byte." };
  const unified = raw.replace(/\\/g, "/");
  if (unified.startsWith("/") || /^[A-Za-z]:/.test(unified)) {
    return { ok: false, reason: `Absolute path refused: "${raw}".` };
  }
  const segs = unified.split("/").filter((s) => s !== "" && s !== ".");
  if (segs.includes("..")) return { ok: false, reason: `Path traversal refused: "${raw}".` };
  const count = Math.min(Math.max(0, Math.trunc(strip) || 0), MAX_STRIP);
  if (segs.length <= count) {
    return { ok: false, reason: `Path "${raw}" has too few components to strip ${count}.` };
  }
  const rest = segs.slice(count);
  if (rest.some((s) => /^[A-Za-z]:/.test(s))) {
    return { ok: false, reason: `Drive-letter path refused: "${raw}".` };
  }
  return { ok: true, path: rest.join("/") };
}

/** 1 when every path carries a git-style `a/` / `b/` prefix, else 0. */
export function defaultStrip(set: PatchSet): number {
  let seen = false;
  for (const f of set.files) {
    if (f.oldPath !== null) {
      seen = true;
      if (!/^a\//.test(f.oldPath)) return 0;
    }
    if (f.newPath !== null) {
      seen = true;
      if (!/^b\//.test(f.newPath)) return 0;
    }
  }
  return seen ? 1 : 0;
}

/** Parent directories of a relative path, shallowest first (`a/b/c.txt` -> `a`, `a/b`). */
export function ancestorsOf(rel: string): string[] {
  const parts = rel.split("/");
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join("/"));
  return out;
}
