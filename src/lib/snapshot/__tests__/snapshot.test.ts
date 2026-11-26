import { describe, it, expect } from "vitest";
import {
  DefaultProviderRegistry,
  FsError,
  MemoryProvider,
  joinFsPath,
  readStreamBytes,
} from "@/lib/fs";
import { runProviderConformanceSuite } from "@/lib/fs/__tests__/conformance";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import {
  CancelledError,
  JobManager,
  startFolderScanJob,
} from "@/lib/jobs";
import { SessionLockedError } from "@/lib/sessions/lock";
import {
  Sha256,
  SnapshotError,
  SnapshotProvider,
  buildSnapshotRootPath,
  captureSnapshot,
  captureSnapshotBlob,
  compareSnapshotWithLive,
  compareUtf8ByteOrder,
  defaultSnapshotFilename,
  isSnapshotPath,
  openSnapshot,
  openSnapshotFromPath,
  parseSnapshotHeaderLine,
  parseSnapshotPath,
  registerSnapshotProvider,
  saveSnapshotToPath,
  serializeSnapshotEntry,
  serializeSnapshotFooter,
  serializeSnapshotHeader,
  sha256Hex,
  startSnapshotCaptureJob,
  startSnapshotVerifyJob,
  validateSnapshotPath,
  verifySnapshot,
  type SnapshotEntry,
  type SnapshotHeader,
} from "../index";

const enc = (s: string) => new TextEncoder().encode(s);

async function gzipString(text: string): Promise<Uint8Array> {
  const src = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(enc(text));
      c.close();
    },
  });
  const gz = src.pipeThrough(
    new CompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
  );
  return readStreamBytes(gz);
}

async function gunzipToString(bytes: Uint8Array): Promise<string> {
  const src = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });
  const plain = src.pipeThrough(
    new DecompressionStream("gzip") as unknown as TransformStream<Uint8Array, Uint8Array>
  );
  return new TextDecoder().decode(await readStreamBytes(plain));
}

function makeValidHeader(overrides?: Partial<SnapshotHeader>): SnapshotHeader {
  return {
    format: "diverge-snapshot",
    version: 1,
    root: "project",
    createdAt: "2026-05-01T12:00:00.000Z",
    provider: "memory",
    options: {
      includeCrc32: false,
      followSymlinks: false,
      includeEmptyDirs: true,
    },
    tool: "diverge",
    ...overrides,
  };
}

describe("Sha256 streaming implementation", () => {
  it("matches FIPS 180-4 test vectors including chunked streaming updates", () => {
    expect(sha256Hex("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
    const twoBlock = "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq";
    expect(sha256Hex(twoBlock)).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );

    // Chunked streaming update
    const h = new Sha256();
    const bytes = enc(twoBlock);
    for (let i = 0; i < bytes.byteLength; i += 7) {
      h.update(bytes.subarray(i, Math.min(bytes.byteLength, i + 7)));
    }
    expect(h.digestHex()).toBe(
      "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1"
    );
  });
});

describe("Snapshot format validation & untrusted-input guards", () => {
  it("sorts paths strictly in UTF-8 byte order including '-' vs '/'", () => {
    const unsorted = ["a0", "a/x", "a", "a-b", "a.txt", "b"];
    const sorted = [...unsorted].sort(compareUtf8ByteOrder);
    expect(sorted).toEqual(["a", "a-b", "a.txt", "a/x", "a0", "b"]);
  });

  it("generates sanitized default snapshot filenames", () => {
    const dt = new Date(2026, 4, 9, 8, 5, 3);
    expect(defaultSnapshotFilename("my project/v1", dt)).toBe("v1-20260509-080503.dvgsnap");
    expect(defaultSnapshotFilename("weird<>name!", dt)).toBe("weird-name-20260509-080503.dvgsnap");
  });

  it("rejects traversal, absolute, Windows drive, backslash, and NUL paths", () => {
    const bad = [
      "",
      "../escape.txt",
      "a/../b.txt",
      "a/./b.txt",
      "/etc/passwd",
      "\\windows\\system32",
      "C:/Users/alice/file.txt",
      "a\\b.txt",
      "a/b/",
      "a//b.txt",
      "a\0b.txt",
      "a\nb.txt",
    ];
    for (const p of bad) {
      expect(() => validateSnapshotPath(p)).toThrow(SnapshotError);
    }
    expect(validateSnapshotPath("src/index.ts")).toBe("src/index.ts");
  });

  it("rejects bad headers, unsupported versions, and non-gzip / truncated gzip streams", async () => {
    // Non-gzip bytes
    await expect(openSnapshot(enc("not gzip at all"))).rejects.toMatchObject({
      name: "SnapshotError",
      code: "CORRUPT_GZIP",
    });

    // Truncated gzip
    const validGz = await gzipString(serializeSnapshotHeader(makeValidHeader()));
    const truncated = validGz.subarray(0, Math.max(4, validGz.byteLength - 8));
    await expect(
      openSnapshot(truncated).then(async (r) => {
        for await (const _ of r.entries()) {
          // drain
        }
      })
    ).rejects.toMatchObject({
      name: "SnapshotError",
      code: "CORRUPT_GZIP",
    });

    // Wrong format
    const badFmt = await gzipString(JSON.stringify({ format: "other", version: 1 }) + "\n");
    await expect(openSnapshot(badFmt)).rejects.toMatchObject({
      name: "SnapshotError",
      code: "INVALID_FORMAT",
    });

    // Unsupported version
    const badVer = await gzipString(
      JSON.stringify({ ...makeValidHeader(), version: 99 }) + "\n"
    );
    await expect(openSnapshot(badVer)).rejects.toMatchObject({
      name: "SnapshotError",
      code: "UNSUPPORTED_VERSION",
    });

    // Invalid header JSON
    expect(() => parseSnapshotHeaderLine("{broken")).toThrow(SnapshotError);
  });

  it("rejects ../ paths, duplicate paths, unsorted paths, and tampered footer checksums", async () => {
    const hdr = serializeSnapshotHeader(makeValidHeader());

    // Traversal entry
    const traversalGz = await gzipString(
      hdr + JSON.stringify({ path: "../evil.txt", kind: "file", size: 1 }) + "\n"
    );
    const r1 = await openSnapshot(traversalGz);
    await expect(
      (async () => {
        for await (const _ of r1.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "PATH_TRAVERSAL" });

    // Duplicate path
    const dupLine = serializeSnapshotEntry({ path: "a.txt", kind: "file", size: 1 });
    const dupGz = await gzipString(hdr + dupLine + dupLine);
    const r2 = await openSnapshot(dupGz);
    await expect(
      (async () => {
        for await (const _ of r2.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "DUPLICATE_PATH" });

    // Unsorted paths
    const unsortedGz = await gzipString(
      hdr +
        serializeSnapshotEntry({ path: "z.txt", kind: "file", size: 1 }) +
        serializeSnapshotEntry({ path: "a.txt", kind: "file", size: 1 })
    );
    const r3 = await openSnapshot(unsortedGz);
    await expect(
      (async () => {
        for await (const _ of r3.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "UNSORTED_PATH" });

    // Tampered SHA-256 checksum
    const e1 = serializeSnapshotEntry({ path: "a.txt", kind: "file", size: 5 });
    const badFooter = serializeSnapshotFooter({
      end: true,
      entries: 1,
      sha256: "0".repeat(64),
    });
    const tamperGz = await gzipString(hdr + e1 + badFooter);
    const r4 = await openSnapshot(tamperGz);
    await expect(
      (async () => {
        for await (const _ of r4.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });

    // Footer count mismatch
    const badCount = serializeSnapshotFooter({ end: true, entries: 5 });
    const countGz = await gzipString(hdr + e1 + badCount);
    const r5 = await openSnapshot(countGz);
    await expect(
      (async () => {
        for await (const _ of r5.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
  });

  it("enforces maxDecompressedBytes, maxEntries, and gzip bomb compression ratio limits", async () => {
    const hdr = serializeSnapshotHeader(makeValidHeader());
    const lines: string[] = [hdr];
    for (let i = 0; i < 500; i++) {
      lines.push(
        serializeSnapshotEntry({
          path: `dir/file_${String(i).padStart(5, "0")}.txt`,
          kind: "file",
          size: 100,
          mtimeMs: 1700000000000,
        })
      );
    }
    const gz = await gzipString(lines.join(""));

    // Entry count limit
    const rEntries = await openSnapshot(gz, { limits: { maxEntries: 50 } });
    await expect(
      (async () => {
        for await (const _ of rEntries.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

    // Decompressed byte limit (may trip during openSnapshot header probe or entries stream)
    await expect(
      (async () => {
        const rBytes = await openSnapshot(gz, { limits: { maxDecompressedBytes: 2048 } });
        for await (const _ of rBytes.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });

    // Zip bomb compression ratio guard (highly repetitive zeros/spaces)
    const bombPayload = hdr + " ".repeat(200_000) + "\n";
    const bombGz = await gzipString(bombPayload);
    await expect(
      (async () => {
        const rBomb = await openSnapshot(bombGz, {
          limits: {
            maxLineBytes: 500_000,
            minRatioCheckBytes: 16_384,
            maxCompressionRatio: 20,
          },
        });
        for await (const _ of rBomb.entries()) {
          // drain
        }
      })()
    ).rejects.toMatchObject({ code: "ZIP_BOMB" });
  });
});

describe("Snapshot capture, round-trip, determinism, options, and error isolation", () => {
  it("captures deterministically without storing file contents and round-trips identical tree as all unchanged", async () => {
    const mem1 = new MemoryProvider();
    const mem2 = new MemoryProvider();
    const reg1 = new DefaultProviderRegistry();
    const reg2 = new DefaultProviderRegistry();
    reg1.register(mem1);
    reg2.register(mem2);

    const ts = 1_710_000_000_000;
    // Populate mem1 and mem2 in opposite orders to verify determinism
    await mem1.mkdir("memory://tree/a", { recursive: true });
    await mem1.write("memory://tree/a/x.txt", enc("SECRET_PAYLOAD_1"));
    await mem1.write("memory://tree/a-b.txt", enc("SECRET_PAYLOAD_2"));
    await mem1.write("memory://tree/z.txt", enc("hello"));
    await mem1.chmod("memory://tree/z.txt", 0o644);
    mem1.setMeta("memory://tree/a", { mtimeMs: ts });
    mem1.setMeta("memory://tree/a/x.txt", { mtimeMs: ts });
    mem1.setMeta("memory://tree/a-b.txt", { mtimeMs: ts });
    mem1.setMeta("memory://tree/z.txt", { mtimeMs: ts });

    await mem2.mkdir("memory://tree/a", { recursive: true });
    await mem2.write("memory://tree/z.txt", enc("hello"));
    await mem2.write("memory://tree/a-b.txt", enc("SECRET_PAYLOAD_2"));
    await mem2.write("memory://tree/a/x.txt", enc("SECRET_PAYLOAD_1"));
    await mem2.chmod("memory://tree/z.txt", 0o644);
    mem2.setMeta("memory://tree/a", { mtimeMs: ts });
    mem2.setMeta("memory://tree/a/x.txt", { mtimeMs: ts });
    mem2.setMeta("memory://tree/a-b.txt", { mtimeMs: ts });
    mem2.setMeta("memory://tree/z.txt", { mtimeMs: ts });

    const fixedTime = "2026-05-01T00:00:00.000Z";
    const snap1 = await captureSnapshotBlob("memory://tree", {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      createdAt: fixedTime,
      registry: reg1,
    });
    const snap2 = await captureSnapshotBlob("memory://tree", {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      createdAt: fixedTime,
      registry: reg2,
    });

    // Exact JSONL determinism (and no secret file contents stored!)
    const jsonl1 = await gunzipToString(snap1.bytes);
    const jsonl2 = await gunzipToString(snap2.bytes);
    expect(jsonl1).toBe(jsonl2);
    expect(snap1.summary.sha256).toBe(snap2.summary.sha256);
    expect(jsonl1).not.toContain("SECRET_PAYLOAD_1");
    expect(jsonl1).not.toContain("SECRET_PAYLOAD_2");

    // Verify strict byte-order sorting: a < a-b.txt < a/x.txt < z.txt
    const reader = await openSnapshot(snap1.bytes);
    const collected: SnapshotEntry[] = [];
    for await (const e of reader.entries()) collected.push(e);
    expect(collected.map((e) => e.path)).toEqual(["a", "a-b.txt", "a/x.txt", "z.txt"]);
    expect(reader.footer?.entries).toBe(4);
    expect(reader.footer?.sha256).toBe(snap1.summary.sha256);

    // Compare against identical live tree -> all unchanged
    const cmp = await compareSnapshotWithLive(reader, "memory://tree", {
      verifyContent: true,
      registry: reg1,
    });
    expect(cmp.summary.total).toBe(4);
    expect(cmp.summary.unchanged).toBe(4);
    expect(cmp.summary.added).toBe(0);
    expect(cmp.summary.deleted).toBe(0);
    expect(cmp.summary.modified).toBe(0);
    expect(cmp.summary.metadataChanged).toBe(0);
    expect(cmp.summary.typeChanged).toBe(0);
    expect(cmp.summary.confidence).toBe("content-crc32");
    expect(cmp.diffs).toEqual([]);
  });

  it("honors includeEmptyDirs and followSymlinks options and handles symlink cycles safely", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);

    await mem.mkdir("memory://root/empty/nested-empty", { recursive: true });
    await mem.mkdir("memory://root/non-empty", { recursive: true });
    await mem.write("memory://root/non-empty/doc.txt", enc("hello"));
    mem.addSymlink("memory://root/link-to-doc", "non-empty/doc.txt");
    mem.addSymlink("memory://root/cycle-link", "/root");

    // 1. includeEmptyDirs: true, followSymlinks: false
    const withEmpty = await captureSnapshotBlob("memory://root", {
      includeCrc32: false,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: reg,
    });
    const rWith = await openSnapshot(withEmpty.bytes);
    const entriesWith: SnapshotEntry[] = [];
    for await (const e of rWith.entries()) entriesWith.push(e);
    expect(entriesWith.map((e) => `${e.kind}:${e.path}`)).toEqual([
      "symlink:cycle-link",
      "dir:empty",
      "dir:empty/nested-empty",
      "symlink:link-to-doc",
      "dir:non-empty",
      "file:non-empty/doc.txt",
    ]);

    // 2. includeEmptyDirs: false, followSymlinks: true (cycle becomes error entry, no infinite loop!)
    const noEmptyFollow = await captureSnapshotBlob("memory://root", {
      includeCrc32: true,
      followSymlinks: true,
      includeEmptyDirs: false,
      registry: reg,
    });
    const rNoEmpty = await openSnapshot(noEmptyFollow.bytes);
    const entriesNoEmpty: SnapshotEntry[] = [];
    for await (const e of rNoEmpty.entries()) entriesNoEmpty.push(e);
    expect(entriesNoEmpty.find((e) => e.path.startsWith("empty"))).toBeUndefined();
    const followedFile = entriesNoEmpty.find((e) => e.path === "link-to-doc");
    expect(followedFile?.kind).toBe("file");
    expect(followedFile?.size).toBe(5);
    expect(followedFile?.crc32).toBeDefined();
    const cycleEntry = entriesNoEmpty.find((e) => e.path === "cycle-link");
    expect(cycleEntry?.error?.code).toBe("ELOOP");
    expect(noEmptyFollow.summary.errors).toBe(1);
  });

  it("records unreadable entries with error field and continues capturing remaining files", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);

    await mem.mkdir("memory://root", { recursive: true });
    await mem.write("memory://root/a.txt", enc("ok"));
    await mem.write("memory://root/secret.txt", enc("locked"));
    await mem.write("memory://root/z.txt", enc("also ok"));
    mem.addFault({ op: "read", match: "root/secret.txt", errorCode: "EACCES", message: "Permission denied" });

    const snap = await captureSnapshotBlob("memory://root", {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: reg,
    });

    expect(snap.summary.entries).toBe(3);
    expect(snap.summary.errors).toBe(1);
    const reader = await openSnapshot(snap.bytes);
    const entries: SnapshotEntry[] = [];
    for await (const e of reader.entries()) entries.push(e);
    expect(entries.find((e) => e.path === "secret.txt")?.error?.code).toBe("EACCES");
    expect(entries.find((e) => e.path === "a.txt")?.crc32).toBeDefined();
    expect(entries.find((e) => e.path === "z.txt")?.crc32).toBeDefined();
  });

  it("detects add, delete, modify, metadata-only change, type change, and same-size/same-mtime CRC drift", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);

    const t0 = 1_710_000_000_000;
    await mem.mkdir("memory://live", { recursive: true });
    await mem.write("memory://live/same.txt", enc("unchanged"));
    await mem.write("memory://live/deleted.txt", enc("will be removed"));
    await mem.write("memory://live/size-mod.txt", enc("short"));
    await mem.write("memory://live/silent-corrupt.txt", enc("AAAA"));
    await mem.write("memory://live/mode-only.txt", enc("same-bytes"));
    await mem.write("memory://live/touch-only.txt", enc("same-bytes-2"));
    await mem.write("memory://live/becomes-dir", enc("was-a-file"));
    for (const p of [
      "same.txt",
      "deleted.txt",
      "size-mod.txt",
      "silent-corrupt.txt",
      "mode-only.txt",
      "touch-only.txt",
      "becomes-dir",
    ]) {
      mem.setMeta(`memory://live/${p}`, { mtimeMs: t0 });
      await mem.chmod(`memory://live/${p}`, 0o644);
    }

    const snap = await captureSnapshotBlob("memory://live", {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: reg,
    });
    const reader = await openSnapshot(snap.bytes);

    // Mutate the live tree
    await mem.remove("memory://live/deleted.txt");
    await mem.write("memory://live/added.txt", enc("brand new"));
    await mem.write("memory://live/size-mod.txt", enc("much longer content"));
    // Same size (4 bytes) + EXACT same mtime -> only CRC-32 can catch this!
    await mem.write("memory://live/silent-corrupt.txt", enc("BBBB"));
    mem.setMeta("memory://live/silent-corrupt.txt", { mtimeMs: t0 });
    await mem.chmod("memory://live/silent-corrupt.txt", 0o644);
    // Metadata-only changes with identical content
    await mem.chmod("memory://live/mode-only.txt", 0o755);
    mem.setMeta("memory://live/touch-only.txt", { mtimeMs: t0 + 10_000 });
    // Type change: file -> dir
    await mem.remove("memory://live/becomes-dir");
    await mem.mkdir("memory://live/becomes-dir");

    // 1. Metadata-only comparison misses silent-corrupt.txt and truthfully reports metadata-only confidence
    const metaCmp = await compareSnapshotWithLive(reader, "memory://live", {
      verifyContent: false,
      registry: reg,
    });
    expect(metaCmp.summary.confidence).toBe("metadata-only");
    expect(metaCmp.diffs.find((d) => d.path === "silent-corrupt.txt")).toBeUndefined();

    // 2. CRC-32 verification catches silent-corrupt.txt AND keeps mode-only/touch-only as metadata-changed!
    const verified = await verifySnapshot(reader, "memory://live", {
      verifyContent: true,
      failOnDifference: true,
      registry: reg,
    });
    expect(verified.ok).toBe(false);
    expect(verified.drifted).toBe(true);
    expect(verified.summary.confidence).toBe("content-crc32");
    expect(verified.summary.unchanged).toBe(1);
    expect(verified.summary.added).toBe(1);
    expect(verified.summary.deleted).toBe(1);
    expect(verified.summary.modified).toBe(2);
    expect(verified.summary.metadataChanged).toBe(2);
    expect(verified.summary.typeChanged).toBe(1);
    expect(verified.summary.totalBytesChanged).toBeGreaterThan(0);

    const byPath = new Map(verified.diffs.map((d) => [d.path, d]));
    expect(byPath.get("added.txt")?.status).toBe("added");
    expect(byPath.get("deleted.txt")?.status).toBe("deleted");
    expect(byPath.get("size-mod.txt")?.status).toBe("modified");
    expect(byPath.get("size-mod.txt")?.reasons).toContain("size");
    expect(byPath.get("silent-corrupt.txt")?.status).toBe("modified");
    expect(byPath.get("silent-corrupt.txt")?.reasons).toContain("crc32");
    expect(byPath.get("mode-only.txt")?.status).toBe("metadata-changed");
    expect(byPath.get("mode-only.txt")?.reasons).toContain("mode");
    expect(byPath.get("touch-only.txt")?.status).toBe("metadata-changed");
    expect(byPath.get("touch-only.txt")?.reasons).toContain("mtime");
    expect(byPath.get("becomes-dir")?.status).toBe("type-changed");
    expect(byPath.get("becomes-dir")?.reasons).toContain("type");
  });

  it("cancels mid-capture cleanly leaving no partial snapshot file and enforces session lock on save", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);

    await mem.mkdir("memory://src", { recursive: true });
    for (let i = 0; i < 20; i++) {
      await mem.write(`memory://src/file_${i}.txt`, enc(`payload-${i}`));
    }
    await mem.mkdir("memory://out", { recursive: true });

    // Capture itself is read-only and succeeds regardless of session lock;
    // saving through @/lib/fs respects the session locked write guard!
    await expect(
      saveSnapshotToPath("memory://src", "memory://out/locked.dvgsnap", {
        includeCrc32: false,
        followSymlinks: false,
        includeEmptyDirs: true,
        locked: true,
        registry: reg,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);
    await expect(mem.stat("memory://out/locked.dvgsnap")).rejects.toMatchObject({ code: "ENOENT" });

    // Cancel mid-capture -> no partial file left behind on destination!
    const ctrl = new AbortController();
    mem.addFault({ op: "read", delayMs: 10 });
    let progressCalls = 0;
    await expect(
      saveSnapshotToPath("memory://src", "memory://out/aborted.dvgsnap", {
        includeCrc32: true,
        followSymlinks: false,
        includeEmptyDirs: true,
        registry: reg,
        signal: ctrl.signal,
        onProgress: (done) => {
          progressCalls++;
          if (done >= 2) ctrl.abort();
        },
      })
    ).rejects.toMatchObject({ name: "SnapshotError", code: "CANCELED" });
    expect(progressCalls).toBeGreaterThan(0);
    await expect(mem.stat("memory://out/aborted.dvgsnap")).rejects.toMatchObject({ code: "ENOENT" });

    // Non-cancelled save succeeds and can be opened from provider path
    const memClean = new MemoryProvider();
    const regClean = new DefaultProviderRegistry();
    regClean.register(memClean);
    await memClean.mkdir("memory://src", { recursive: true });
    await memClean.write("memory://src/hello.txt", enc("world"));
    await memClean.mkdir("memory://out", { recursive: true });

    const saved = await saveSnapshotToPath("memory://src", "memory://out/ok.dvgsnap", {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: regClean,
    });
    expect(saved.summary.entries).toBe(1);
    const reopened = await openSnapshotFromPath("memory://out/ok.dvgsnap", { registry: regClean });
    expect(reopened.header.root).toBe("src");
  });
});

describe("SnapshotProvider & Folder Compare integration", () => {
  runProviderConformanceSuite({
    name: "SnapshotProvider (read-only)",
    async setup() {
      const mem = new MemoryProvider();
      const reg = new DefaultProviderRegistry();
      reg.register(mem);
      await mem.mkdir("memory://empty-root", { recursive: true });
      const snap = await captureSnapshotBlob("memory://empty-root", {
        includeCrc32: false,
        followSymlinks: false,
        includeEmptyDirs: true,
        registry: reg,
      });
      const provider = new SnapshotProvider({ registry: reg });
      const root = provider.mount(snap.bytes);
      return { provider, root };
    },
  });

  it("returns ENOTSUP on read() and integrates seamlessly into compareFolders & startFolderScanJob", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);
    const snapProvider = registerSnapshotProvider(reg);

    const t0 = 1_710_000_000_000;
    await mem.mkdir("memory://proj", { recursive: true });
    await mem.write("memory://proj/a.txt", enc("same content"));
    await mem.write("memory://proj/b.txt", enc("original"));
    await mem.write("memory://proj/only-in-snap.txt", enc("old"));
    for (const f of ["a.txt", "b.txt", "only-in-snap.txt"]) {
      mem.setMeta(`memory://proj/${f}`, { mtimeMs: t0 });
    }
    await mem.mkdir("memory://snaps", { recursive: true });

    await saveSnapshotToPath("memory://proj", "memory://snaps/v1.dvgsnap", {
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: reg,
    });

    // Mutate live folder: change b.txt keeping exact same length & mtime!
    await mem.write("memory://proj/b.txt", enc("CHANGED!"));
    mem.setMeta("memory://proj/b.txt", { mtimeMs: t0 });
    await mem.remove("memory://proj/only-in-snap.txt");
    await mem.write("memory://proj/added-live.txt", enc("new"));

    const snapRoot = buildSnapshotRootPath("memory://snaps/v1.dvgsnap");
    expect(isSnapshotPath(snapRoot)).toBe(true);
    expect(parseSnapshotPath(snapRoot).mode).toBe("compound");

    // read() on a snapshot file returns ENOTSUP
    await expect(snapProvider.read(joinFsPath(snapRoot, "a.txt"))).rejects.toSatisfy(
      (err: unknown) => err instanceof FsError && err.code === "ENOTSUP"
    );
    await expect(snapProvider.read(snapRoot)).rejects.toSatisfy(
      (err: unknown) => err instanceof FsError && err.code === "EISDIR"
    );

    // Folder Compare engine compares snapshot vs live using stored CRC-32 vs streamed live CRC-32!
    const cmp = await compareFolders(snapRoot, "memory://proj", defaultFolderOptions, {
      registry: reg,
      bypassCache: true,
    });
    expect(cmp.stats.equal).toBe(1); // a.txt
    expect(cmp.stats.different).toBe(1); // b.txt caught via CRC-32!
    expect(cmp.stats.left_only).toBe(1); // only-in-snap.txt
    expect(cmp.stats.right_only).toBe(1); // added-live.txt
    expect(cmp.stats.errors ?? 0).toBe(0);

    // Same via worker/jobs layer startFolderScanJob
    const manager = new JobManager({ forceInline: true });
    const scanHandle = startFolderScanJob({
      leftKey: snapRoot,
      rightKey: "memory://proj",
      options: defaultFolderOptions,
      registry: reg,
      manager,
      bypassCache: true,
      inline: true,
    });
    const jobRes = await scanHandle.promise;
    expect(jobRes.stats.equal).toBe(1);
    expect(jobRes.stats.different).toBe(1);
    expect(jobRes.stats.left_only).toBe(1);
    expect(jobRes.stats.right_only).toBe(1);
    expect(jobRes.stats.errors ?? 0).toBe(0);
    manager.dispose();
  });

  it("supports jobs-layer capture and verify handles with cancellation", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);
    await mem.mkdir("memory://dir", { recursive: true });
    await mem.write("memory://dir/x.txt", enc("hello"));
    await mem.mkdir("memory://dest", { recursive: true });

    const capJob = startSnapshotCaptureJob({
      root: "memory://dir",
      destPath: "memory://dest/s.dvgsnap",
      includeCrc32: true,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: reg,
    });
    const capRes = await capJob.promise;
    expect(capRes.mode).toBe("saved");
    expect(capRes.summary.entries).toBe(1);

    const verJob = startSnapshotVerifyJob({
      snapshot: "memory://dest/s.dvgsnap",
      liveRoot: "memory://dir",
      verifyContent: true,
      registry: reg,
    });
    const verRes = await verJob.promise;
    expect(verRes.ok).toBe(true);
    expect(verRes.drifted).toBe(false);

    // Immediate cancellation rejects with CancelledError
    const cancelJob = startSnapshotCaptureJob({
      root: "memory://dir",
      includeCrc32: false,
      followSymlinks: false,
      includeEmptyDirs: true,
      registry: reg,
    });
    cancelJob.cancel();
    await expect(cancelJob.promise).rejects.toBeInstanceOf(CancelledError);
  });
});

describe("captureSnapshot raw ReadableStream API", () => {
  it("streams directly from captureSnapshot() into openSnapshot()", async () => {
    const mem = new MemoryProvider();
    const reg = new DefaultProviderRegistry();
    reg.register(mem);
    await mem.mkdir("memory://r", { recursive: true });
    await mem.write("memory://r/one.txt", enc("1"));
    const stream = await captureSnapshot("memory://r", {
      includeCrc32: false,
      followSymlinks: false,
      includeEmptyDirs: false,
      registry: reg,
    });
    const gzBytes = await readStreamBytes(stream);
    const reader = await openSnapshot(gzBytes);
    expect(reader.header.root).toBe("r");
    const items: SnapshotEntry[] = [];
    for await (const e of reader.entries()) items.push(e);
    expect(items).toHaveLength(1);
    expect(items[0].path).toBe("one.txt");
  });
});
