/**
 * Public entrypoint for TwinCraft's filesystem provider layer (`@/lib/fs`).
 *
 * Registers the default providers (`browser`, `input`, `desktop`, `mem`) into
 * the shared `fsRegistry` and exports provider-agnostic convenience helpers.
 */
import { registerManagedProviderLifecycle } from "@/lib/fileStore";
import { registerSnapshotProvider, snapshotFsProvider } from "@/lib/snapshot/provider";
import { registerArchiveProviders } from "./archive";
import { BrowserFsProvider } from "./browserProvider";
import { DesktopFsProvider } from "./desktopProvider";
import { InputSnapshotProvider } from "./inputSnapshotProvider";
import { MemCompatProvider } from "./memCompatProvider";
import { fsRegistry, isProviderPath, joinFsPath } from "./registry";
import { readStreamBytes, readStreamText } from "./streams";
import type {
  FsDirEntry,
  FsPath,
  FsStat,
  ListOptions,
  ProviderRegistry,
  ReadOptions,
  StatOptions,
  WriteOptions,
} from "./types";

export * from "./types";
export * from "./errors";
export * from "./registry";
export * from "./streams";
export * from "./archive";
export { MemoryProvider, type MemoryFaultOp, type MemoryFaultRule, type MemoryProviderOptions, type VirtualFileSpec } from "./memoryProvider";
export { BrowserFsProvider } from "./browserProvider";
export { InputSnapshotProvider } from "./inputSnapshotProvider";
export { DesktopFsProvider, getWindowDesktopBridge } from "./desktopProvider";
export { MemCompatProvider } from "./memCompatProvider";

/** Shared default provider instances registered in `fsRegistry`. */
export const browserFsProvider = new BrowserFsProvider();
export const inputSnapshotProvider = new InputSnapshotProvider();
export const desktopFsProvider = new DesktopFsProvider();
export const memCompatProvider = new MemCompatProvider();

/** Register (or re-register) the built-in providers on `registry`. */
export function registerDefaultProviders(registry: ProviderRegistry = fsRegistry): void {
  registry.register(browserFsProvider);
  registry.register(inputSnapshotProvider);
  registry.register(desktopFsProvider);
  registry.register(memCompatProvider);
  registerArchiveProviders(registry);
  registerSnapshotProvider(registry);
}

// Seed default singleton registry and wire fileStore lifecycle hooks on module load.
registerDefaultProviders(fsRegistry);

registerManagedProviderLifecycle({
  scheme: "browser",
  isAlive: (p) => browserFsProvider.isAlive(p),
  rehydrate: () => browserFsProvider.rehydrate(),
  prune: (ids) => browserFsProvider.prune(ids),
  resetForTests: () => browserFsProvider.resetForTests(),
});

registerManagedProviderLifecycle({
  scheme: "input",
  isAlive: (p) => inputSnapshotProvider.isAlive(p),
  rehydrate: () => inputSnapshotProvider.rehydrate(),
  prune: (ids) => inputSnapshotProvider.prune(ids),
  resetForTests: () => inputSnapshotProvider.resetForTests(),
});

registerManagedProviderLifecycle({
  scheme: "desktop",
  isAlive: (p) => desktopFsProvider.isAlive(p),
  resetForTests: () => desktopFsProvider.resetForTests(),
});

registerManagedProviderLifecycle({
  scheme: "snapshot",
  isAlive: (p) => snapshotFsProvider.isAlive(p),
  resetForTests: () => snapshotFsProvider.resetForTests(),
});

/** Inspect metadata for any `FsPath` through `registry`. */
export async function statPath(
  path: FsPath,
  opts?: StatOptions,
  registry: ProviderRegistry = fsRegistry
): Promise<FsStat> {
  const { provider, path: canonical } = registry.resolve(path);
  return provider.stat(canonical, opts);
}

/** List direct children of a directory `FsPath` through `registry`. */
export async function listPath(
  path: FsPath,
  opts?: ListOptions,
  registry: ProviderRegistry = fsRegistry
): Promise<FsDirEntry[]> {
  const { provider, path: canonical } = registry.resolve(path);
  return provider.list(canonical, opts);
}

/** Open a readable byte stream for `path` through `registry`. */
export async function readPathStream(
  path: FsPath,
  opts?: ReadOptions,
  registry: ProviderRegistry = fsRegistry
): Promise<ReadableStream<Uint8Array>> {
  const { provider, path: canonical } = registry.resolve(path);
  return provider.read(canonical, opts);
}

/** Read bytes (full or bounded prefix) from `path` through `registry`. */
export async function readPathBytes(
  path: FsPath,
  opts?: ReadOptions & { maxBytes?: number },
  registry: ProviderRegistry = fsRegistry
): Promise<Uint8Array> {
  const stream = await readPathStream(path, opts, registry);
  return readStreamBytes(stream, { maxBytes: opts?.maxBytes ?? opts?.length, signal: opts?.signal });
}

/** Read leading sample bytes (default 8 KiB) for format/binary detection. */
export async function readPathSample(
  path: FsPath,
  maxBytes = 8192,
  opts?: { signal?: AbortSignal },
  registry: ProviderRegistry = fsRegistry
): Promise<Uint8Array> {
  return readPathBytes(path, { offset: 0, length: maxBytes, maxBytes, signal: opts?.signal }, registry);
}

/** Read UTF-8 text (stripping leading BOM) from `path` through `registry`. */
export async function readPathText(
  path: FsPath,
  opts?: { signal?: AbortSignal },
  registry: ProviderRegistry = fsRegistry
): Promise<string> {
  const stream = await readPathStream(path, { signal: opts?.signal }, registry);
  return readStreamText(stream, { signal: opts?.signal });
}

/** Write bytes or a stream to `path` through `registry`. */
export async function writePath(
  path: FsPath,
  data: ReadableStream<Uint8Array> | Uint8Array,
  opts?: WriteOptions,
  registry: ProviderRegistry = fsRegistry
): Promise<void> {
  const { provider, path: canonical } = registry.resolve(path);
  if (!provider.write || !provider.capabilities.has("write")) {
    throw new Error(`Provider "${provider.label}" does not support writing.`);
  }
  await provider.write(canonical, data, opts);
}

/**
 * Resolve any provider `FsPath` to a `Blob` (zero-copy `File` for browser,
 * input, and legacy `mem://` providers; streamed bytes for others).
 */
export async function resolvePathToBlob(
  path: FsPath,
  opts?: { signal?: AbortSignal },
  registry: ProviderRegistry = fsRegistry
): Promise<{ blob: Blob; name: string; size: number; mtimeMs: number }> {
  const { provider, path: canonical } = registry.resolve(path);
  if (
    provider instanceof BrowserFsProvider ||
    provider instanceof InputSnapshotProvider ||
    provider instanceof MemCompatProvider
  ) {
    const file = await provider.getFileBlob(canonical, opts?.signal);
    return {
      blob: file,
      name: file.name,
      size: file.size,
      mtimeMs: file.lastModified ?? 0,
    };
  }
  const st = await provider.stat(canonical, { followSymlinks: true, signal: opts?.signal });
  if (st.kind === "dir") {
    throw new Error(`"${st.name}" is a folder, not a file`);
  }
  const bytes = await readStreamBytes(await provider.read(canonical, { signal: opts?.signal }), {
    signal: opts?.signal,
  });
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return {
    blob: new Blob([copy]),
    name: st.name,
    size: st.size,
    mtimeMs: st.mtimeMs,
  };
}

/**
 * Synchronous capability + root writability check for UI enablement
 * (e.g. `canWrite()` in Folder Compare).
 */
export function isPathWritable(path: FsPath, registry: ProviderRegistry = fsRegistry): boolean {
  if (!path || !isProviderPath(path)) return false;
  try {
    const { provider, path: canonical } = registry.resolve(path);
    if (!provider.write || !provider.capabilities.has("write")) return false;
    if (provider instanceof BrowserFsProvider) return provider.isWritable(canonical);
    if (provider instanceof MemCompatProvider) return provider.isWritable(canonical);
    if (provider instanceof DesktopFsProvider) return provider.isAlive(canonical);
    return true;
  } catch {
    return false;
  }
}

export { joinFsPath };
