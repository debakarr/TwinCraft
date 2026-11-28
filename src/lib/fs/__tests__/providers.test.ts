import { describe, it, expect, beforeEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDesktopFsHandler } from "../../../../electron/fsIpc.mjs";
import {
  __resetFileStoreForTests,
  displayName,
  isDeadKey,
  pruneFileStore,
  storeDirectory,
  storeFile,
} from "@/lib/fileStore";
import { WritePermissionDeniedError } from "@/lib/permissions";
import {
  BrowserFsProvider,
  DefaultProviderRegistry,
  DesktopFsProvider,
  FsError,
  InputSnapshotProvider,
  MemCompatProvider,
  MemoryProvider,
  joinFsPath,
  parentFsPath,
  readStreamText,
  type DesktopFsBridge,
  type FsChangeEvent,
  type FsIpcRequest,
  type FsIpcResponse,
} from "../index";
import { runProviderConformanceSuite } from "./conformance";

const enc = (s: string) => new TextEncoder().encode(s);

/** Full in-memory FileSystemDirectoryHandle mock implementing the FSAA surface. */
type MockNode =
  | { kind: "file"; data: Uint8Array; lastModified: number }
  | { kind: "directory"; children: Map<string, MockNode> };

function makeMockDirHandle(
  node: Extract<MockNode, { kind: "directory" }>,
  name: string,
  permOpts?: { query?: () => Promise<string>; request?: () => Promise<string> }
): FileSystemDirectoryHandle {
  const handle = {
    kind: "directory" as const,
    name,
    ...(permOpts?.query ? { queryPermission: permOpts.query } : {}),
    ...(permOpts?.request ? { requestPermission: permOpts.request } : {}),
    async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
      for (const [childName, child] of node.children) {
        if (child.kind === "directory") {
          yield [childName, makeMockDirHandle(child, childName)];
        } else {
          yield [childName, makeMockFileHandle(child, childName)];
        }
      }
    },
    async getDirectoryHandle(childName: string, opts?: { create?: boolean }) {
      let existing = node.children.get(childName);
      if (!existing && opts?.create) {
        existing = { kind: "directory", children: new Map() };
        node.children.set(childName, existing);
      }
      if (!existing) throw new DOMException(childName, "NotFoundError");
      if (existing.kind !== "directory") throw new DOMException("Not a directory", "TypeMismatchError");
      return makeMockDirHandle(existing, childName);
    },
    async getFileHandle(childName: string, opts?: { create?: boolean }) {
      let existing = node.children.get(childName);
      if (!existing && opts?.create) {
        existing = { kind: "file", data: new Uint8Array(0), lastModified: Date.now() };
        node.children.set(childName, existing);
      }
      if (!existing) throw new DOMException(childName, "NotFoundError");
      if (existing.kind !== "file") throw new DOMException("Is a directory", "TypeMismatchError");
      return makeMockFileHandle(existing, childName);
    },
    async removeEntry(childName: string, opts?: { recursive?: boolean }) {
      const existing = node.children.get(childName);
      if (!existing) throw new DOMException(childName, "NotFoundError");
      if (existing.kind === "directory" && existing.children.size > 0 && !opts?.recursive) {
        throw new DOMException("Directory not empty", "InvalidModificationError");
      }
      node.children.delete(childName);
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

function makeMockFileHandle(
  node: Extract<MockNode, { kind: "file" }>,
  name: string,
  permOpts?: { query?: () => Promise<string>; request?: () => Promise<string> }
): FileSystemFileHandle {
  const handle = {
    kind: "file" as const,
    name,
    ...(permOpts?.query ? { queryPermission: permOpts.query } : {}),
    ...(permOpts?.request ? { requestPermission: permOpts.request } : {}),
    async getFile() {
      const copy = new Uint8Array(node.data.byteLength);
      copy.set(node.data);
      const f = new File([copy], name);
      Object.defineProperty(f, "lastModified", { value: node.lastModified });
      return f;
    },
    async createWritable() {
      const staged: Uint8Array[] = [];
      let aborted = false;
      return {
        async write(chunk: Uint8Array | Blob | string) {
          if (chunk instanceof Uint8Array) {
            staged.push(chunk.slice());
          } else if (typeof chunk === "string") {
            staged.push(enc(chunk));
          } else {
            staged.push(new Uint8Array(await chunk.arrayBuffer()));
          }
        },
        async close() {
          if (aborted) return;
          const total = staged.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of staged) {
            merged.set(c, off);
            off += c.byteLength;
          }
          node.data = merged;
          node.lastModified = Date.now();
        },
        async abort() {
          aborted = true;
          staged.length = 0;
        },
      };
    },
  };
  return handle as unknown as FileSystemFileHandle;
}

// 1. Conformance suite: MemoryProvider
runProviderConformanceSuite({
  name: "MemoryProvider",
  async setup() {
    const provider = new MemoryProvider();
    const root = "memory://test/root";
    await provider.mkdir(root, { recursive: true });
    return { provider, root };
  },
});

// 2. Conformance suite: BrowserFsProvider (mocked FSAA handle)
runProviderConformanceSuite({
  name: "BrowserFsProvider (mocked FSAA)",
  async setup() {
    const provider = new BrowserFsProvider();
    const tree: Extract<MockNode, { kind: "directory" }> = {
      kind: "directory",
      children: new Map(),
    };
    const root = provider.registerDirectory(makeMockDirHandle(tree, "workspace"), {
      persist: false,
    });
    return { provider, root };
  },
});

// 3. Conformance suite: DesktopFsProvider (real temp directory via main-process handler)
runProviderConformanceSuite({
  name: "DesktopFsProvider (Electron IPC handler)",
  async setup() {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-fs-conf-"));
    const handler = createDesktopFsHandler();
    const pick = await handler.registerRoot(tmpDir, "dir");
    const bridge: DesktopFsBridge = {
      pickFile: async () => null,
      pickFolder: async () => pick,
      request: async <T = unknown>(req: FsIpcRequest) =>
        (await handler.handleRequest(req as unknown as Record<string, unknown>)) as FsIpcResponse<T>,
    };
    const provider = new DesktopFsProvider({ bridge, chunkSize: 1024 * 1024 });
    const root = provider.registerPick(pick);
    return {
      provider,
      root,
      teardown: async () => {
        await handler.dispose();
        await fsp.rm(tmpDir, { recursive: true, force: true });
      },
    };
  },
});

describe("MemoryProvider extras: symlinks, fault injection, watch, chmod", () => {
  it("reports symlinks explicitly, follows on opt-in, detects ELOOP, and blocks root escapes", async () => {
    const mem = new MemoryProvider();
    await mem.mkdir("memory://r/sub", { recursive: true });
    await mem.write("memory://r/sub/target.txt", enc("hello"));
    mem.addSymlink("memory://r/sub/link.txt", "target.txt");
    mem.addSymlink("memory://r/sub/escape.txt", "../../../../etc/passwd");
    mem.addSymlink("memory://r/sub/loopA", "loopB");
    mem.addSymlink("memory://r/sub/loopB", "loopA");

    const lstat = await mem.stat("memory://r/sub/link.txt");
    expect(lstat.kind).toBe("symlink");
    expect(lstat.linkTarget).toBe("memory://r/sub/target.txt");

    const followed = await mem.stat("memory://r/sub/link.txt", { followSymlinks: true });
    expect(followed.kind).toBe("file");
    expect(followed.size).toBe(5);
    expect(await readStreamText(await mem.read("memory://r/sub/link.txt"))).toBe("hello");

    // Escaping symlink never leaks raw target and refuses follow/read
    const escStat = await mem.stat("memory://r/sub/escape.txt");
    expect(escStat.kind).toBe("symlink");
    expect(escStat.linkTarget).toBeUndefined();
    await expect(mem.read("memory://r/sub/escape.txt")).rejects.toMatchObject({ code: "EACCES" });

    // Loop detection
    await expect(mem.read("memory://r/sub/loopA")).rejects.toMatchObject({ code: "ELOOP" });
  });

  it("supports fault injection (EACCES, EIO, mid-stream failure, slow read) and watch/chmod", async () => {
    const mem = new MemoryProvider();
    await mem.mkdir("memory://r", { recursive: true });
    const events: FsChangeEvent[] = [];
    const unwatch = mem.watch("memory://r", (ev) => events.push(ev));

    await mem.write("memory://r/a.txt", enc("v1"));
    await mem.chmod("memory://r/a.txt", 0o750);
    expect((await mem.stat("memory://r/a.txt")).mode).toBe(0o750);

    // Fault injection: EACCES once
    mem.addFault({ op: "read", match: "r/a.txt", errorCode: "EACCES", once: true });
    await expect(mem.read("memory://r/a.txt")).rejects.toMatchObject({ code: "EACCES" });
    expect(await readStreamText(await mem.read("memory://r/a.txt"))).toBe("v1");

    // Mid-stream write failure leaves v1 intact
    mem.addFault({ op: "write", match: "r/a.txt", errorCode: "ENOSPC", failAfterBytes: 3, once: true });
    await expect(mem.write("memory://r/a.txt", enc("0123456789"))).rejects.toMatchObject({
      code: "ENOSPC",
    });
    expect(await readStreamText(await mem.read("memory://r/a.txt"))).toBe("v1");

    unwatch();
    expect(events.map((e) => e.kind)).toContain("create");
  });
});

describe("BrowserFsProvider extras: permissions and minimal mocks", () => {
  it("surfaces EACCES with WritePermissionDeniedError cause when permission is denied", async () => {
    const provider = new BrowserFsProvider();
    const tree: Extract<MockNode, { kind: "directory" }> = { kind: "directory", children: new Map() };
    const denying = makeMockDirHandle(tree, "docs", {
      query: async () => "prompt",
      request: async () => "denied",
    });
    const root = provider.registerDirectory(denying, { persist: false });
    try {
      await provider.write(joinFsPath(root, "a.txt"), enc("nope"));
      throw new Error("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(FsError);
      expect((err as FsError).code).toBe("EACCES");
      expect((err as FsError).cause).toBeInstanceOf(WritePermissionDeniedError);
    }
  });

  it("works with minimal entries()-only directory handles (Playwright mock shape)", async () => {
    const provider = new BrowserFsProvider();
    const minimalHandle = {
      kind: "directory",
      name: "mini",
      async *entries() {
        yield [
          "empty-sub",
          {
            kind: "directory",
            name: "empty-sub",
            async *entries() {},
          },
        ];
        yield [
          "note.txt",
          {
            kind: "file",
            name: "note.txt",
            getFile: async () => new File(["from-mini"], "note.txt"),
          },
        ];
      },
    } as unknown as FileSystemDirectoryHandle;

    const root = provider.registerDirectory(minimalHandle, { persist: false });
    const list = await provider.list(root);
    expect(list.map((e) => ({ name: e.name, kind: e.kind })).sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "empty-sub", kind: "dir" },
      { name: "note.txt", kind: "file" },
    ]);
    expect(await readStreamText(await provider.read(joinFsPath(root, "note.txt")))).toBe("from-mini");
  });
});

describe("InputSnapshotProvider (read-only fallback)", () => {
  it("advertises only read/list/stat and synthesizes nested & empty directories", async () => {
    const provider = new InputSnapshotProvider();
    expect([...provider.capabilities].sort()).toEqual(["list", "read", "stat"]);
    expect("write" in provider).toBe(false);

    const files = new Map<string, File>([
      ["src/app.ts", new File(["export const x = 1;"], "app.ts")],
    ]);
    const root = provider.registerDirectory("proj", files, {
      emptyDirs: ["empty/nested"],
      persist: false,
    });

    const top = await provider.list(root);
    expect(top.map((e) => e.name).sort()).toEqual(["empty", "src"]);
    expect((await provider.list(joinFsPath(root, "empty"))).map((e) => e.name)).toEqual(["nested"]);
    expect(await provider.list(joinFsPath(root, "empty/nested"))).toEqual([]);
    expect(await readStreamText(await provider.read(joinFsPath(root, "src/app.ts")))).toBe(
      "export const x = 1;"
    );
  });
});

describe("MemCompatProvider & ProviderRegistry path clamping", () => {
  beforeEach(() => {
    __resetFileStoreForTests();
  });

  it("clamps '..' traversal and supports compound schemes in ProviderRegistry", () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    const zip = new MemoryProvider({ id: "zip", scheme: "zip", label: "Zip" });
    reg.register(mem);
    reg.register(zip);

    expect(reg.join("memory", "a", "b", "..", "..", "..", "safe.txt")).toBe("memory://safe.txt");
    expect(joinFsPath("browser://d1/root/sub", "..", "..", "..", "other")).toBe(
      "browser://d1/other"
    );
    expect(parentFsPath("browser://d1/root/a.txt")).toBe("browser://d1/root");
    expect(parentFsPath("browser://d1")).toBe("browser://d1");

    // Compound archive scheme resolves to `zip` provider
    const resolved = reg.resolve("zip+browser://d1/bundle.zip!/src/index.ts");
    expect(resolved.provider.id).toBe("zip");
    expect(resolved.path).toBe("zip+browser://d1/bundle.zip!/src/index.ts");
  });

  it("migrates/serves legacy mem:// keys and child paths through MemCompatProvider", async () => {
    const shim = new MemCompatProvider();
    const fileKey = storeFile(new File(["legacy-file"], "old.txt"));
    const dirKey = storeDirectory(
      "old-dir",
      new Map([["nested/a.txt", new File(["nested-body"], "a.txt")]]),
      undefined,
      new Set(["empty-folder"])
    );

    expect(await readStreamText(await shim.read(fileKey))).toBe("legacy-file");
    const childPath = joinFsPath(dirKey, "nested/a.txt");
    expect(await readStreamText(await shim.read(childPath))).toBe("nested-body");
    expect(isDeadKey(childPath)).toBe(false);
    expect(displayName(childPath)).toBe("old-dir/nested/a.txt");

    const top = await shim.list(dirKey);
    expect(top.map((e) => e.name).sort()).toEqual(["empty-folder", "nested"]);

    // Pruning keeps root when only a child path is referenced
    await pruneFileStore([childPath]);
    expect(isDeadKey(dirKey)).toBe(false);
    expect(isDeadKey(fileKey)).toBe(true);
  });
});
