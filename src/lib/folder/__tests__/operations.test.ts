/**
 * Comprehensive unit & provider-conformance tests for folder operations,
 * planner validation, overwrite policy matrix, failure injection, undo journal,
 * and in-place tree patching (issue #20).
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  BrowserFsProvider,
  DefaultProviderRegistry,
  MemoryProvider,
  joinFsPath,
  readStreamText,
} from "@/lib/fs";
import { SessionLockedError } from "@/lib/sessions/lock";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import {
  TWINCRAFT_TRASH_DIR,
  UndoJournal,
  collectAffectedRelativePaths,
  executeOperations,
  planOperations,
  refreshRelativePathInResult,
  undoJournalBatch,
  validateEntryName,
  type FolderOperation,
} from "../index";

const enc = (s: string) => new TextEncoder().encode(s);

/** Full writable FileSystemDirectoryHandle mock for BrowserFsProvider conformance. */
type MockFsNode =
  | { kind: "file"; data: Uint8Array; lastModified: number }
  | { kind: "directory"; children: Map<string, MockFsNode> };

function makeWritableMockDirHandle(
  node: Extract<MockFsNode, { kind: "directory" }>,
  name: string
): FileSystemDirectoryHandle {
  const handle = {
    kind: "directory" as const,
    name,
    async queryPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async *entries(): AsyncIterableIterator<[string, FileSystemHandle]> {
      for (const [childName, child] of node.children) {
        if (child.kind === "directory") {
          yield [childName, makeWritableMockDirHandle(child, childName)];
        } else {
          yield [childName, makeWritableMockFileHandle(child, childName)];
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
      if (existing.kind !== "directory") throw new DOMException("Not a dir", "TypeMismatchError");
      return makeWritableMockDirHandle(existing, childName);
    },
    async getFileHandle(childName: string, opts?: { create?: boolean }) {
      let existing = node.children.get(childName);
      if (!existing && opts?.create) {
        existing = { kind: "file", data: new Uint8Array(0), lastModified: Date.now() };
        node.children.set(childName, existing);
      }
      if (!existing) throw new DOMException(childName, "NotFoundError");
      if (existing.kind !== "file") throw new DOMException("Is a dir", "TypeMismatchError");
      return makeWritableMockFileHandle(existing, childName);
    },
    async removeEntry(childName: string, opts?: { recursive?: boolean }) {
      const existing = node.children.get(childName);
      if (!existing) throw new DOMException(childName, "NotFoundError");
      if (existing.kind === "directory" && existing.children.size > 0 && !opts?.recursive) {
        throw new DOMException("Not empty", "InvalidModificationError");
      }
      node.children.delete(childName);
    },
  };
  return handle as unknown as FileSystemDirectoryHandle;
}

function makeWritableMockFileHandle(
  node: Extract<MockFsNode, { kind: "file" }>,
  name: string
): FileSystemFileHandle {
  const handle = {
    kind: "file" as const,
    name,
    async queryPermission() {
      return "granted";
    },
    async requestPermission() {
      return "granted";
    },
    async getFile() {
      const copy = new Uint8Array(node.data.byteLength);
      copy.set(node.data);
      const f = new File([copy], name);
      Object.defineProperty(f, "lastModified", { value: node.lastModified });
      return f;
    },
    async createWritable() {
      const chunks: Uint8Array[] = [];
      let aborted = false;
      return {
        async write(chunk: Uint8Array | Blob | string) {
          if (chunk instanceof Uint8Array) chunks.push(chunk.slice());
          else if (typeof chunk === "string") chunks.push(enc(chunk));
          else chunks.push(new Uint8Array(await chunk.arrayBuffer()));
        },
        async close() {
          if (aborted) return;
          const total = chunks.reduce((s, c) => s + c.byteLength, 0);
          const merged = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            merged.set(c, off);
            off += c.byteLength;
          }
          node.data = merged;
          node.lastModified = Date.now();
        },
        async abort() {
          aborted = true;
        },
      };
    },
  };
  return handle as unknown as FileSystemFileHandle;
}

describe("Folder operations — planning & validation (#20)", () => {
  let reg: DefaultProviderRegistry;
  let mem: MemoryProvider;
  const leftRoot = "memtest://left";
  const rightRoot = "memtest://right";

  beforeEach(async () => {
    reg = new DefaultProviderRegistry();
    mem = new MemoryProvider({ id: "memtest", scheme: "memtest" });
    reg.register(mem);
    await mem.mkdir(leftRoot, { recursive: true });
    await mem.mkdir(rightRoot, { recursive: true });
    await mem.mkdir(joinFsPath(leftRoot, "sub"), { recursive: true });
    await mem.write(joinFsPath(leftRoot, "a.txt"), enc("hello left"));
    await mem.write(joinFsPath(leftRoot, "sub/nested.txt"), enc("nested content"));
    await mem.write(joinFsPath(rightRoot, "a.txt"), enc("hello right"));
  });

  it("validates filenames including Windows reserved names and separators", () => {
    expect(validateEntryName("", "linux")).toMatch(/empty/i);
    expect(validateEntryName(".", "linux")).toMatch(/invalid/i);
    expect(validateEntryName("..", "linux")).toMatch(/invalid/i);
    expect(validateEntryName("foo/bar", "linux")).toMatch(/separator/i);
    expect(validateEntryName("foo\\bar", "linux")).toMatch(/separator/i);
    expect(validateEntryName(".twincraft-trash", "linux")).toMatch(/reserved/i);
    expect(validateEntryName(".twincraft-tmp-123", "linux")).toMatch(/reserved/i);
    expect(validateEntryName("CON", "win32")).toMatch(/reserved Windows/i);
    expect(validateEntryName("nul.txt", "win32")).toMatch(/reserved Windows/i);
    expect(validateEntryName("COM1", "win32")).toMatch(/reserved Windows/i);
    expect(validateEntryName("LPT9.log", "win32")).toMatch(/reserved Windows/i);
    expect(validateEntryName("trailing.", "win32")).toMatch(/dot or space/i);
    expect(validateEntryName("bad:name", "win32")).toMatch(/not allowed/i);
    expect(validateEntryName("CON", "linux")).toBeNull();
    expect(validateEntryName("valid-file_1.txt", "win32")).toBeNull();
  });

  it("rejects copying or moving a folder into itself or a descendant", async () => {
    const plan = await planOperations(
      [
        {
          kind: "copy",
          from: joinFsPath(leftRoot, "sub"),
          to: joinFsPath(leftRoot, "sub/inside"),
          overwrite: "ask",
        },
        {
          kind: "move",
          from: joinFsPath(leftRoot, "sub"),
          to: joinFsPath(leftRoot, "sub"),
          overwrite: "ask",
        },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(plan.errors.length).toBe(2);
    expect(plan.errors[0]).toMatch(/into itself/i);
    expect(plan.errors[1]).toMatch(/into itself/i);
  });

  it("rejects duplicate destinations in a single batch", async () => {
    const plan = await planOperations(
      [
        { kind: "copy", from: joinFsPath(leftRoot, "a.txt"), to: joinFsPath(rightRoot, "dup.txt"), overwrite: "replace" },
        { kind: "copy", from: joinFsPath(leftRoot, "sub/nested.txt"), to: joinFsPath(rightRoot, "dup.txt"), overwrite: "replace" },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(plan.errors.some((e) => /duplicate destination/i.test(e))).toBe(true);
  });

  it("rejects traversal, out-of-root targets, and symlinks escaping authorized roots", async () => {
    await mem.mkdir("memtest://outside", { recursive: true });
    await mem.write("memtest://outside/secret.txt", enc("secret"));
    mem.addSymlink(joinFsPath(rightRoot, "escape-dir"), "../outside");

    const plan = await planOperations(
      [
        {
          kind: "copy",
          from: joinFsPath(leftRoot, "a.txt"),
          to: "memtest://outside/evil.txt",
          overwrite: "replace",
        },
        {
          kind: "copy",
          from: joinFsPath(leftRoot, "a.txt"),
          to: "memtest://right/../outside/traversal.txt",
          overwrite: "replace",
        },
        {
          kind: "copy",
          from: joinFsPath(leftRoot, "a.txt"),
          to: joinFsPath(rightRoot, "escape-dir/pwn.txt"),
          overwrite: "replace",
        },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(plan.errors.length).toBe(3);

    // Executor itself enforces confinement too (never trusts plan alone)
    const execRes = await executeOperations(
      [
        {
          kind: "copy",
          from: joinFsPath(leftRoot, "a.txt"),
          to: "memtest://right/../outside/traversal.txt",
          overwrite: "replace",
        },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(execRes.results[0].status).toBe("failed");
    expect(execRes.results[0].error?.code).toBe("EACCES");
  });

  it("rejects all mutations when session is locked", async () => {
    const ops: FolderOperation[] = [
      { kind: "mkdir", path: joinFsPath(leftRoot, "newdir") },
    ];
    const plan = await planOperations(ops, {
      roots: [leftRoot, rightRoot],
      caseSensitive: true,
      locked: true,
      registry: reg,
    });
    expect(plan.errors.some((e) => /locked/i.test(e))).toBe(true);

    await expect(
      executeOperations(ops, {
        roots: [leftRoot, rightRoot],
        caseSensitive: true,
        locked: true,
        registry: reg,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);
  });

  it("detects newer destination overwrite warnings, delete totals, and free space", async () => {
    mem.setMeta(joinFsPath(leftRoot, "a.txt"), { mtimeMs: 1000 });
    mem.setMeta(joinFsPath(rightRoot, "a.txt"), { mtimeMs: 5000 });
    mem.setFreeSpace(4); // smaller than "hello left" (10 bytes)

    const plan = await planOperations(
      [
        { kind: "copy", from: joinFsPath(leftRoot, "a.txt"), to: joinFsPath(rightRoot, "a.txt"), overwrite: "ask" },
        { kind: "delete", path: joinFsPath(leftRoot, "sub"), recursive: true, toTrash: true },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg, checkFreeSpace: true }
    );

    expect(plan.conflicts.length).toBe(1);
    expect(plan.conflicts[0].isDestNewer).toBe(true);
    expect(plan.warnings.some((w) => /newer destination/i.test(w))).toBe(true);
    expect(plan.errors.some((e) => /Insufficient free space/i.test(e))).toBe(true);
    expect(plan.deleteTotals).toEqual({
      files: 1,
      dirs: 1,
      bytes: "nested content".length,
    });
  });

  it("allows case-only rename on case-insensitive FS and rejects sibling collision on case-sensitive FS", async () => {
    const ciMem = new MemoryProvider({ id: "cimem", scheme: "cimem", caseSensitive: false });
    reg.register(ciMem);
    await ciMem.mkdir("cimem://root", { recursive: true });
    await ciMem.write("cimem://root/Readme.md", enc("doc"));

    const ciPlan = await planOperations(
      [{ kind: "rename", from: "cimem://root/Readme.md", to: "cimem://root/README.md", caseOnly: true }],
      { roots: ["cimem://root"], caseSensitive: false, registry: reg }
    );
    expect(ciPlan.errors).toEqual([]);

    // Execute case-only rename and verify exact casing with no duplicate entry
    const journal = new UndoJournal();
    const res = await executeOperations(ciPlan.operations, {
      roots: ["cimem://root"],
      caseSensitive: false,
      registry: reg,
      journal,
    });
    expect(res.summary.done).toBe(1);
    const listAfter = await ciMem.list("cimem://root");
    expect(listAfter.map((e) => e.name)).toEqual(["README.md"]);

    // Undo case-only rename restores original casing
    const undoRes = await undoJournalBatch(journal, {
      roots: ["cimem://root"],
      caseSensitive: false,
      registry: reg,
    });
    expect(undoRes?.completed).toBe(true);
    const listRestored = await ciMem.list("cimem://root");
    expect(listRestored.map((e) => e.name)).toEqual(["Readme.md"]);

    // On case-sensitive FS, if BOTH Readme.md and README.md exist, renaming collides
    await mem.write(joinFsPath(leftRoot, "Readme.md"), enc("1"));
    await mem.write(joinFsPath(leftRoot, "README.md"), enc("2"));
    const csPlan = await planOperations(
      [{ kind: "rename", from: joinFsPath(leftRoot, "Readme.md"), to: joinFsPath(leftRoot, "README.md"), caseOnly: true }],
      { roots: [leftRoot], caseSensitive: true, registry: reg }
    );
    expect(csPlan.errors.some((e) => /already exists/i.test(e))).toBe(true);
  });
});

describe("Folder operations — overwrite policy matrix (#20)", () => {
  let reg: DefaultProviderRegistry;
  let mem: MemoryProvider;
  const leftRoot = "memov://left";
  const rightRoot = "memov://right";

  beforeEach(async () => {
    reg = new DefaultProviderRegistry();
    mem = new MemoryProvider({ id: "memov", scheme: "memov" });
    reg.register(mem);
    await mem.mkdir(leftRoot, { recursive: true });
    await mem.mkdir(rightRoot, { recursive: true });
    await mem.write(joinFsPath(leftRoot, "f.txt"), enc("NEW-LEFT"));
    await mem.write(joinFsPath(rightRoot, "f.txt"), enc("OLD-RIGHT"));
  });

  it("never silently overwrites under 'ask' without a resolver", async () => {
    const res = await executeOperations(
      [{ kind: "copy", from: joinFsPath(leftRoot, "f.txt"), to: joinFsPath(rightRoot, "f.txt"), overwrite: "ask" }],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(res.results[0].status).toBe("failed");
    expect(res.results[0].error?.code).toBe("EEXIST");
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "f.txt")))).toBe("OLD-RIGHT");
  });

  it("supports 'skip', 'replace' (with undoable backup), 'if-newer', 'if-different', and 'ask' applyToAll", async () => {
    // 1. skip
    const skipRes = await executeOperations(
      [{ kind: "copy", from: joinFsPath(leftRoot, "f.txt"), to: joinFsPath(rightRoot, "f.txt"), overwrite: "skip" }],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(skipRes.results[0].status).toBe("skipped");
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "f.txt")))).toBe("OLD-RIGHT");

    // 2. if-newer when source is older -> skip
    mem.setMeta(joinFsPath(leftRoot, "f.txt"), { mtimeMs: 1000 });
    mem.setMeta(joinFsPath(rightRoot, "f.txt"), { mtimeMs: 9000 });
    const olderRes = await executeOperations(
      [{ kind: "copy", from: joinFsPath(leftRoot, "f.txt"), to: joinFsPath(rightRoot, "f.txt"), overwrite: "if-newer" }],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(olderRes.results[0].status).toBe("skipped");

    // 3. if-newer when source is newer -> replace
    mem.setMeta(joinFsPath(leftRoot, "f.txt"), { mtimeMs: 20000 });
    const journal = new UndoJournal();
    const newerRes = await executeOperations(
      [{ kind: "copy", from: joinFsPath(leftRoot, "f.txt"), to: joinFsPath(rightRoot, "f.txt"), overwrite: "if-newer" }],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg, journal }
    );
    expect(newerRes.results[0].status).toBe("done");
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "f.txt")))).toBe("NEW-LEFT");

    // Undo restores OLD-RIGHT from reversible trash backup!
    await undoJournalBatch(journal, { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg });
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "f.txt")))).toBe("OLD-RIGHT");

    // 4. if-different: equal files skipped, differing files replaced
    await mem.write(joinFsPath(leftRoot, "same.txt"), enc("SAME"));
    await mem.write(joinFsPath(rightRoot, "same.txt"), enc("SAME"));
    mem.setMeta(joinFsPath(leftRoot, "same.txt"), { mtimeMs: 5000 });
    mem.setMeta(joinFsPath(rightRoot, "same.txt"), { mtimeMs: 5000 });
    const diffRes = await executeOperations(
      [
        { kind: "copy", from: joinFsPath(leftRoot, "same.txt"), to: joinFsPath(rightRoot, "same.txt"), overwrite: "if-different" },
        { kind: "copy", from: joinFsPath(leftRoot, "f.txt"), to: joinFsPath(rightRoot, "f.txt"), overwrite: "if-different" },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );
    expect(diffRes.results[0].status).toBe("skipped");
    expect(diffRes.results[1].status).toBe("done");

    // 5. ask with applyToAll only prompts once for 2 conflicting files
    await mem.write(joinFsPath(leftRoot, "c1.txt"), enc("L1"));
    await mem.write(joinFsPath(leftRoot, "c2.txt"), enc("L2"));
    await mem.write(joinFsPath(rightRoot, "c1.txt"), enc("R1"));
    await mem.write(joinFsPath(rightRoot, "c2.txt"), enc("R2"));
    let prompts = 0;
    const askRes = await executeOperations(
      [
        { kind: "copy", from: joinFsPath(leftRoot, "c1.txt"), to: joinFsPath(rightRoot, "c1.txt"), overwrite: "ask" },
        { kind: "copy", from: joinFsPath(leftRoot, "c2.txt"), to: joinFsPath(rightRoot, "c2.txt"), overwrite: "ask" },
      ],
      {
        roots: [leftRoot, rightRoot],
        caseSensitive: true,
        registry: reg,
        resolveConflict: async () => {
          prompts += 1;
          return { action: "replace", applyToAll: true };
        },
      }
    );
    expect(prompts).toBe(1);
    expect(askRes.summary.done).toBe(2);
    expect(await readStreamText(await mem.read(joinFsPath(rightRoot, "c2.txt")))).toBe("L2");
  });
});

describe("Folder operations — full op set, cross-provider move, undo journal, failure injection (#20)", () => {
  it("executes and undoes copy, move, rename, duplicate, mkdir, delete-to-trash, touch, chmod", async () => {
    const reg = new DefaultProviderRegistry();
    const memA = new MemoryProvider({ id: "mema", scheme: "mema" });
    const memB = new MemoryProvider({ id: "memb", scheme: "memb" });
    reg.register(memA);
    reg.register(memB);
    const rootA = "mema://r";
    const rootB = "memb://r";
    await memA.mkdir(rootA, { recursive: true });
    await memB.mkdir(rootB, { recursive: true });
    await memA.write(joinFsPath(rootA, "alpha.txt"), enc("alpha-data"));
    memA.setMeta(joinFsPath(rootA, "alpha.txt"), { mtimeMs: 1_700_000_000_000, mode: 0o640 });

    const journal = new UndoJournal({ maxBatches: 5 });

    // Cross-provider move streams and removes source ONLY after write succeeds
    const moveRes = await executeOperations(
      [{ kind: "move", from: joinFsPath(rootA, "alpha.txt"), to: joinFsPath(rootB, "alpha.txt"), overwrite: "replace" }],
      { roots: [rootA, rootB], caseSensitive: true, registry: reg, journal }
    );
    expect(moveRes.summary.done).toBe(1);
    await expect(memA.stat(joinFsPath(rootA, "alpha.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readStreamText(await memB.read(joinFsPath(rootB, "alpha.txt")))).toBe("alpha-data");
    const movedStat = await memB.stat(joinFsPath(rootB, "alpha.txt"));
    expect(movedStat.mtimeMs).toBe(1_700_000_000_000);
    expect(movedStat.mode).toBe(0o640);

    // Undo cross-provider move moves it back to rootA
    const undoMove = await undoJournalBatch(journal, { roots: [rootA, rootB], caseSensitive: true, registry: reg });
    expect(undoMove?.completed).toBe(true);
    expect(await readStreamText(await memA.read(joinFsPath(rootA, "alpha.txt")))).toBe("alpha-data");
    await expect(memB.stat(joinFsPath(rootB, "alpha.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    // Batch with mkdir + duplicate + touch + chmod + delete-to-trash
    const batch2 = await executeOperations(
      [
        { kind: "mkdir", path: joinFsPath(rootA, "docs") },
        { kind: "duplicate", path: joinFsPath(rootA, "alpha.txt") },
        { kind: "touch", path: joinFsPath(rootA, "alpha.txt"), mtimeMs: 1_800_000_000_000 },
        { kind: "chmod", path: joinFsPath(rootA, "alpha.txt"), mode: 0o755 },
        { kind: "delete", path: joinFsPath(rootA, "alpha.txt"), recursive: false, toTrash: true },
      ],
      { roots: [rootA, rootB], caseSensitive: true, registry: reg, journal }
    );
    expect(batch2.summary.done).toBe(5);
    expect((await memA.stat(joinFsPath(rootA, "docs"))).kind).toBe("dir");
    expect(await readStreamText(await memA.read(joinFsPath(rootA, "alpha copy.txt")))).toBe("alpha-data");
    await expect(memA.stat(joinFsPath(rootA, "alpha.txt"))).rejects.toMatchObject({ code: "ENOENT" });

    // Journal never stores file contents
    const serialized = JSON.stringify(journal.serialize());
    expect(serialized).not.toContain("alpha-data");

    // Undo reverses ALL 5 ops in LIFO order: restore from trash -> chmod back -> touch back -> delete dup -> rmdir docs
    const undo2 = await undoJournalBatch(journal, { roots: [rootA, rootB], caseSensitive: true, registry: reg });
    expect(undo2?.completed).toBe(true);
    expect(undo2?.undone.length).toBe(5);
    const restoredStat = await memA.stat(joinFsPath(rootA, "alpha.txt"));
    expect(restoredStat.mtimeMs).toBe(1_700_000_000_000);
    expect(restoredStat.mode).toBe(0o640);
    await expect(memA.stat(joinFsPath(rootA, "alpha copy.txt"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(memA.stat(joinFsPath(rootA, "docs"))).rejects.toMatchObject({ code: "ENOENT" });
    // Empty `.twincraft-trash` pruned cleanly after undo
    await expect(memA.stat(joinFsPath(rootA, TWINCRAFT_TRASH_DIR))).rejects.toMatchObject({ code: "ENOENT" });

    // Permanent delete refuses without confirmPermanentDelete: true
    const permBlocked = await executeOperations(
      [{ kind: "delete", path: joinFsPath(rootA, "alpha.txt"), recursive: false, toTrash: false }],
      { roots: [rootA], caseSensitive: true, registry: reg }
    );
    expect(permBlocked.results[0].status).toBe("failed");
    expect(permBlocked.results[0].error?.code).toBe("EPERM");
    expect((await memA.stat(joinFsPath(rootA, "alpha.txt"))).kind).toBe("file");
  });

  it("bounds undo journal capacity and stops on first failure reporting remaining entries", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider({ id: "memj", scheme: "memj" });
    reg.register(mem);
    const root = "memj://r";
    await mem.mkdir(root, { recursive: true });
    const journal = new UndoJournal({ maxBatches: 2 });

    // Record 3 batches -> oldest evicted
    for (let i = 1; i <= 3; i++) {
      await executeOperations([{ kind: "mkdir", path: joinFsPath(root, `d${i}`) }], {
        roots: [root],
        caseSensitive: true,
        registry: reg,
        journal,
      });
    }
    expect(journal.listBatches().length).toBe(2);

    // Create a 2-op batch, then sabotage undo of the first reversed entry (put a file inside the created dir
    // so non-recursive rmdir fails with EEXIST — proving undo never deletes user files added later!).
    await executeOperations(
      [
        { kind: "mkdir", path: joinFsPath(root, "keep-me") },
        { kind: "mkdir", path: joinFsPath(root, "non-empty") },
      ],
      { roots: [root], caseSensitive: true, registry: reg, journal }
    );
    await mem.write(joinFsPath(root, "non-empty/user.txt"), enc("precious"));

    const outcome = await undoJournalBatch(journal, { roots: [root], caseSensitive: true, registry: reg });
    expect(outcome?.completed).toBe(false);
    expect(outcome?.failed?.result.status).toBe("failed");
    expect(outcome?.remaining.length).toBe(2);
    // Precious file untouched, and keep-me was not touched because undo stopped at first failure!
    expect(await readStreamText(await mem.read(joinFsPath(root, "non-empty/user.txt")))).toBe("precious");
    expect((await mem.stat(joinFsPath(root, "keep-me"))).kind).toBe("dir");
  });

  it("injects ENOSPC, EACCES, and mid-stream EIO: cleans up temp files, preserves targets, summarizes honestly", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider({ id: "memf", scheme: "memf", readChunkSize: 4 });
    reg.register(mem);
    const srcRoot = "memf://src";
    const dstRoot = "memf://dst";
    await mem.mkdir(srcRoot, { recursive: true });
    await mem.mkdir(dstRoot, { recursive: true });
    await mem.write(joinFsPath(srcRoot, "f1.txt"), enc("0123456789ABCDEF"));
    await mem.write(joinFsPath(srcRoot, "f2.txt"), enc("second-file"));
    await mem.write(joinFsPath(srcRoot, "f3.txt"), enc("third-file"));
    await mem.write(joinFsPath(dstRoot, "f1.txt"), enc("ORIGINAL-F1"));

    // Mid-stream EIO on f1 (write to temp sibling), ENOSPC on f2, f3 succeeds!
    mem.addFault({ op: "write", match: /\.twincraft-tmp-/, errorCode: "EIO", failAfterBytes: 6, once: true });
    mem.addFault({ op: "write", match: /\.twincraft-tmp-/, errorCode: "ENOSPC", once: true });

    const res = await executeOperations(
      [
        { kind: "copy", from: joinFsPath(srcRoot, "f1.txt"), to: joinFsPath(dstRoot, "f1.txt"), overwrite: "replace" },
        { kind: "copy", from: joinFsPath(srcRoot, "f2.txt"), to: joinFsPath(dstRoot, "f2.txt"), overwrite: "replace" },
        { kind: "copy", from: joinFsPath(srcRoot, "f3.txt"), to: joinFsPath(dstRoot, "f3.txt"), overwrite: "replace" },
      ],
      {
        roots: [srcRoot, dstRoot],
        caseSensitive: true,
        concurrency: 1,
        stopOnError: false,
        registry: reg,
      }
    );

    expect(res.results[0].status).toBe("failed");
    expect(res.results[0].error?.code).toBe("EIO");
    expect(res.results[1].status).toBe("failed");
    expect(res.results[1].error?.code).toBe("ENOSPC");
    expect(res.results[2].status).toBe("done");
    expect(res.summary.done).toBe(1);
    expect(res.summary.failed).toBe(2);

    // Pre-existing f1.txt is completely untouched & zero temp siblings remain!
    expect(await readStreamText(await mem.read(joinFsPath(dstRoot, "f1.txt")))).toBe("ORIGINAL-F1");
    expect(await readStreamText(await mem.read(joinFsPath(dstRoot, "f3.txt")))).toBe("third-file");
    const dstEntries = await mem.list(dstRoot);
    expect(dstEntries.some((e) => e.name.startsWith(".twincraft-tmp-"))).toBe(false);

    // Cross-provider move with write failure (EACCES) must NOT delete source!
    const memDst = new MemoryProvider({ id: "memd", scheme: "memd" });
    reg.register(memDst);
    await memDst.mkdir("memd://dst", { recursive: true });
    memDst.addFault({ op: "write", errorCode: "EACCES" });

    const failedMove = await executeOperations(
      [{ kind: "move", from: joinFsPath(srcRoot, "f2.txt"), to: "memd://dst/f2.txt", overwrite: "replace" }],
      { roots: [srcRoot, "memd://dst"], caseSensitive: true, registry: reg }
    );
    expect(failedMove.results[0].status).toBe("failed");
    expect(failedMove.results[0].error?.code).toBe("EACCES");
    // Source still intact!
    expect(await readStreamText(await mem.read(joinFsPath(srcRoot, "f2.txt")))).toBe("second-file");
  });

  it("conforms across mocked BrowserFsProvider (copy, rename, delete-to-trash, undo)", async () => {
    const reg = new DefaultProviderRegistry();
    const browser = new BrowserFsProvider();
    reg.register(browser);

    const leftTree: Extract<MockFsNode, { kind: "directory" }> = {
      kind: "directory",
      children: new Map([
        ["note.txt", { kind: "file", data: enc("browser-note"), lastModified: 1000 }],
      ]),
    };
    const rightTree: Extract<MockFsNode, { kind: "directory" }> = {
      kind: "directory",
      children: new Map(),
    };

    const leftRoot = browser.registerDirectory(makeWritableMockDirHandle(leftTree, "left"), {
      persist: false,
    });
    const rightRoot = browser.registerDirectory(makeWritableMockDirHandle(rightTree, "right"), {
      persist: false,
    });

    const journal = new UndoJournal();
    const batch = await executeOperations(
      [
        { kind: "copy", from: joinFsPath(leftRoot, "note.txt"), to: joinFsPath(rightRoot, "note.txt"), overwrite: "replace" },
        { kind: "rename", from: joinFsPath(rightRoot, "note.txt"), to: joinFsPath(rightRoot, "NOTE.txt"), caseOnly: true },
        { kind: "delete", path: joinFsPath(rightRoot, "NOTE.txt"), recursive: false, toTrash: true },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: false, registry: reg, journal }
    );

    expect(batch.summary.done).toBe(3);
    expect(rightTree.children.has("NOTE.txt")).toBe(false);

    // Undo restores NOTE.txt -> renames back to note.txt -> deletes copied note.txt
    const undone = await undoJournalBatch(journal, {
      roots: [leftRoot, rightRoot],
      caseSensitive: false,
      registry: reg,
    });
    expect(undone?.completed).toBe(true);
    expect(rightTree.children.has("note.txt")).toBe(false);
    expect(rightTree.children.has("NOTE.txt")).toBe(false);
    expect(leftTree.children.has("note.txt")).toBe(true);
  });

  it("patches FolderCompareResult in place without rescanning the full tree", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider({ id: "memp", scheme: "memp" });
    reg.register(mem);
    const leftRoot = "memp://left";
    const rightRoot = "memp://right";
    await mem.mkdir(leftRoot, { recursive: true });
    await mem.mkdir(rightRoot, { recursive: true });
    await mem.write(joinFsPath(leftRoot, "only-left.txt"), enc("hello"));
    await mem.write(joinFsPath(leftRoot, "same.txt"), enc("same"));
    await mem.write(joinFsPath(rightRoot, "same.txt"), enc("same"));

    const initial = await compareFolders(leftRoot, rightRoot, defaultFolderOptions, { registry: reg });
    expect(initial.stats.left_only).toBe(1);
    expect(initial.stats.equal).toBe(1);

    // Copy only-left.txt -> right, then patch ONLY that relative path
    await executeOperations(
      [
        {
          kind: "copy",
          from: joinFsPath(leftRoot, "only-left.txt"),
          to: joinFsPath(rightRoot, "only-left.txt"),
          overwrite: "replace",
        },
      ],
      { roots: [leftRoot, rightRoot], caseSensitive: true, registry: reg }
    );

    const rels = collectAffectedRelativePaths(
      [joinFsPath(rightRoot, "only-left.txt")],
      leftRoot,
      rightRoot,
      true
    );
    expect(rels).toEqual(["only-left.txt"]);

    const patched = await refreshRelativePathInResult(initial, "only-left.txt", {
      leftRoot,
      rightRoot,
      options: defaultFolderOptions,
      registry: reg,
    });
    expect(patched.stats.left_only).toBe(0);
    expect(patched.stats.equal).toBe(2);
    expect(patched.entries.find((e) => e.relative_path === "only-left.txt")?.status).toBe("equal");
  });
});
