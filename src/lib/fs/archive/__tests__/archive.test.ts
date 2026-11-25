/**
 * Comprehensive unit, security, conformance, and integration tests for
 * `@/lib/fs/archive` (issue #16).
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RULES } from "@/lib/compare";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import { ByteLruCache, JobManager, startTextCompareJob } from "@/lib/jobs";
import { SessionLockedError } from "@/lib/sessions/lock";
import {
  ArchiveConflictError,
  ArchiveError,
  BoundArchiveProvider,
  DefaultProviderRegistry,
  FsError,
  MemoryProvider,
  buildArchiveRootPath,
  compressToZip,
  crc32,
  createArchiveProvider,
  createBufferByteSource,
  createZipBytes,
  decodeCp437,
  deflateRawBytes,
  detectArchiveFormatFromPath,
  detectArchiveFormatFromSample,
  extractArchiveEntries,
  gzipBytes,
  inflateRawFallback,
  joinFsPath,
  openArchiveReader,
  parentFsPath,
  parseArchivePath,
  readStreamBytes,
  readStreamText,
  registerArchiveProviders,
  updateZipArchive,
  ZipArchiveReader,
  TarArchiveReader,
  GzipArchiveReader,
  type FsPath,
} from "../../index";
import { runProviderConformanceSuite } from "../../__tests__/conformance";

const enc = (s: string) => new TextEncoder().encode(s);

// ---------------------------------------------------------------------------
// Test-time fixture builders (raw ZIP edge cases, TAR ustar/GNU/PAX, GZIP)
// ---------------------------------------------------------------------------

interface RawZipSpec {
  nameBytes: Uint8Array;
  data: Uint8Array;
  uncompressedSize?: number;
  compressedSize?: number;
  compressionMethod?: number;
  flags?: number;
  crc?: number;
  externalAttrs?: number;
  versionMadeBy?: number;
  useDataDescriptor?: boolean;
  localOffsetOverride?: number;
}

function buildCustomZip(specs: RawZipSpec[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;

  for (const s of specs) {
    const method = s.compressionMethod ?? 0;
    const flags = (s.flags ?? 0) | (s.useDataDescriptor ? 0x0008 : 0);
    const compSize = s.compressedSize ?? s.data.byteLength;
    const uncompSize = s.uncompressedSize ?? s.data.byteLength;
    const entryCrc = s.crc ?? crc32(s.data);
    const versionMadeBy = s.versionMadeBy ?? (3 << 8) | 20;
    const externalAttrs = s.externalAttrs ?? ((0o100644 << 16) >>> 0);

    const lfh = new Uint8Array(30 + s.nameBytes.byteLength);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x21, true);
    // When data descriptor flag bit 3 is set, zero out local header CRC/sizes
    lv.setUint32(14, s.useDataDescriptor ? 0 : entryCrc >>> 0, true);
    lv.setUint32(18, s.useDataDescriptor ? 0 : compSize, true);
    lv.setUint32(22, s.useDataDescriptor ? 0 : uncompSize, true);
    lv.setUint16(26, s.nameBytes.byteLength, true);
    lv.setUint16(28, 0, true);
    lfh.set(s.nameBytes, 30);

    const localOffset = s.localOffsetOverride ?? offset;
    parts.push(lfh, s.data);
    offset += lfh.byteLength + s.data.byteLength;

    if (s.useDataDescriptor) {
      const dd = new Uint8Array(16);
      const dv = new DataView(dd.buffer);
      dv.setUint32(0, 0x08074b50, true);
      dv.setUint32(4, entryCrc >>> 0, true);
      dv.setUint32(8, compSize, true);
      dv.setUint32(12, uncompSize, true);
      parts.push(dd);
      offset += dd.byteLength;
    }

    const cd = new Uint8Array(46 + s.nameBytes.byteLength);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, versionMadeBy, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x21, true);
    cv.setUint32(16, entryCrc >>> 0, true);
    cv.setUint32(20, compSize, true);
    cv.setUint32(24, uncompSize, true);
    cv.setUint16(28, s.nameBytes.byteLength, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, externalAttrs >>> 0, true);
    cv.setUint32(42, localOffset >>> 0, true);
    cd.set(s.nameBytes, 46);
    cds.push(cd);
  }

  const cdOffset = offset;
  let cdSize = 0;
  for (const c of cds) cdSize += c.byteLength;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, specs.length, true);
  ev.setUint16(10, specs.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdOffset, true);

  const all = [...parts, ...cds, eocd];
  const total = all.reduce((n, b) => n + b.byteLength, 0);
  const out = new Uint8Array(total);
  let p = 0;
  for (const b of all) {
    out.set(b, p);
    p += b.byteLength;
  }
  return out;
}

interface RawTarSpec {
  name: string;
  prefix?: string;
  data?: Uint8Array;
  typeflag?: string;
  linkname?: string;
  mode?: number;
  mtimeSec?: number;
  base256Size?: boolean;
}

function writeTarHeaderBlock(spec: RawTarSpec): Uint8Array {
  const block = new Uint8Array(512);
  const writeStr = (str: string, offset: number, maxLen: number) => {
    const b = enc(str);
    block.set(b.subarray(0, maxLen), offset);
  };
  const writeOctal = (val: number, offset: number, len: number) => {
    const s = val.toString(8).padStart(len - 1, "0");
    writeStr(s, offset, len - 1);
    block[offset + len - 1] = 0;
  };

  writeStr(spec.name, 0, 100);
  writeOctal(spec.mode ?? 0o644, 100, 8);
  writeOctal(1000, 108, 8);
  writeOctal(1000, 116, 8);

  const size = spec.data?.byteLength ?? 0;
  if (spec.base256Size) {
    block[124] = 0x80;
    let rem = BigInt(size);
    for (let i = 11; i >= 1; i--) {
      block[124 + i] = Number(rem & 0xffn);
      rem >>= 8n;
    }
  } else {
    writeOctal(size, 124, 12);
  }

  writeOctal(spec.mtimeSec ?? 1_700_000_000, 136, 12);
  block.fill(0x20, 148, 156);
  block[156] = (spec.typeflag ?? "0").charCodeAt(0);
  if (spec.linkname) writeStr(spec.linkname, 157, 100);
  writeStr("ustar\0", 257, 6);
  writeStr("00", 263, 2);
  if (spec.prefix) writeStr(spec.prefix, 345, 155);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += block[i];
  const chk = sum.toString(8).padStart(6, "0");
  writeStr(chk, 148, 6);
  block[154] = 0;
  block[155] = 0x20;
  return block;
}

function buildPaxPayload(kv: Record<string, string>): Uint8Array {
  const parts: Uint8Array[] = [];
  for (const [k, v] of Object.entries(kv)) {
    const body = enc(` ${k}=${v}\n`);
    let len = body.byteLength + 1;
    while (String(len).length + body.byteLength !== len) {
      len = String(len).length + body.byteLength;
    }
    const prefix = enc(String(len));
    const rec = new Uint8Array(prefix.byteLength + body.byteLength);
    rec.set(prefix, 0);
    rec.set(body, prefix.byteLength);
    parts.push(rec);
  }
  const total = parts.reduce((n, b) => n + b.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function buildTar(specs: RawTarSpec[], opts?: { omitTerminator?: boolean }): Uint8Array {
  const chunks: Uint8Array[] = [];
  for (const s of specs) {
    chunks.push(writeTarHeaderBlock(s));
    if (s.data && s.data.byteLength > 0) {
      chunks.push(s.data);
      const rem = s.data.byteLength % 512;
      if (rem !== 0) chunks.push(new Uint8Array(512 - rem));
    }
  }
  if (!opts?.omitTerminator) {
    chunks.push(new Uint8Array(1024));
  }
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

async function buildGzipWithFname(content: Uint8Array, fname?: string): Promise<Uint8Array> {
  const gz = await gzipBytes(content);
  if (!fname) return gz;
  // Standard CompressionStream("gzip") produces a 10-byte header with FLG=0.
  // Inject FNAME flag (0x08) and null-terminated filename bytes right after byte 10.
  const nameBytes = enc(fname);
  const out = new Uint8Array(gz.byteLength + nameBytes.byteLength + 1);
  out.set(gz.subarray(0, 10), 0);
  out[3] |= 0x08;
  out.set(nameBytes, 10);
  out[10 + nameBytes.byteLength] = 0;
  out.set(gz.subarray(10), 10 + nameBytes.byteLength + 1);
  return out;
}

// ---------------------------------------------------------------------------
// 1. Conformance suite for read-only archive providers (ZIP, TAR, TAR.GZ)
// ---------------------------------------------------------------------------

runProviderConformanceSuite({
  name: "BoundArchiveProvider (ZIP read-only)",
  async setup() {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    const emptyZip = await createZipBytes([]);
    await mem.write("memory://empty.zip", emptyZip);
    const provider = await createArchiveProvider("memory://empty.zip", { registry: reg });
    return {
      provider,
      root: provider.rootPath,
      teardown: () => provider.close(),
    };
  },
});

runProviderConformanceSuite({
  name: "BoundArchiveProvider (TAR read-only)",
  async setup() {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    await mem.write("memory://empty.tar", buildTar([]));
    const provider = await createArchiveProvider("memory://empty.tar", { registry: reg });
    return {
      provider,
      root: provider.rootPath,
      teardown: () => provider.close(),
    };
  },
});

runProviderConformanceSuite({
  name: "BoundArchiveProvider (TAR.GZ read-only)",
  async setup() {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    const tgz = await gzipBytes(buildTar([]));
    await mem.write("memory://empty.tar.gz", tgz);
    const provider = await createArchiveProvider("memory://empty.tar.gz", { registry: reg });
    return {
      provider,
      root: provider.rootPath,
      teardown: () => provider.close(),
    };
  },
});

// ---------------------------------------------------------------------------
// 2. ZIP format features, edge cases, and security guards
// ---------------------------------------------------------------------------

describe("ZIP reader: stored/deflated, ZIP64, UTF-8/CP437, data descriptors, symlinks, errors", () => {
  it("parses stored, deflated, directories, UTF-8 names, and ZIP64 records with ranged reads", async () => {
    const zip = await createZipBytes(
      [
        { path: "docs", kind: "dir" },
        { path: "docs/readme.txt", data: "Hello, ZIP world!", compression: "store" },
        { path: "src/日本語.ts", data: "export const greeting = 'café 🚀';\n".repeat(40), compression: "deflate" },
        { path: "empty.txt", data: new Uint8Array(0), compression: "store" },
      ],
      { forceZip64: true }
    );

    const reader = new ZipArchiveReader(createBufferByteSource(zip, "memory://z64.zip"));
    const entries = await reader.list();
    expect(entries.map((e) => e.path)).toEqual(["docs", "docs/readme.txt", "src/日本語.ts", "empty.txt"]);
    expect(entries[1].compression).toBe("store");
    expect(entries[2].compression).toBe("deflate");

    expect(await readStreamText(await reader.read("docs/readme.txt"))).toBe("Hello, ZIP world!");
    // Ranged read on stored entry
    const slice = await readStreamBytes(await reader.read("docs/readme.txt", { offset: 7, length: 3 }));
    expect(new TextDecoder().decode(slice)).toBe("ZIP");

    // Full and ranged read on deflated UTF-8 entry
    const fullDeflated = await readStreamText(await reader.read("src/日本語.ts"));
    expect(fullDeflated).toBe("export const greeting = 'café 🚀';\n".repeat(40));
    const deflatedSlice = await readStreamBytes(await reader.read("src/日本語.ts", { offset: 7, length: 5 }));
    expect(new TextDecoder().decode(deflatedSlice)).toBe("const");

    // Empty file
    expect((await readStreamBytes(await reader.read("empty.txt"))).byteLength).toBe(0);
    await reader.close();
  });

  it("decodes CP437 filenames when UTF-8 flag bit 11 is unset and respects encoding override", async () => {
    // CP437: 0x82 = 'é', 0x81 = 'ü'
    const cp437Bytes = new Uint8Array([0x63, 0x61, 0x66, 0x82, 0x2e, 0x74, 0x78, 0x74]); // "café.txt"
    expect(decodeCp437(cp437Bytes)).toBe("café.txt");

    const zip = buildCustomZip([{ nameBytes: cp437Bytes, data: enc("espresso"), flags: 0 }]);
    const reader = new ZipArchiveReader(createBufferByteSource(zip));
    const entries = await reader.list();
    expect(entries[0].path).toBe("café.txt");
    expect(await readStreamText(await reader.read("café.txt"))).toBe("espresso");

    // UTF-8 bytes without bit 11 decoded via filenameEncoding: "utf-8" override
    const utf8Zip = buildCustomZip([{ nameBytes: enc("über.txt"), data: enc("ok"), flags: 0 }]);
    const utf8Reader = new ZipArchiveReader(createBufferByteSource(utf8Zip), {
      filenameEncoding: "utf-8",
    });
    expect((await utf8Reader.list())[0].path).toBe("über.txt");
  });

  it("handles data descriptors (flag bit 3) using central-directory sizes", async () => {
    const payload = enc("streamed with data descriptor\n".repeat(20));
    const compressed = await deflateRawBytes(payload);
    const zip = buildCustomZip([
      {
        nameBytes: enc("streamed.txt"),
        data: compressed,
        uncompressedSize: payload.byteLength,
        compressedSize: compressed.byteLength,
        compressionMethod: 8,
        crc: crc32(payload),
        useDataDescriptor: true,
      },
    ]);

    const reader = new ZipArchiveReader(createBufferByteSource(zip));
    const entries = await reader.list();
    expect(entries[0].size).toBe(payload.byteLength);
    expect(await readStreamText(await reader.read("streamed.txt"))).toBe(
      new TextDecoder().decode(payload)
    );
  });

  it("surfaces clear per-entry errors for encryption, unsupported compression, and bad CRC without blocking listing", async () => {
    const zip = buildCustomZip([
      {
        nameBytes: enc("secret.txt"),
        data: enc("ciphertext"),
        flags: 0x0001, // encrypted
      },
      {
        nameBytes: enc("bzip.txt"),
        data: enc("BZh9..."),
        compressionMethod: 12, // bzip2
      },
      {
        nameBytes: enc("zstd.txt"),
        data: enc("zstd..."),
        compressionMethod: 93, // zstd
      },
      {
        nameBytes: enc("corrupt-crc.txt"),
        data: enc("hello"),
        crc: 0xdeadbeef,
      },
      {
        nameBytes: enc("good.txt"),
        data: enc("works"),
      },
    ]);

    const reader = new ZipArchiveReader(createBufferByteSource(zip));
    const entries = await reader.list();
    expect(entries.length).toBe(5);
    expect(entries.find((e) => e.path === "secret.txt")?.encrypted).toBe(true);
    expect(entries.find((e) => e.path === "bzip.txt")?.compression).toBe("bzip2");
    expect(entries.find((e) => e.path === "zstd.txt")?.compression).toBe("zstd");

    await expect(reader.read("secret.txt")).rejects.toMatchObject({
      archiveCode: "ENCRYPTED",
      code: "EPERM",
    });
    await expect(reader.read("bzip.txt")).rejects.toMatchObject({
      archiveCode: "UNSUPPORTED_COMPRESSION",
      code: "EPERM",
    });
    await expect(reader.read("zstd.txt")).rejects.toMatchObject({
      archiveCode: "UNSUPPORTED_COMPRESSION",
      code: "EPERM",
    });
    await expect(
      reader.read("corrupt-crc.txt").then((s) => readStreamBytes(s))
    ).rejects.toMatchObject({
      archiveCode: "BAD_CRC",
      code: "EIO",
    });
    // Reading good entry still succeeds
    expect(await readStreamText(await reader.read("good.txt"))).toBe("works");
  });

  it("keeps first occurrence on duplicate entry names and records a warning", async () => {
    const zip = buildCustomZip([
      { nameBytes: enc("dup.txt"), data: enc("first") },
      { nameBytes: enc("dup.txt"), data: enc("second") },
    ]);
    const reader = new ZipArchiveReader(createBufferByteSource(zip));
    const entries = await reader.list();
    expect(entries).toHaveLength(1);
    expect(await readStreamText(await reader.read("dup.txt"))).toBe("first");
    expect(reader.warnings).toHaveLength(1);
    expect(reader.warnings[0].code).toBe("DUPLICATE_ENTRY");
  });

  it("rejects zip-slip path traversal, absolute paths, drive letters, NUL bytes, and malformed offsets", async () => {
    const badNames = [
      "../evil.txt",
      "sub/../../escape.txt",
      "/etc/passwd",
      "C:\\Windows\\system32\\cmd.exe",
      "null\0byte.txt",
    ];
    for (const bad of badNames) {
      const zip = buildCustomZip([{ nameBytes: enc(bad), data: enc("x") }]);
      const reader = new ZipArchiveReader(createBufferByteSource(zip));
      await expect(reader.list(), bad).rejects.toMatchObject({
        archiveCode: "PATH_TRAVERSAL",
        code: "EACCES",
      });
    }

    // Malformed local header offset beyond EOF
    const badOffsetZip = buildCustomZip([
      { nameBytes: enc("ok.txt"), data: enc("hi"), localOffsetOverride: 999_999 },
    ]);
    const reader = new ZipArchiveReader(createBufferByteSource(badOffsetZip));
    await expect(reader.list()).rejects.toMatchObject({
      archiveCode: "CORRUPT_ARCHIVE",
      code: "EIO",
    });
  });

  it("rejects header ratio zip bombs, entry-count bombs, and forged-header streaming bombs", async () => {
    // 1. Ratio bomb: 2 MiB of zeros compresses to ~2 KiB (~1000:1), tested with 200:1 cap
    const zeros = new Uint8Array(2 * 1024 * 1024);
    const bombZip = await createZipBytes([{ path: "zeros.bin", data: zeros, compression: "deflate" }]);
    const strictReader = new ZipArchiveReader(createBufferByteSource(bombZip), {
      limits: { maxCompressionRatio: 100 },
    });
    await expect(strictReader.list()).rejects.toMatchObject({
      archiveCode: "ZIP_BOMB",
      code: "EACCES",
    });

    // 2. Entry count limit
    const manyZip = await createZipBytes([
      { path: "a.txt", data: "1" },
      { path: "b.txt", data: "2" },
      { path: "c.txt", data: "3" },
    ]);
    const countReader = new ZipArchiveReader(createBufferByteSource(manyZip), {
      limits: { maxEntries: 2 },
    });
    await expect(countReader.list()).rejects.toMatchObject({
      archiveCode: "ZIP_BOMB",
      code: "EACCES",
    });

    // 3. Forged header streaming bomb: CD claims uncompressedSize = 10, actual deflate emits 100 KiB
    const realPayload = new Uint8Array(100 * 1024).fill(0x41);
    const realCompressed = await deflateRawBytes(realPayload);
    const forgedZip = buildCustomZip([
      {
        nameBytes: enc("forged.bin"),
        data: realCompressed,
        compressedSize: realCompressed.byteLength,
        uncompressedSize: 10, // forged!
        compressionMethod: 8,
        crc: crc32(realPayload),
      },
    ]);
    const forgedReader = new ZipArchiveReader(createBufferByteSource(forgedZip));
    await forgedReader.list();
    await expect(
      forgedReader.read("forged.bin").then((s) => readStreamBytes(s))
    ).rejects.toMatchObject({
      archiveCode: "ZIP_BOMB",
      code: "EACCES",
    });
  });

  it("exposes symlinks confined to archive root and blocks escaping symlinks and loops", async () => {
    const zip = await createZipBytes([
      { path: "dir/target.txt", data: "inside target" },
      { path: "dir/good-link.txt", kind: "symlink", linkTarget: "target.txt" },
      { path: "dir/escape-link.txt", kind: "symlink", linkTarget: "../../../../etc/passwd" },
      { path: "dir/loopA", kind: "symlink", linkTarget: "loopB" },
      { path: "dir/loopB", kind: "symlink", linkTarget: "loopA" },
    ]);

    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    await mem.write("memory://links.zip", zip);
    const provider = await createArchiveProvider("memory://links.zip", { registry: reg });

    const goodStat = await provider.stat(joinFsPath(provider.rootPath, "dir/good-link.txt"));
    expect(goodStat.kind).toBe("symlink");
    expect(goodStat.linkTarget).toBe(joinFsPath(provider.rootPath, "dir/target.txt"));
    expect(
      await readStreamText(await provider.read(joinFsPath(provider.rootPath, "dir/good-link.txt")))
    ).toBe("inside target");

    // Escaping symlink omits raw target and blocks read/follow
    const escStat = await provider.stat(joinFsPath(provider.rootPath, "dir/escape-link.txt"));
    expect(escStat.kind).toBe("symlink");
    expect(escStat.linkTarget).toBeUndefined();
    await expect(
      provider.read(joinFsPath(provider.rootPath, "dir/escape-link.txt"))
    ).rejects.toMatchObject({ code: "EACCES" });

    // Loop triggers ELOOP
    await expect(
      provider.read(joinFsPath(provider.rootPath, "dir/loopA"))
    ).rejects.toMatchObject({ code: "ELOOP" });

    // ENOTDIR when listing a file inside a populated archive
    await expect(
      provider.list(joinFsPath(provider.rootPath, "dir/target.txt"))
    ).rejects.toMatchObject({ code: "ENOTDIR" });

    await provider.close();
  });

  it("pure-JS inflateRawFallback matches deflateRawBytes output", async () => {
    const text = "The quick brown fox jumps over the lazy dog. ".repeat(120);
    const orig = enc(text);
    const deflated = await deflateRawBytes(orig);
    const inflated = inflateRawFallback(deflated);
    expect(new TextDecoder().decode(inflated)).toBe(text);
  });
});

// ---------------------------------------------------------------------------
// 3. TAR, TAR.GZ, GZ, and unsupported formats
// ---------------------------------------------------------------------------

describe("TAR, TAR.GZ, and GZ readers", () => {
  it("parses ustar prefix, GNU base-256 size, GNU long names, PAX headers, symlinks, hardlinks, devices, sparse, and truncated tar", async () => {
    const longPath = "very/deep/nested/directory/".repeat(5) + "long-filename-via-gnu.txt";
    const paxPath = "pax/unicode-日本語-ファイル-" + "x".repeat(110) + ".txt";

    const tarBytes = buildTar(
      [
        // ustar prefix + name
        { prefix: "usr/local", name: "hello.txt", data: enc("ustar content") },
        // GNU base-256 size
        { name: "base256.txt", data: enc("base256 payload"), base256Size: true },
        // GNU long name ('L')
        { name: "././@LongLink", typeflag: "L", data: enc(longPath + "\0") },
        { name: "truncated", data: enc("gnu long content") },
        // Global PAX ('g') + Per-file PAX ('x')
        { name: "pax_global", typeflag: "g", data: buildPaxPayload({ mtime: "1700000123.5" }) },
        { name: "pax_hdr", typeflag: "x", data: buildPaxPayload({ path: paxPath }) },
        { name: "short.txt", data: enc("pax content") },
        // Symlink + Hardlink
        { name: "sym-to-hello", typeflag: "2", linkname: "usr/local/hello.txt" },
        { name: "hard-to-hello", typeflag: "1", linkname: "usr/local/hello.txt" },
        // Device node (skipped with warning)
        { name: "dev/null", typeflag: "3" },
        // Sparse entry (detected as unsupported on read)
        { name: "sparse.img", typeflag: "S", data: enc("raw") },
      ],
      { omitTerminator: true } // truncated without double-zero EOF blocks!
    );

    const reader = new TarArchiveReader(createBufferByteSource(tarBytes, "memory://test.tar"));
    const entries = await reader.list();
    const byPath = new Map(entries.map((e) => [e.path, e]));

    expect(byPath.has("usr/local/hello.txt")).toBe(true);
    expect(byPath.has("base256.txt")).toBe(true);
    expect(byPath.has(longPath)).toBe(true);
    expect(byPath.has(paxPath)).toBe(true);
    expect(byPath.get("sym-to-hello")?.kind).toBe("symlink");
    expect(byPath.get("hard-to-hello")?.kind).toBe("file");
    expect(byPath.has("dev/null")).toBe(false);
    expect(reader.warnings.some((w) => w.code === "UNSUPPORTED_ENTRY_TYPE")).toBe(true);
    expect(reader.warnings.some((w) => w.code === "SPARSE_ENTRY")).toBe(true);

    expect(await readStreamText(await reader.read("usr/local/hello.txt"))).toBe("ustar content");
    expect(await readStreamText(await reader.read("base256.txt"))).toBe("base256 payload");
    expect(await readStreamText(await reader.read(longPath))).toBe("gnu long content");
    expect(await readStreamText(await reader.read(paxPath))).toBe("pax content");
    expect(await readStreamText(await reader.read("hard-to-hello"))).toBe("ustar content");

    // Sparse entry throws clear unsupported error on read
    await expect(reader.read("sparse.img")).rejects.toMatchObject({
      archiveCode: "SPARSE_UNSUPPORTED",
      code: "EPERM",
    });

    // Reject path traversal inside tar
    const evilTar = buildTar([{ name: "../../etc/shadow", data: enc("nope") }]);
    const evilReader = new TarArchiveReader(createBufferByteSource(evilTar));
    await expect(evilReader.list()).rejects.toMatchObject({
      archiveCode: "PATH_TRAVERSAL",
      code: "EACCES",
    });
  });

  it("opens .tar.gz (.tgz) and single-file .gz archives with streaming reads", async () => {
    const tar = buildTar([
      { name: "src/app.ts", data: enc("console.log('from tar.gz');\n") },
      { name: "README.md", data: enc("# TarGz\n") },
    ]);
    const tgz = await gzipBytes(tar);

    const tgzReader = new TarArchiveReader(createBufferByteSource(tgz, "memory://pkg.tar.gz"), {
      gzipped: true,
    });
    const tgzEntries = await tgzReader.list();
    expect(tgzEntries.map((e) => e.path)).toEqual(["src/app.ts", "README.md"]);
    expect(await readStreamText(await tgzReader.read("src/app.ts"))).toBe(
      "console.log('from tar.gz');\n"
    );

    // Single-file .gz with FNAME header
    const gzWithName = await buildGzipWithFname(enc("single gzipped log line\n"), "server.log");
    const gzReader = new GzipArchiveReader(createBufferByteSource(gzWithName, "memory://archive.gz"));
    const gzEntries = await gzReader.list();
    expect(gzEntries).toHaveLength(1);
    expect(gzEntries[0].path).toBe("server.log");
    expect(await readStreamText(await gzReader.read("server.log"))).toBe("single gzipped log line\n");
    const gzSlice = await readStreamBytes(await gzReader.read("server.log", { offset: 7, length: 7 }));
    expect(new TextDecoder().decode(gzSlice)).toBe("gzipped");
  });

  it("detects and clearly explains unsupported formats (.tar.bz2, .tar.xz, .7z, .rar)", async () => {
    expect(detectArchiveFormatFromPath("backup.tar.bz2")).toMatchObject({
      format: "tar.bz2",
      supported: false,
    });
    expect(detectArchiveFormatFromPath("backup.tar.xz")).toMatchObject({
      format: "tar.xz",
      supported: false,
    });
    expect(
      detectArchiveFormatFromSample(new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))
    ).toMatchObject({ format: "7z", supported: false });
    expect(
      detectArchiveFormatFromSample(new Uint8Array([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07]))
    ).toMatchObject({ format: "rar", supported: false });

    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    await mem.write("memory://archive.7z", new Uint8Array([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 0]));
    await expect(openArchiveReader("memory://archive.7z", { registry: reg })).rejects.toMatchObject({
      archiveCode: "UNSUPPORTED_FORMAT",
      code: "EPERM",
    });
  });
});

// ---------------------------------------------------------------------------
// 4. Nested archives, registry path clamping, round-trip, update, extract & cancel
// ---------------------------------------------------------------------------

describe("Nested archives, compound paths, ZIP update, extract + cancel, and engine integration", () => {
  it("clamps joinFsPath and parentFsPath at archive virtual root boundary", () => {
    const root = buildArchiveRootPath("zip", "browser://d1/bundle.zip");
    expect(root).toBe("zip+browser://d1/bundle.zip!");
    expect(joinFsPath(root, "src", "index.ts")).toBe("zip+browser://d1/bundle.zip!/src/index.ts");
    // Traversal clamped inside archive virtual root
    expect(joinFsPath("zip+browser://d1/bundle.zip!/src", "..", "..", "..", "safe.txt")).toBe(
      "zip+browser://d1/bundle.zip!/safe.txt"
    );
    expect(parentFsPath("zip+browser://d1/bundle.zip!/src/index.ts")).toBe(
      "zip+browser://d1/bundle.zip!/src"
    );
    expect(parentFsPath("zip+browser://d1/bundle.zip!/src")).toBe("zip+browser://d1/bundle.zip!");
    expect(parentFsPath("zip+browser://d1/bundle.zip!")).toBe("zip+browser://d1/bundle.zip!");

    const parsed = parseArchivePath("zip+zip+browser://d1/outer.zip!/inner.zip!/deep/file.txt");
    expect(parsed.format).toBe("zip");
    expect(parsed.archivePath).toBe("zip+browser://d1/outer.zip!/inner.zip");
    expect(parsed.entryPath).toBe("deep/file.txt");
  });

  it("opens nested archives two+ levels deep (zip->zip and zip->tar.gz) through fsRegistry", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    const innerZip = await createZipBytes([{ path: "nested/hello.txt", data: "two levels deep!" }]);
    const innerTgz = await gzipBytes(
      buildTar([{ name: "tar-inside-zip.txt", data: enc("mixed nesting works!") }])
    );
    const outerZip = await createZipBytes([
      { path: "inner.zip", data: innerZip, compression: "store" },
      { path: "sub/inner.tar.gz", data: innerTgz, compression: "store" },
    ]);
    await mem.write("memory://outer.zip", outerZip);

    // 2 levels deep: outer.zip -> inner.zip -> nested/hello.txt
    const outerRoot = buildArchiveRootPath("zip", "memory://outer.zip");
    const innerZipPath = joinFsPath(outerRoot, "inner.zip");
    const innerRoot = buildArchiveRootPath("zip", innerZipPath);
    expect(innerRoot).toBe("zip+zip+memory://outer.zip!/inner.zip!");

    const { provider: innerProv, path: deepFile } = reg.resolve(
      joinFsPath(innerRoot, "nested/hello.txt")
    );
    expect(await readStreamText(await innerProv.read(deepFile))).toBe("two levels deep!");

    // Mixed nesting: outer.zip -> sub/inner.tar.gz -> tar-inside-zip.txt
    const innerTgzRoot = buildArchiveRootPath("tar.gz", joinFsPath(outerRoot, "sub/inner.tar.gz"));
    const { provider: tgzProv, path: tgzFile } = reg.resolve(
      joinFsPath(innerTgzRoot, "tar-inside-zip.txt")
    );
    expect(await readStreamText(await tgzProv.read(tgzFile))).toBe("mixed nesting works!");
  });

  it("round-trips: create ZIP -> list -> read -> CRC check -> extract -> compareFolders & Text Compare", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    await mem.mkdir("memory://src/sub", { recursive: true });
    await mem.write("memory://src/alpha.txt", enc("line 1\nline 2\n"));
    await mem.write("memory://src/sub/beta.txt", enc("beta original\n"));

    // Compress folder to ZIP
    const compressed = await compressToZip({
      sources: [
        { path: "memory://src/alpha.txt", archiveName: "alpha.txt" },
        { path: "memory://src/sub", archiveName: "sub" },
      ],
      destinationZipPath: "memory://bundle.zip",
      compression: "deflate",
      registry: reg,
    });
    expect(compressed.entryCount).toBe(3);

    // Extract to a fresh directory
    await mem.mkdir("memory://extracted", { recursive: true });
    const zipRoot = buildArchiveRootPath("zip", "memory://bundle.zip");
    const extRes = await extractArchiveEntries({
      archiveRoot: zipRoot,
      destinationDir: "memory://extracted",
      registry: reg,
    });
    expect(extRes.extractedFiles).toBe(2);

    // Compare ZIP directly against extracted folder -> all equal!
    const cmp = await compareFolders(zipRoot, "memory://extracted", defaultFolderOptions, {
      registry: reg,
    });
    expect(cmp.stats.equal).toBe(2);
    expect(cmp.stats.different).toBe(0);
    expect(cmp.stats.left_only).toBe(0);
    expect(cmp.stats.right_only).toBe(0);

    // Text Compare opens a file inside a ZIP without extracting to disk!
    await mem.write("memory://v2.zip", await createZipBytes([{ path: "alpha.txt", data: "line 1\nline 2 modified\n" }]));
    const v2Root = buildArchiveRootPath("zip", "memory://v2.zip");
    const inlineMgr = new JobManager({ forceInline: true });
    const textJob = await startTextCompareJob({
      leftKey: joinFsPath(zipRoot, "alpha.txt"),
      rightKey: joinFsPath(v2Root, "alpha.txt"),
      rules: DEFAULT_RULES,
      manager: inlineMgr,
      cache: new ByteLruCache(),
      registry: reg,
    }).promise;
    expect(textJob.result.stats.modified_lines).toBe(1);
  });

  it("updates ZIP preserving unchanged entries, refuses encrypted updates, and requires confirmation for in-place", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    const orig = await createZipBytes([
      { path: "keep.txt", data: "unchanged content", compression: "deflate" },
      { path: "edit.txt", data: "old version", compression: "deflate" },
      { path: "drop.txt", data: "delete me", compression: "store" },
    ]);
    await mem.write("memory://orig.zip", orig);

    // Refuses in-place without confirmInPlace
    await expect(
      updateZipArchive({
        sourceArchivePath: "memory://orig.zip",
        mutations: { remove: ["drop.txt"] },
        registry: reg,
      })
    ).rejects.toMatchObject({ archiveCode: "READ_ONLY" });

    // Save to new file
    await updateZipArchive({
      sourceArchivePath: "memory://orig.zip",
      destinationArchivePath: "memory://updated.zip",
      mutations: {
        upsert: [
          { path: "edit.txt", data: "new version" },
          { path: "added.txt", data: "brand new" },
        ],
        remove: ["drop.txt"],
      },
      registry: reg,
    });

    const updatedRoot = buildArchiveRootPath("zip", "memory://updated.zip");
    const { provider } = reg.resolve(updatedRoot);
    const listed = (await provider.list(updatedRoot)).map((e) => e.name).sort();
    expect(listed).toEqual(["added.txt", "edit.txt", "keep.txt"]);
    expect(await readStreamText(await provider.read(joinFsPath(updatedRoot, "keep.txt")))).toBe(
      "unchanged content"
    );
    expect(await readStreamText(await provider.read(joinFsPath(updatedRoot, "edit.txt")))).toBe(
      "new version"
    );
    expect(await readStreamText(await provider.read(joinFsPath(updatedRoot, "added.txt")))).toBe(
      "brand new"
    );

    // Refuses update to encrypted ZIP
    const encZip = buildCustomZip([{ nameBytes: enc("enc.txt"), data: enc("xxx"), flags: 0x0001 }]);
    await mem.write("memory://enc.zip", encZip);
    await expect(
      updateZipArchive({
        sourceArchivePath: "memory://enc.zip",
        destinationArchivePath: "memory://enc-out.zip",
        mutations: { upsert: [{ path: "new.txt", data: "hi" }] },
        registry: reg,
      })
    ).rejects.toMatchObject({ archiveCode: "ENCRYPTED" });
  });

  it("cancels extraction on AbortSignal and removes partial output files and directories", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    const zip = await createZipBytes([
      { path: "sub/first.txt", data: "file one" },
      { path: "sub/second.txt", data: "file two" },
      { path: "sub/third.txt", data: "file three" },
    ]);
    await mem.write("memory://cancel.zip", zip);
    await mem.mkdir("memory://dest", { recursive: true });

    const ctrl = new AbortController();
    const archiveRoot = buildArchiveRootPath("zip", "memory://cancel.zip");

    await expect(
      extractArchiveEntries({
        archiveRoot,
        destinationDir: "memory://dest",
        registry: reg,
        signal: ctrl.signal,
        onProgress(p) {
          if (p.doneEntries >= 2) {
            ctrl.abort();
          }
        },
      })
    ).rejects.toMatchObject({ code: "ECANCELED" });

    // All partial files and newly created subdirectories were cleaned up!
    expect(await mem.list("memory://dest")).toEqual([]);
  });

  it("enforces extract overwrite protection (fail default, skip, overwrite) without half-writing", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    const zip = await createZipBytes([
      { path: "fresh.txt", data: "new file" },
      { path: "sub/existing.txt", data: "archive version" },
      { path: "other.txt", data: "archive other" },
    ]);
    await mem.write("memory://pkg.zip", zip);
    await mem.mkdir("memory://dest/sub", { recursive: true });
    await mem.write("memory://dest/sub/existing.txt", enc("user original"));
    await mem.write("memory://dest/other.txt", enc("other original"));

    const archiveRoot = buildArchiveRootPath("zip", "memory://pkg.zip");

    // 1. Default policy ("fail"): preflight catches ALL conflicts before any write
    try {
      await extractArchiveEntries({
        archiveRoot,
        destinationDir: "memory://dest",
        registry: reg,
      });
      expect.unreachable("should have thrown ArchiveConflictError");
    } catch (err) {
      expect(err).toBeInstanceOf(ArchiveConflictError);
      const conflictErr = err as ArchiveConflictError;
      expect(conflictErr.code).toBe("EEXIST");
      expect([...conflictErr.conflicts].sort()).toEqual(["other.txt", "sub/existing.txt"]);
    }
    // Nothing was half-written!
    await expect(mem.stat("memory://dest/fresh.txt")).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readStreamText(await mem.read("memory://dest/sub/existing.txt"))).toBe("user original");

    // 2. Policy "skip": extracts non-conflicting files, leaves existing intact, reports skippedPaths
    const skipRes = await extractArchiveEntries({
      archiveRoot,
      destinationDir: "memory://dest",
      onConflict: "skip",
      registry: reg,
    });
    expect(skipRes.extractedFiles).toBe(1);
    expect([...skipRes.skippedPaths].sort()).toEqual(["other.txt", "sub/existing.txt"]);
    expect(await readStreamText(await mem.read("memory://dest/fresh.txt"))).toBe("new file");
    expect(await readStreamText(await mem.read("memory://dest/sub/existing.txt"))).toBe("user original");

    // 3. Policy "overwrite": replaces existing files cleanly with no temp files left behind
    const owRes = await extractArchiveEntries({
      archiveRoot,
      destinationDir: "memory://dest",
      onConflict: "overwrite",
      registry: reg,
    });
    expect(owRes.extractedFiles).toBe(3);
    expect(owRes.skippedPaths).toEqual([]);
    expect(await readStreamText(await mem.read("memory://dest/sub/existing.txt"))).toBe("archive version");
    expect(await readStreamText(await mem.read("memory://dest/other.txt"))).toBe("archive other");
    const subEntries = (await mem.list("memory://dest/sub")).map((e) => e.name);
    expect(subEntries).toEqual(["existing.txt"]);
  });

  it("preserves pre-existing files with original bytes when extraction is cancelled mid-run", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    const zip = await createZipBytes([
      { path: "sub/existing.txt", data: "new bytes from zip" },
      { path: "sub/created-before-cancel.txt", data: "temp created" },
      { path: "sub/after-cancel.txt", data: "never reached" },
    ]);
    await mem.write("memory://midcancel.zip", zip);
    await mem.mkdir("memory://dest/sub", { recursive: true });
    await mem.write("memory://dest/sub/existing.txt", enc("precious original bytes"));

    const ctrl = new AbortController();
    const archiveRoot = buildArchiveRootPath("zip", "memory://midcancel.zip");

    // Cancel mid-extract even under onConflict: "overwrite"
    await expect(
      extractArchiveEntries({
        archiveRoot,
        destinationDir: "memory://dest",
        onConflict: "overwrite",
        registry: reg,
        signal: ctrl.signal,
        onProgress(p) {
          if (p.doneEntries >= 2) ctrl.abort();
        },
      })
    ).rejects.toMatchObject({ code: "ECANCELED" });

    // Pre-existing file MUST still exist with its exact original bytes!
    expect(await readStreamText(await mem.read("memory://dest/sub/existing.txt"))).toBe(
      "precious original bytes"
    );
    // Newly created file and any temp sibling MUST be rolled back!
    const remaining = (await mem.list("memory://dest/sub")).map((e) => e.name);
    expect(remaining).toEqual(["existing.txt"]);
  });

  it("enforces session lock and overwrite protection on extractArchiveEntries and compressToZip", async () => {
    const reg = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    reg.register(mem);
    registerArchiveProviders(reg);

    await mem.mkdir("memory://src", { recursive: true });
    await mem.write("memory://src/a.txt", enc("hello"));
    await mem.write("memory://out.zip", await createZipBytes([{ path: "old.txt", data: "original zip" }]));
    await mem.mkdir("memory://dest", { recursive: true });

    const archiveRoot = buildArchiveRootPath("zip", "memory://out.zip");

    // Locked session rejects both extract and compress at the operation layer
    await expect(
      extractArchiveEntries({
        archiveRoot,
        destinationDir: "memory://dest",
        locked: true,
        registry: reg,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);

    await expect(
      compressToZip({
        sources: [{ path: "memory://src/a.txt", archiveName: "a.txt" }],
        destinationZipPath: "memory://fresh.zip",
        locked: true,
        registry: reg,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);

    // compressToZip refuses to overwrite existing destination archive by default
    await expect(
      compressToZip({
        sources: [{ path: "memory://src/a.txt", archiveName: "a.txt" }],
        destinationZipPath: "memory://out.zip",
        registry: reg,
      })
    ).rejects.toBeInstanceOf(ArchiveConflictError);

    // Original archive untouched
    const { provider } = reg.resolve(archiveRoot);
    expect((await provider.list(archiveRoot)).map((e) => e.name)).toEqual(["old.txt"]);

    // compressToZip overwrites cleanly when overwrite: true
    await compressToZip({
      sources: [{ path: "memory://src/a.txt", archiveName: "a.txt" }],
      destinationZipPath: "memory://out.zip",
      overwrite: true,
      registry: reg,
    });
    expect((await provider.list(archiveRoot)).map((e) => e.name)).toEqual(["a.txt"]);
  });

  it("keeps src/lib/fs/archive/ worker-safe (no React, DOM, window, localStorage, or node:* imports)", () => {
    const dir = join(__dirname, "..");
    const files: string[] = [];
    for (const name of readdirSync(dir)) {
      if (name === "__tests__") continue;
      const full = join(dir, name);
      if (statSync(full).isFile() && name.endsWith(".ts")) files.push(full);
    }
    expect(files.length).toBeGreaterThanOrEqual(8);
    const forbidden = [
      /from\s+["']react["']/,
      /from\s+["']node:/,
      /\bwindow\b/,
      /\bdocument\b/,
      /\blocalStorage\b/,
    ];
    for (const f of files) {
      const code = readFileSync(f, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      for (const re of forbidden) {
        expect(code, `${f} matched ${re}`).not.toMatch(re);
      }
    }
  });
});

// Sanity re-export check for FsError / FsPath / BoundArchiveProvider types
export type _CheckTypes = [FsPath, BoundArchiveProvider, FsError, ArchiveError];
