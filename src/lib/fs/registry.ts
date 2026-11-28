/**
 * Provider registry and canonical `FsPath` URL parsing / joining / clamping.
 *
 * Path format examples:
 *   browser://<opaque-root-id>/relative/path
 *   desktop://<opaque-root-id>/relative/path
 *   input://<opaque-root-id>/relative/path
 *   zip+browser://<opaque-root-id>/bundle.zip!/src/index.ts
 *   snapshot://<id>/path
 *   memory://test/root/file.txt
 *   mem://d1/folder/file.txt
 */
import { FsError } from "./errors";
import type {
  FileSystemProvider,
  FsPath,
  ParsedFsPath,
  ProviderRegistry,
  ResolvedFsPath,
} from "./types";

const SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/;

/** True when `raw` starts with a `<scheme>://` provider prefix. */
export function isProviderPath(raw: string): boolean {
  return typeof raw === "string" && SCHEME_RE.test(raw);
}

/**
 * Normalize an inner provider path:
 * - Rejects NUL bytes (`\0`).
 * - Converts backslashes to `/`.
 * - Resolves `.` and `..`, clamping `..` at the root boundary so traversal
 *   never escapes above root.
 */
export function normalizeInnerPath(raw: string): string {
  if (raw.includes("\0")) {
    throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: raw });
  }
  const normalized = raw.replace(/\\/g, "/");
  const stack: string[] = [];
  for (const seg of normalized.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length > 0) stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack.join("/");
}

/**
 * Normalize relative segments below a fixed root prefix, clamping `..` so it
 * can never pop past `rootSegments`.
 */
function normalizeBelowRoot(rootSegments: string[], extraSegments: string[]): string[] {
  const rel: string[] = [];
  for (const raw of extraSegments) {
    if (raw.includes("\0")) {
      throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: raw });
    }
    const clean = raw.replace(/\\/g, "/");
    for (const seg of clean.split("/")) {
      if (!seg || seg === ".") continue;
      if (seg === "..") {
        if (rel.length > 0) rel.pop();
        continue;
      }
      rel.push(seg);
    }
  }
  return [...rootSegments, ...rel];
}

/** Parse an `FsPath` into `{ providerId, inner }`. */
export function parseFsPath(raw: FsPath): ParsedFsPath {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new FsError("ENOENT", "Empty filesystem path.", { path: raw });
  }
  if (raw.includes("\0")) {
    throw new FsError("EACCES", "Path must not contain NUL bytes.", { path: raw });
  }
  const m = SCHEME_RE.exec(raw);
  if (!m) {
    throw new FsError("ENOENT", `Invalid provider-qualified path "${raw}".`, { path: raw });
  }
  const providerId = m[1].toLowerCase();
  const inner = normalizeInnerPath(m[2]);
  return { providerId, inner };
}

/**
 * Construct a canonical `FsPath` from a provider/scheme and path segments.
 * Clamps `..` at the provider root (never escapes above root).
 */
export function buildFsPath(providerId: string, ...segments: string[]): FsPath {
  if (!providerId || !/^[a-zA-Z][a-zA-Z0-9+.-]*$/.test(providerId)) {
    throw new FsError("EPERM", `Invalid provider ID "${providerId}".`);
  }
  const inner = normalizeInnerPath(segments.join("/"));
  return `${providerId.toLowerCase()}://${inner}`;
}

/**
 * Join relative segments onto an existing `FsPath`, clamping `..` to the base
 * root authority (or outermost `!` archive boundary) so callers cannot escape
 * across sibling opaque roots or outside an archive virtual root.
 */
export function joinFsPath(base: FsPath, ...segments: string[]): FsPath {
  const { providerId, inner } = parseFsPath(base);
  if (segments.length === 0) {
    return `${providerId}://${inner}`;
  }

  // Clamp `..` at the outermost archive `!` virtual root boundary when present.
  const archiveBang = inner.endsWith("!") ? inner.length - 1 : inner.lastIndexOf("!/");
  if (archiveBang > 0 && providerId.includes("+")) {
    const archivePrefix = inner.slice(0, archiveBang + 1);
    const entryTail = inner.slice(archiveBang + 1).replace(/^\/+/, "");
    const joinedTail = normalizeInnerPath(
      [...(entryTail ? [entryTail] : []), ...segments].join("/")
    );
    return joinedTail ? `${providerId}://${archivePrefix}/${joinedTail}` : `${providerId}://${archivePrefix}`;
  }

  const baseParts = inner ? inner.split("/") : [];

  // Clamp `..` against the opaque root authority for root-scoped providers
  // (`browser`, `desktop`, `input`, `mem`, `node`, `snapshot`), or the full provider root otherwise.
  const isAuthorityScoped =
    providerId === "browser" ||
    providerId === "desktop" ||
    providerId === "input" ||
    providerId === "mem" ||
    providerId === "node" ||
    providerId === "snapshot";

  if (isAuthorityScoped && baseParts.length >= 1) {
    const authority =
      (providerId === "mem" || providerId === "node") && baseParts.length >= 2
        ? baseParts.slice(0, 2)
        : baseParts.slice(0, 1);
    const tail = baseParts.slice(authority.length);
    const joined = normalizeBelowRoot(authority, [...tail, ...segments]);
    return `${providerId}://${joined.join("/")}`;
  }

  const combined = normalizeInnerPath([...baseParts, ...segments].join("/"));
  return `${providerId}://${combined}`;
}

/** Return the parent `FsPath` of `path` (clamped at its root or archive `!` boundary). */
export function parentFsPath(path: FsPath): FsPath {
  const { providerId, inner } = parseFsPath(path);
  const archiveBang = inner.endsWith("!") ? inner.length - 1 : inner.lastIndexOf("!/");
  if (archiveBang > 0 && providerId.includes("+")) {
    const archivePrefix = inner.slice(0, archiveBang + 1);
    const entryTail = inner.slice(archiveBang + 1).replace(/^\/+/, "");
    if (!entryTail) {
      return `${providerId}://${archivePrefix}`;
    }
    const tailParts = entryTail.split("/").filter(Boolean);
    if (tailParts.length <= 1) {
      return `${providerId}://${archivePrefix}`;
    }
    return `${providerId}://${archivePrefix}/${tailParts.slice(0, -1).join("/")}`;
  }

  const parts = inner ? inner.split("/") : [];
  const minDepth =
    providerId === "mem" || providerId === "node"
      ? 2
      : providerId === "browser" ||
          providerId === "desktop" ||
          providerId === "input" ||
          providerId === "snapshot"
        ? 1
        : 0;
  if (parts.length <= minDepth) {
    return `${providerId}://${parts.join("/")}`;
  }
  return `${providerId}://${parts.slice(0, -1).join("/")}`;
}

/** Return the final segment (basename) of an `FsPath`, or `""` for an empty root. */
export function basenameFsPath(path: FsPath): string {
  const { inner } = parseFsPath(path);
  if (!inner) return "";
  const idx = inner.lastIndexOf("/");
  return idx >= 0 ? inner.slice(idx + 1) : inner;
}

/** Default in-memory `ProviderRegistry` implementation. */
export class DefaultProviderRegistry implements ProviderRegistry {
  private readonly byId = new Map<string, FileSystemProvider>();
  private readonly byScheme = new Map<string, FileSystemProvider>();

  register(provider: FileSystemProvider): void {
    const id = provider.id.toLowerCase();
    const scheme = provider.scheme.toLowerCase();
    this.byId.set(id, provider);
    this.byScheme.set(scheme, provider);
  }

  unregister(id: string): boolean {
    const key = id.toLowerCase();
    const existing = this.byId.get(key);
    if (!existing) return false;
    this.byId.delete(key);
    if (this.byScheme.get(existing.scheme.toLowerCase()) === existing) {
      this.byScheme.delete(existing.scheme.toLowerCase());
    }
    return true;
  }

  get(id: string): FileSystemProvider | undefined {
    const key = id.toLowerCase();
    const direct = this.byId.get(key) ?? this.byScheme.get(key);
    if (direct) return direct;
    // Support compound archive/wrapper schemes like `zip+browser` -> `zip`.
    const plus = key.indexOf("+");
    if (plus > 0) {
      const primary = key.slice(0, plus);
      return this.byId.get(primary) ?? this.byScheme.get(primary);
    }
    return undefined;
  }

  list(): FileSystemProvider[] {
    return [...this.byId.values()];
  }

  parse(path: FsPath): ParsedFsPath {
    return parseFsPath(path);
  }

  join(providerId: string, ...segments: string[]): FsPath {
    const provider = this.get(providerId);
    const scheme = provider ? provider.scheme : providerId;
    return buildFsPath(scheme, ...segments);
  }

  resolve(path: FsPath): ResolvedFsPath {
    const { providerId, inner } = parseFsPath(path);
    const provider = this.get(providerId);
    if (!provider) {
      throw new FsError("ENOENT", `No filesystem provider registered for "${providerId}://".`, {
        path,
      });
    }
    return {
      provider,
      path: `${providerId}://${inner}`,
    };
  }
}

/** Shared singleton registry used by TwinCraft's comparison engines and views. */
export const fsRegistry = new DefaultProviderRegistry();
