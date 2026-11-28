/**
 * Shared provider conformance test suite (issue #15).
 *
 * Every `FileSystemProvider` implementation should pass the capability-gated
 * assertions in `runProviderConformanceSuite`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  FsError,
  joinFsPath,
  readStreamBytes,
  readStreamText,
  type FileSystemProvider,
  type FsPath,
} from "../index";

export interface ConformanceHarness {
  /** Human-readable provider suite name. */
  name: string;
  /** Create a fresh, empty writable (or read-only) root directory for each test. */
  setup(): Promise<{
    provider: FileSystemProvider;
    root: FsPath;
    teardown?: () => Promise<void>;
  }>;
}

const enc = (s: string) => new TextEncoder().encode(s);

function streamFromChunks(chunks: Uint8Array[], delayMs = 0): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (i >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[i++]);
    },
  });
}

async function expectFsErrorCode(promise: Promise<unknown>, codes: string[]): Promise<FsError> {
  try {
    await promise;
    throw new Error(`Expected FsError(${codes.join("|")}), but resolved`);
  } catch (err) {
    expect(err).toBeInstanceOf(FsError);
    const fsErr = err as FsError;
    expect(codes).toContain(fsErr.code);
    return fsErr;
  }
}

export function runProviderConformanceSuite(harness: ConformanceHarness): void {
  describe(`FileSystemProvider conformance: ${harness.name}`, () => {
    let provider: FileSystemProvider;
    let root: FsPath;
    let teardown: (() => Promise<void>) | undefined;

    beforeEach(async () => {
      const env = await harness.setup();
      provider = env.provider;
      root = env.root;
      teardown = env.teardown;
    });

    afterEach(async () => {
      if (teardown) await teardown();
    });

    it("stats the root directory and lists it as empty initially", async () => {
      const st = await provider.stat(root);
      expect(st.kind).toBe("dir");
      expect(st.readable).toBe(true);
      const entries = await provider.list(root);
      expect(entries).toEqual([]);
    });

    it("writes, stats, reads full and ranged bytes, and overwrites files", async () => {
      if (!provider.capabilities.has("write") || !provider.write) return;
      const p = joinFsPath(root, "hello.txt");
      await provider.write(p, enc("Hello, TwinCraft!"));

      const st = await provider.stat(p);
      expect(st.kind).toBe("file");
      expect(st.name).toBe("hello.txt");
      expect(st.size).toBe(17);
      expect(st.readable).toBe(true);

      const full = await readStreamText(await provider.read(p));
      expect(full).toBe("Hello, TwinCraft!");

      // Ranged read
      const slice = await readStreamBytes(await provider.read(p, { offset: 7, length: 9 }));
      expect(new TextDecoder().decode(slice)).toBe("TwinCraft");

      // Stream write overwrite
      await provider.write(p, streamFromChunks([enc("stream-"), enc("written")]));
      const updated = await readStreamText(await provider.read(p));
      expect(updated).toBe("stream-written");
    });

    it("creates and preserves empty directories (single and recursive mkdir)", async () => {
      if (!provider.capabilities.has("mkdir") || !provider.mkdir) return;
      const emptyDir = joinFsPath(root, "empty-dir");
      await provider.mkdir(emptyDir);

      const topEntries = await provider.list(root);
      expect(topEntries.map((e) => ({ name: e.name, kind: e.kind }))).toContainEqual({
        name: "empty-dir",
        kind: "dir",
      });
      expect(await provider.list(emptyDir)).toEqual([]);

      // Non-recursive mkdir on existing dir throws EEXIST
      await expectFsErrorCode(provider.mkdir(emptyDir), ["EEXIST"]);

      // Recursive nested empty dir
      const nested = joinFsPath(root, "a/b/c");
      await provider.mkdir(nested, { recursive: true });
      const nestedStat = await provider.stat(nested);
      expect(nestedStat.kind).toBe("dir");
      expect(await provider.list(nested)).toEqual([]);
    });

    it("handles Unicode filenames and directory names faithfully", async () => {
      if (!provider.capabilities.has("write") || !provider.write || !provider.mkdir) return;
      const dir = joinFsPath(root, "日本語フォルダ");
      await provider.mkdir(dir);
      const names = ["café.txt", "документ.md", "🚀 rocket file.txt"];
      for (const n of names) {
        await provider.write(joinFsPath(dir, n), enc(`body:${n}`));
      }
      const listed = (await provider.list(dir)).map((e) => e.name).sort();
      expect(listed).toEqual([...names].sort());
      for (const n of names) {
        const txt = await readStreamText(await provider.read(joinFsPath(dir, n)));
        expect(txt).toBe(`body:${n}`);
      }
    });

    it("removes files, empty dirs, and recursive directory subtrees", async () => {
      if (!provider.capabilities.has("remove") || !provider.remove || !provider.write || !provider.mkdir) {
        return;
      }
      const file = joinFsPath(root, "temp.txt");
      await provider.write(file, enc("bye"));
      await provider.remove(file);
      await expectFsErrorCode(provider.stat(file), ["ENOENT"]);

      const sub = joinFsPath(root, "tree/leaf");
      await provider.mkdir(sub, { recursive: true });
      await provider.write(joinFsPath(sub, "item.txt"), enc("x"));

      // Non-recursive remove of non-empty dir fails
      await expectFsErrorCode(provider.remove(joinFsPath(root, "tree")), ["EEXIST", "EPERM", "EIO"]);

      // Recursive remove succeeds
      await provider.remove(joinFsPath(root, "tree"), { recursive: true });
      await expectFsErrorCode(provider.stat(joinFsPath(root, "tree")), ["ENOENT"]);
    });

    it("copies and moves entries with overwrite protection", async () => {
      if (!provider.write || !provider.mkdir) return;
      const src = joinFsPath(root, "src.txt");
      const dst = joinFsPath(root, "dst.txt");
      await provider.write(src, enc("original"));

      if (provider.capabilities.has("copy") && provider.copy) {
        await provider.copy(src, dst);
        expect(await readStreamText(await provider.read(dst))).toBe("original");
        // Without overwrite, copy to existing target fails with EEXIST
        await expectFsErrorCode(provider.copy(src, dst), ["EEXIST"]);
        await provider.write(src, enc("updated"));
        await provider.copy(src, dst, { overwrite: true });
        expect(await readStreamText(await provider.read(dst))).toBe("updated");
      }

      if (provider.capabilities.has("move") && provider.move) {
        const moved = joinFsPath(root, "moved.txt");
        await provider.move(src, moved);
        await expectFsErrorCode(provider.stat(src), ["ENOENT"]);
        expect(await readStreamText(await provider.read(moved))).toBe("updated");

        // Move without overwrite to existing dst fails with EEXIST
        await expectFsErrorCode(provider.move(moved, dst), ["EEXIST"]);
        await provider.move(moved, dst, { overwrite: true });
        await expectFsErrorCode(provider.stat(moved), ["ENOENT"]);
        expect(await readStreamText(await provider.read(dst))).toBe("updated");
      }
    });

    it("surfaces typed FsError codes for ENOENT, EISDIR, and ENOTDIR", async () => {
      await expectFsErrorCode(provider.stat(joinFsPath(root, "missing.txt")), ["ENOENT"]);
      await expectFsErrorCode(provider.read(joinFsPath(root, "missing.txt")), ["ENOENT"]);
      await expectFsErrorCode(provider.list(joinFsPath(root, "missing-dir")), ["ENOENT"]);
      await expectFsErrorCode(provider.read(root), ["EISDIR"]);

      if (provider.capabilities.has("write") && provider.write) {
        const f = joinFsPath(root, "plain.txt");
        await provider.write(f, enc("hi"));
        await expectFsErrorCode(provider.list(f), ["ENOTDIR"]);
      }
    });

    it("aborts cancelled reads and leaves no partial target on cancelled writes", async () => {
      if (!provider.capabilities.has("write") || !provider.write) return;
      const existing = joinFsPath(root, "keep.txt");
      await provider.write(existing, enc("stable-content"));

      // Pre-aborted read
      const readCtrl = new AbortController();
      readCtrl.abort();
      await expectFsErrorCode(
        provider.read(existing, { signal: readCtrl.signal }).then((s) => readStreamBytes(s, { signal: readCtrl.signal })),
        ["ECANCELED"]
      );

      // Mid-stream aborted write over existing file leaves previous content intact
      const writeCtrl = new AbortController();
      const slowChunks = [enc("part1"), enc("part2"), enc("part3")];
      let emitted = 0;
      const cancellableStream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (emitted === 1) {
            writeCtrl.abort();
          }
          if (emitted >= slowChunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(slowChunks[emitted++]);
        },
      });
      await expectFsErrorCode(
        provider.write(existing, cancellableStream, { signal: writeCtrl.signal }),
        ["ECANCELED"]
      );
      expect(await readStreamText(await provider.read(existing))).toBe("stable-content");

      // Mid-stream aborted write to a brand-new file leaves no partial file behind
      const fresh = joinFsPath(root, "never-created.txt");
      const freshCtrl = new AbortController();
      let freshCount = 0;
      const freshStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (freshCount === 1) freshCtrl.abort();
          if (freshCount >= slowChunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(slowChunks[freshCount++]);
        },
      });
      await expectFsErrorCode(
        provider.write(fresh, freshStream, { signal: freshCtrl.signal }),
        ["ECANCELED"]
      );
      await expectFsErrorCode(provider.stat(fresh), ["ENOENT"]);
    });
  });
}
