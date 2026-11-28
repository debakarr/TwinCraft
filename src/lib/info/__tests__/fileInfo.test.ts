import { describe, expect, it } from "vitest";
import {
  INLINE_TEXT_STATS_LIMIT,
  INSPECT_HEADER_BYTES,
  StreamingSha256,
  diffFileInfo,
  formatFileInfoForCopy,
  formatPosixMode,
  inspectFileInfo,
  streamFileHashes,
  streamTextStats,
} from "@/lib/info";
import { pathToInputRef } from "@/lib/compare";
import { DefaultProviderRegistry, MemoryProvider } from "@/lib/fs";
import { perfBudget } from "@/test/perfBudget";

const encoder = new TextEncoder();

// Valid 1x1 transparent PNG bytes.
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

// Minimal valid empty ZIP (End of Central Directory record).
const EMPTY_ZIP = new Uint8Array([
  0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
]);

async function makeRegistry(
  files: Record<string, string | Uint8Array>,
  opts?: { readSpy?: (path: string, length?: number) => void }
): Promise<{ registry: DefaultProviderRegistry; provider: MemoryProvider }> {
  const provider = new MemoryProvider({ id: "memory", label: "Test Memory" });
  for (const [p, data] of Object.entries(files)) {
    const clean = p.replace(/^\/+/, "");
    const slash = clean.lastIndexOf("/");
    if (slash > 0) {
      await provider.mkdir(`memory://${clean.slice(0, slash)}`, { recursive: true });
    }
    const bytes = typeof data === "string" ? encoder.encode(data) : data;
    await provider.write(`memory://${clean}`, bytes);
  }
  if (opts?.readSpy) {
    const orig = provider.read.bind(provider);
    provider.read = (path, readOpts) => {
      opts.readSpy?.(path, readOpts?.length);
      return orig(path, readOpts);
    };
  }
  const registry = new DefaultProviderRegistry();
  registry.register(provider);
  return { registry, provider };
}

describe("StreamingSha256 (FIPS 180-4 vectors)", () => {
  it("matches standard SHA-256 test vectors across arbitrary chunk splits", () => {
    const empty = new StreamingSha256();
    expect(empty.digestHex()).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );

    const abc = new StreamingSha256();
    abc.update(encoder.encode("ab"));
    abc.update(encoder.encode("c"));
    expect(abc.digestHex()).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );

    // 112-byte multi-block vector
    const longMsg =
      "abcdefghbcdefghicdefghijdefghijkefghijklfghijklmghijklmnhijklmnoijklmnopjklmnopqklmnopqrlmnopqrsmnopqrstnopqrstu";
    const multi = new StreamingSha256();
    const bytes = encoder.encode(longMsg);
    for (let i = 0; i < bytes.length; i += 7) {
      multi.update(bytes.subarray(i, i + 7));
    }
    expect(multi.digestHex()).toBe(
      "cf5b16a778af8380036ce59e7b0492370b249b11e8f07a51afac45037afee9d1"
    );
  });
});

describe("inspectFileInfo", () => {
  it("extracts text encoding, line endings, text stats, and format for small files", async () => {
    const { registry } = await makeRegistry({
      "src/hello.ts": "const x = 1;\r\nconst y = 2;\r\n",
    });
    const info = await inspectFileInfo(pathToInputRef("memory://src/hello.ts")!, { registry });

    expect(info.kind).toBe("file");
    expect(info.displayName).toBe("hello.ts");
    expect(info.size).toBe(28);
    expect(info.format?.id).toBe("text.typescript");
    expect(info.encoding?.charset).toBe("UTF-8");
    expect(info.lineEndings?.kind).toBe("crlf");
    expect(info.lineEndings?.trailingNewline).toBe(true);
    expect(info.textStats).toEqual({
      lines: 2,
      words: 8,
      characters: 26,
      bytes: 28,
    });
    // Never computes hashes eagerly
    expect(info.hashes).toBeUndefined();
    // Unavailable fields have explicit reasons, never fabricated
    expect(info.unavailable).toContain("accessed");
    expect(info.unavailableReasons?.accessed).toContain("in-memory provider");
  });

  it("defers text stats and reads only <= 8 KiB header for a 1 GiB virtual file in < 50 ms", async () => {
    const readLengths: number[] = [];
    const { registry, provider } = await makeRegistry(
      {},
      {
        readSpy: (_p, len) => {
          readLengths.push(len ?? -1);
        },
      }
    );
    const oneGiB = 1024 * 1024 * 1024;
    provider.setVirtualFile("memory://huge.log", {
      size: oneGiB,
      fillChunk: (_off, target) => target.fill(0x78),
    });

    const start = performance.now();
    const info = await inspectFileInfo(pathToInputRef("memory://huge.log")!, { registry });
    const elapsedMs = performance.now() - start;
    console.log(
      `[bench:file-info-inspect] 1 GiB file inspected in ${elapsedMs.toFixed(2)} ms (bytes read: ${readLengths.join(", ")})`
    );

    expect(info.size).toBe(oneGiB);
    expect(info.size!).toBeGreaterThan(INLINE_TEXT_STATS_LIMIT);
    expect(info.textStats).toBeUndefined();
    expect(info.textStatsDeferred).toBe(true);
    expect(readLengths).toEqual([INSPECT_HEADER_BYTES]);
    expect(elapsedMs).toBeLessThan(perfBudget(50));
  });

  it("extracts image dimensions, archive summary, and macOS Info.plist version metadata", async () => {
    const plistXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>TwinCraftApp</string>
  <key>CFBundleShortVersionString</key><string>2.4.1</string>
</dict></plist>`;

    const { registry } = await makeRegistry({
      "icon.png": TINY_PNG,
      "empty.zip": EMPTY_ZIP,
      "Info.plist": plistXml,
      "folder/a.txt": "x",
    });

    const pngInfo = await inspectFileInfo(pathToInputRef("memory://icon.png")!, { registry });
    expect(pngInfo.image).toMatchObject({ width: 1, height: 1, format: "PNG" });
    expect(pngInfo.unavailable).toContain("encoding");

    const zipInfo = await inspectFileInfo(pathToInputRef("memory://empty.zip")!, { registry });
    expect(zipInfo.archive).toMatchObject({ entries: 0, uncompressedBytes: 0, format: "ZIP" });

    const plistInfo = await inspectFileInfo(pathToInputRef("memory://Info.plist")!, { registry });
    expect(plistInfo.version).toMatchObject({ product: "TwinCraftApp", version: "2.4.1" });

    const dirInfo = await inspectFileInfo(pathToInputRef("memory://folder")!, { registry });
    expect(dirInfo.kind).toBe("folder");
    expect(dirInfo.size).toBeNull();
    expect(dirInfo.unavailable).toContain("hashes");
  });

  it("handles missing or unsupported paths gracefully without fabricating fields", async () => {
    const { registry } = await makeRegistry({});
    const missing = await inspectFileInfo(pathToInputRef("memory://nope.txt")!, { registry });
    expect(missing.kind).toBe("unknown");
    expect(missing.size).toBeNull();
    expect(missing.error).toBeTruthy();
    expect(missing.unavailable).toContain("size");

    const raw = await inspectFileInfo({ kind: "path", path: "/unbacked/local.txt" }, { registry });
    expect(raw.kind).toBe("unknown");
    expect(raw.error).toBeTruthy();
  });

  it("formats POSIX permission bitmasks accurately", () => {
    expect(formatPosixMode(0o100644, "file")).toBe("0644 (-rw-r--r--)");
    expect(formatPosixMode(0o040755, "folder")).toBe("0755 (drwxr-xr-x)");
    expect(formatPosixMode(0o120777, "symlink")).toBe("0777 (lrwxrwxrwx)");
  });
});

describe("streamFileHashes and streamTextStats", () => {
  it("streams CRC-32 and SHA-256 with progress callbacks and supports AbortSignal cancellation", async () => {
    const payload = encoder.encode("123456789");
    const { registry } = await makeRegistry({ "check.txt": payload });

    const progressEvents: number[] = [];
    const hashes = await streamFileHashes("memory://check.txt", {
      algorithms: ["crc32", "sha256"],
      registry,
      onProgress: (p) => {
        if (p.percent !== null) progressEvents.push(p.percent);
      },
    });

    expect(hashes).toEqual([
      { algorithm: "crc32", value: "cbf43926" },
      {
        algorithm: "sha256",
        value: "15e2b0d3c33891ebb0f1ef609ec419420c20e320ce94c65fbc8c3312448eb225",
      },
    ]);
    expect(progressEvents[progressEvents.length - 1]).toBe(100);

    const ac = new AbortController();
    ac.abort();
    await expect(
      streamFileHashes("memory://check.txt", { registry, signal: ac.signal })
    ).rejects.toThrow();
  });

  it("streams text stats accurately across CRLF/LF lines", async () => {
    const text = "alpha beta\r\ngamma\ndelta epsilon";
    const { registry } = await makeRegistry({ "mixed.txt": text });
    const res = await streamTextStats("memory://mixed.txt", { registry });
    expect(res.textStats).toEqual({
      lines: 3,
      words: 5,
      characters: text.length,
      bytes: text.length,
    });
    expect(res.lineEndings.kind).toBe("mixed");
    expect(res.lineEndings.counts).toEqual({ lf: 1, crlf: 1, cr: 0 });
    expect(res.lineEndings.trailingNewline).toBe(false);
  });
});

describe("diffFileInfo and formatFileInfoForCopy", () => {
  it("highlights differing metadata fields without fabricating unavailable values", async () => {
    const { registry } = await makeRegistry({
      "left.ts": "hello\n",
      "right.ts": "hello world\r\n",
    });
    const left = await inspectFileInfo(pathToInputRef("memory://left.ts")!, { registry });
    const right = await inspectFileInfo(pathToInputRef("memory://right.ts")!, { registry });

    const rows = diffFileInfo(left, right);
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r]));

    expect(byKey.size.differs).toBe(true);
    expect(byKey.size.diffNote).toBe("Size differs");
    expect(byKey.lineEndings.differs).toBe(true);
    expect(byKey.encoding.differs).toBe(false);
    // Unavailable fields stay null and are not marked differing
    expect(byKey.accessed.leftValue).toBeNull();
    expect(byKey.accessed.differs).toBe(false);
    expect(byKey.accessed.leftUnavailableReason).toBeTruthy();

    const copyText = formatFileInfoForCopy(left, right);
    expect(copyText).toContain("Size differs");
    expect(copyText).toContain("Not available");
  });
});
