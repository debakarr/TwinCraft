/**
 * Stable filesystem provider contract for TwinCraft (issue #15).
 *
 * This module is the foundational I/O boundary shared by Folder Compare,
 * Text Compare, Merge, Archives (#16), Encoding/Extraction (#17), Folder
 * Criteria/Operations/Sync/Snapshots (#18-#24), and the CLI (#26).
 *
 * Design invariants:
 * - Paths (`FsPath`) are canonical, provider-qualified URLs (e.g.
 *   `browser://<rootId>/rel/path`, `desktop://<rootId>/rel/path`,
 *   `memory://root/file.txt`, `zip+browser://<rootId>/a.zip!/inner.txt`).
 * - Callers never concatenate paths manually; use `registry.join()` or
 *   `joinFsPath()`.
 * - Providers own authorization and root confinement. No provider may expose
 *   a raw native filesystem path to the renderer.
 * - Large file reads and writes stream via Web `ReadableStream<Uint8Array>`
 *   with cancellation via `AbortSignal`.
 */

/** Canonical, provider-qualified path URL (e.g. `browser://<rootId>/src/index.ts`). */
export type FsPath = string;

/** Capabilities a `FileSystemProvider` may advertise. */
export type FsCapability =
  | "read"
  | "write"
  | "list"
  | "stat"
  | "mkdir"
  | "remove"
  | "move"
  | "copy"
  | "chmod"
  | "utimes"
  | "trash"
  | "statfs"
  | "symlink"
  | "watch"
  | "random-access";

/** Free-space summary returned by `FileSystemProvider.statfs()`. */
export interface FsStatFs {
  availableBytes: number;
  totalBytes?: number;
}

/** Entry classification returned by `stat` and `list`. */
export type FsEntryKind = "file" | "dir" | "symlink" | "other";

/** Detailed metadata for a single filesystem entry. */
export interface FsStat {
  /** Canonical provider-qualified path of this entry. */
  path: FsPath;
  /** Basename of the entry (or root display label for a provider root). */
  name: string;
  /** Entry kind. */
  kind: FsEntryKind;
  /** Byte length (0 for directories). */
  size: number;
  /** Last modification time in milliseconds since Unix epoch. */
  mtimeMs: number;
  /** Creation / metadata-change time in milliseconds since Unix epoch, if available. */
  ctimeMs?: number;
  /** Unix permission/mode bits (e.g. `0o644`), if available. */
  mode?: number;
  /** Owner user ID (POSIX), if available. */
  uid?: number;
  /** Owner group ID (POSIX), if available. */
  gid?: number;
  /** Windows `FILE_ATTRIBUTE_*` bitmask, if available. */
  attrs?: number;
  /** Symlink target when `kind === "symlink"`.
   * Providers must never expose raw host paths outside an authorized root.
   */
  linkTarget?: FsPath;
  /** Optional precomputed unsigned 32-bit CRC-32 checksum (e.g. from folder snapshots). */
  crc32?: number;
  /** Whether the entry is readable through this provider. */
  readable: boolean;
  /** Whether the entry is writable through this provider. */
  writable: boolean;
}

/** Directory listing entry returned by `list()`. */
export interface FsDirEntry {
  /** Entry basename within the listed directory. */
  name: string;
  /** Canonical provider-qualified path of the entry. */
  path: FsPath;
  /** Entry kind. */
  kind: FsEntryKind;
  /** Byte length when cheaply available during listing. */
  size?: number;
  /** Last modification time in milliseconds when cheaply available during listing. */
  mtimeMs?: number;
  /** Unix permission/mode bits when available. */
  mode?: number;
  /** Owner user ID (POSIX) when available. */
  uid?: number;
  /** Owner group ID (POSIX) when available. */
  gid?: number;
  /** Windows `FILE_ATTRIBUTE_*` bitmask when available. */
  attrs?: number;
  /** Symlink target when `kind === "symlink"` and confined to the root. */
  linkTarget?: FsPath;
  /** Optional precomputed unsigned 32-bit CRC-32 checksum (e.g. from folder snapshots). */
  crc32?: number;
}

/** Options for `FileSystemProvider.stat()`. */
export interface StatOptions {
  /**
   * Whether to follow a terminal symlink (default `false` so symlinks are
   * explicitly visible to callers unless they opt in).
   */
  followSymlinks?: boolean;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Options for `FileSystemProvider.list()`. */
export interface ListOptions {
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Options for `FileSystemProvider.read()`. */
export interface ReadOptions {
  /** Byte offset to start reading from (default `0`). */
  offset?: number;
  /** Maximum number of bytes to read (default: until EOF). */
  length?: number;
  /** Optional cancellation signal; aborting cancels the returned stream. */
  signal?: AbortSignal;
}

/** Options for `FileSystemProvider.write()`. */
export interface WriteOptions {
  /** Optional cancellation signal; aborting must leave no partial target. */
  signal?: AbortSignal;
  /** Optional Unix permission mode when creating a file. */
  mode?: number;
}

/** Options for `FileSystemProvider.mkdir()`. */
export interface MkdirOptions {
  /** Create missing ancestor directories without failing if the target exists. */
  recursive?: boolean;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Options for `FileSystemProvider.remove()`. */
export interface RemoveOptions {
  /** Recursively remove directories and their contents. */
  recursive?: boolean;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Options for `FileSystemProvider.move()` and `FileSystemProvider.copy()`. */
export interface MoveCopyOptions {
  /** Overwrite an existing destination entry (default `false`). */
  overwrite?: boolean;
  /** Optional cancellation signal. */
  signal?: AbortSignal;
}

/** Change notification emitted by `FileSystemProvider.watch()`. */
export interface FsChangeEvent {
  kind: "create" | "modify" | "delete" | "rename";
  path: FsPath;
  oldPath?: FsPath;
}

/**
 * Unified filesystem provider interface.
 *
 * Every backend (browser FSAA, `<input>` snapshot, Electron desktop, in-memory,
 * archives, snapshots, remote) implements this contract.
 */
export interface FileSystemProvider {
  /** Stable provider identifier, e.g. `"browser"`, `"desktop"`, `"zip"`, `"memory"`. */
  readonly id: string;
  /** Human-readable provider label for UI/diagnostics. */
  readonly label: string;
  /** URL scheme used in `FsPath` (without `://`), e.g. `"browser"`, `"desktop"`. */
  readonly scheme: string;
  /** Advertised capability set. Optional methods must match these flags. */
  readonly capabilities: ReadonlySet<FsCapability>;

  /** Inspect metadata for a single entry. */
  stat(path: FsPath, opts?: StatOptions): Promise<FsStat>;
  /** List direct children of a directory (including empty subdirectories). */
  list(path: FsPath, opts?: ListOptions): Promise<FsDirEntry[]>;
  /** Open a readable byte stream for a file. */
  read(path: FsPath, opts?: ReadOptions): Promise<ReadableStream<Uint8Array>>;

  /** Write a byte stream or buffer to a file (atomically where supported). */
  write?(
    path: FsPath,
    data: ReadableStream<Uint8Array> | Uint8Array,
    opts?: WriteOptions
  ): Promise<void>;
  /** Create a directory. */
  mkdir?(path: FsPath, opts?: MkdirOptions): Promise<void>;
  /** Delete a file, symlink, or directory. */
  remove?(path: FsPath, opts?: RemoveOptions): Promise<void>;
  /** Move or rename an entry within this provider. */
  move?(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void>;
  /** Copy an entry within this provider. */
  copy?(from: FsPath, to: FsPath, opts?: MoveCopyOptions): Promise<void>;
  /** Update Unix permission bits on an entry. */
  chmod?(path: FsPath, mode: number): Promise<void>;
  /** Update modification timestamp (in ms since Unix epoch) on an entry. */
  utimes?(path: FsPath, mtimeMs: number, opts?: { signal?: AbortSignal }): Promise<void>;
  /** Move an entry to the OS recycle bin / trash when supported. */
  trash?(path: FsPath, opts?: { signal?: AbortSignal }): Promise<void>;
  /** Query free disk space for the volume containing `path`, when supported. */
  statfs?(path: FsPath, opts?: { signal?: AbortSignal }): Promise<FsStatFs>;
  /** Watch a path for changes; returns an unsubscribe callback. */
  watch?(path: FsPath, cb: (event: FsChangeEvent) => void): () => void;
}

/** Result of parsing a canonical `FsPath` into its provider and inner path. */
export interface ParsedFsPath {
  /** Provider ID / URL scheme (e.g. `"browser"`, `"zip+browser"`, `"memory"`). */
  providerId: string;
  /** Normalized inner path after `<scheme>://` (no leading/trailing slashes). */
  inner: string;
}

/** Result of resolving an `FsPath` against a `ProviderRegistry`. */
export interface ResolvedFsPath {
  provider: FileSystemProvider;
  /** Canonical, normalized `FsPath` suitable for passing directly to `provider.*`. */
  path: FsPath;
}

/** Registry mapping `FsPath` URLs to their backing `FileSystemProvider`. */
export interface ProviderRegistry {
  /** Register or replace a provider by its `id` and `scheme`. */
  register(provider: FileSystemProvider): void;
  /** Remove a provider by ID (optional, primarily for tests/teardown). */
  unregister?(id: string): boolean;
  /** Look up a provider by `id` or `scheme`. */
  get(id: string): FileSystemProvider | undefined;
  /** List all currently registered providers. */
  list?(): FileSystemProvider[];
  /** Resolve an `FsPath` to its provider and canonicalized `FsPath`. */
  resolve(path: FsPath): ResolvedFsPath;
  /** Parse an `FsPath` into `{ providerId, inner }` without requiring registration. */
  parse(path: FsPath): ParsedFsPath;
  /** Construct a normalized, clamped `FsPath` for `providerId` and path segments. */
  join(providerId: string, ...segments: string[]): FsPath;
}

/** Maximum single IPC read/write payload size (16 MiB). */
export const MAX_IPC_PAYLOAD_BYTES = 16 * 1024 * 1024;

/** Wire request union sent from renderer `DesktopFsProvider` to Electron main IPC. */
export type FsIpcRequest =
  | { op: "stat"; rootId: string; path: string; followSymlinks?: boolean; requestId?: string }
  | { op: "list"; rootId: string; path: string; requestId?: string }
  | { op: "read"; rootId: string; path: string; offset?: number; length?: number; requestId?: string }
  | { op: "write"; rootId: string; path: string; data: Uint8Array | ArrayBuffer; mode?: number; requestId?: string }
  | { op: "writeBegin"; rootId: string; path: string; mode?: number; requestId: string }
  | { op: "writeChunk"; writeId: string; data: Uint8Array | ArrayBuffer; requestId?: string }
  | { op: "writeCommit"; writeId: string }
  | { op: "writeAbort"; writeId: string }
  | { op: "mkdir"; rootId: string; path: string; recursive?: boolean }
  | { op: "remove"; rootId: string; path: string; recursive?: boolean }
  | { op: "move"; rootId: string; from: string; to: string; overwrite?: boolean }
  | { op: "copy"; rootId: string; from: string; to: string; overwrite?: boolean }
  | { op: "chmod"; rootId: string; path: string; mode: number }
  | { op: "utimes"; rootId: string; path: string; mtimeMs: number }
  | { op: "trash"; rootId: string; path: string }
  | { op: "statfs"; rootId: string; path: string }
  | { op: "cancel"; requestId: string };

/** Wire response envelope returned by Electron main IPC. */
export type FsIpcResponse<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string } };

/** Result returned by Electron native open dialog IPC (never includes raw host path). */
export interface DesktopFsPickResult {
  rootId: string;
  name: string;
  kind: "file" | "dir";
}

export interface DesktopFsSavePickResult {
  rootId: string;
  name: string;
  kind: "dir";
  fileName: string;
}

/** Preload bridge surface exposed on `window.twincraftDesktop.fs`. */
export interface DesktopFsBridge {
  pickFile(title?: string): Promise<DesktopFsPickResult | null>;
  pickFolder(title?: string): Promise<DesktopFsPickResult | null>;
  pickSave?(opts?: {
    title?: string;
    defaultPath?: string;
    filters?: Array<{ name: string; extensions: string[] }>;
  }): Promise<DesktopFsSavePickResult | null>;
  request<T = unknown>(req: FsIpcRequest): Promise<FsIpcResponse<T>>;
}
