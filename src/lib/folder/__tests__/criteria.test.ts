import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  Crc32,
  DEFAULT_FOLDER_CRITERIA,
  FolderCriteriaCache,
  aggregateFolderChildren,
  buildEntrySideInfo,
  combineVerdict,
  compareAttributes,
  compareTimestamps,
  compareVersionInfo,
  crc32Bytes,
  crc32Stream,
  evaluateQuickTest,
  extractVersionInfo,
  folderStatusFrom,
  formatCrc32,
  mergeFolderCriteria,
  parseVsVersionInfo,
  resolveEffectiveContentMethod,
  sanitizeFolderCriteria,
  shouldRunContentTest,
  type EntrySideInfo,
  type FolderCriteria,
} from "../index";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import { ByteLruCache, JobManager, isCancelledError, startFolderScanJob } from "@/lib/jobs";
import {
  DefaultProviderRegistry,
  MemoryProvider,
  bytesToStream,
  joinFsPath,
  type FileSystemProvider,
  type FsCapability,
  type FsDirEntry,
  type FsPath,
  type FsStat,
} from "@/lib/fs";
import type { FolderEntry } from "@/types";

const enc = (s: string) => new TextEncoder().encode(s);

function flatten(entries: FolderEntry[]): FolderEntry[] {
  const out: FolderEntry[] = [];
  for (const e of entries) {
    out.push(e);
    out.push(...flatten(e.children));
  }
  return out;
}

/**
 * Build a minimal valid Windows PE32 or PE32+ binary containing a `.rsrc` section
 * with a real `VS_VERSIONINFO` resource (`VS_FIXEDFILEINFO` + `StringFileInfo`).
 */
function buildSyntheticPeWithVersion(opts: {
  pe64?: boolean;
  fileVerTuple?: [number, number, number, number];
  prodVerTuple?: [number, number, number, number];
  strings?: Record<string, string>;
}): Uint8Array {
  const writeU16 = (arr: number[], v: number) => {
    arr.push(v & 0xff, (v >>> 8) & 0xff);
  };
  const writeU32 = (arr: number[], v: number) => {
    arr.push(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff);
  };
  const writeUtf16Z = (arr: number[], s: string) => {
    for (let i = 0; i < s.length; i++) writeU16(arr, s.charCodeAt(i));
    writeU16(arr, 0);
  };
  const pad4 = (arr: number[]) => {
    while (arr.length % 4 !== 0) arr.push(0);
  };

  // Build String entries
  const strEntries: number[] = [];
  for (const [k, v] of Object.entries(opts.strings ?? {})) {
    const entry: number[] = [];
    writeU16(entry, 0); // wLength placeholder
    writeU16(entry, v.length + 1); // wValueLength in UTF-16 chars
    writeU16(entry, 1); // wType = 1 (text)
    writeUtf16Z(entry, k);
    pad4(entry);
    writeUtf16Z(entry, v);
    const len = entry.length;
    entry[0] = len & 0xff;
    entry[1] = (len >>> 8) & 0xff;
    pad4(entry);
    strEntries.push(...entry);
  }

  // StringTable ("040904B0")
  const strTable: number[] = [];
  writeU16(strTable, 0);
  writeU16(strTable, 0);
  writeU16(strTable, 1);
  writeUtf16Z(strTable, "040904B0");
  pad4(strTable);
  strTable.push(...strEntries);
  strTable[0] = strTable.length & 0xff;
  strTable[1] = (strTable.length >>> 8) & 0xff;
  pad4(strTable);

  // StringFileInfo
  const sfi: number[] = [];
  writeU16(sfi, 0);
  writeU16(sfi, 0);
  writeU16(sfi, 1);
  writeUtf16Z(sfi, "StringFileInfo");
  pad4(sfi);
  sfi.push(...strTable);
  sfi[0] = sfi.length & 0xff;
  sfi[1] = (sfi.length >>> 8) & 0xff;
  pad4(sfi);

  // VS_FIXEDFILEINFO (52 bytes)
  const [f0, f1, f2, f3] = opts.fileVerTuple ?? [1, 2, 3, 4];
  const [p0, p1, p2, p3] = opts.prodVerTuple ?? [1, 2, 0, 0];
  const ffi: number[] = [];
  writeU32(ffi, 0xfeef04bd); // dwSignature
  writeU32(ffi, 0x00010000); // dwStrucVersion
  writeU32(ffi, ((f0 << 16) | f1) >>> 0);
  writeU32(ffi, ((f2 << 16) | f3) >>> 0);
  writeU32(ffi, ((p0 << 16) | p1) >>> 0);
  writeU32(ffi, ((p2 << 16) | p3) >>> 0);
  while (ffi.length < 52) ffi.push(0);

  // VS_VERSION_INFO root
  const vs: number[] = [];
  writeU16(vs, 0);
  writeU16(vs, 52); // wValueLength
  writeU16(vs, 0); // binary
  writeUtf16Z(vs, "VS_VERSION_INFO");
  pad4(vs);
  vs.push(...ffi);
  pad4(vs);
  vs.push(...sfi);
  vs[0] = vs.length & 0xff;
  vs[1] = (vs.length >>> 8) & 0xff;

  // Build 3-level resource directory inside `.rsrc` at RVA 0x2000, file offset 0x400
  const rsrcRva = 0x2000;
  const rsrcFileOff = 0x400;
  // Layout inside .rsrc:
  // 0x00: Level 1 dir (16) + 1 entry (8) = 24 bytes (points to 0x20)
  // 0x20: Level 2 dir (16) + 1 entry (8) = 24 bytes (points to 0x40)
  // 0x40: Level 3 dir (16) + 1 entry (8) = 24 bytes (points to 0x60)
  // 0x60: IMAGE_RESOURCE_DATA_ENTRY (16 bytes) -> DataRVA = 0x2080, Size = vs.length
  // 0x80: VS_VERSION_INFO bytes
  const rsrc = new Uint8Array(0x80 + vs.length);
  const dv = new DataView(rsrc.buffer);
  // Level 1: 1 ID entry (RT_VERSION = 16 -> subdir at 0x20)
  dv.setUint16(14, 1, true);
  dv.setUint32(16, 16, true);
  dv.setUint32(20, 0x80000020, true);
  // Level 2: 1 ID entry (ID 1 -> subdir at 0x40)
  dv.setUint16(0x20 + 14, 1, true);
  dv.setUint32(0x20 + 16, 1, true);
  dv.setUint32(0x20 + 20, 0x80000040, true);
  // Level 3: 1 ID entry (Lang 0x0409 -> data entry at 0x60)
  dv.setUint16(0x40 + 14, 1, true);
  dv.setUint32(0x40 + 16, 0x0409, true);
  dv.setUint32(0x40 + 20, 0x60, true);
  // IMAGE_RESOURCE_DATA_ENTRY
  dv.setUint32(0x60, rsrcRva + 0x80, true);
  dv.setUint32(0x64, vs.length, true);
  rsrc.set(vs, 0x80);

  const pe = new Uint8Array(rsrcFileOff + rsrc.byteLength);
  const peView = new DataView(pe.buffer);
  // DOS header ("MZ", e_lfanew = 0x80)
  pe[0] = 0x4d;
  pe[1] = 0x5a;
  peView.setUint32(0x3c, 0x80, true);

  // PE signature + COFF header at 0x80
  pe[0x80] = 0x50;
  pe[0x81] = 0x45;
  peView.setUint16(0x80 + 6, 1, true); // NumberOfSections = 1
  const optSize = opts.pe64 ? 240 : 224;
  peView.setUint16(0x80 + 20, optSize, true);

  // Optional header at 0x98
  const optOff = 0x80 + 24;
  peView.setUint16(optOff, opts.pe64 ? 0x020b : 0x010b, true);
  const numDdOff = opts.pe64 ? 108 : 92;
  const rsrcDdOff = opts.pe64 ? 112 + 16 : 96 + 16;
  peView.setUint32(optOff + numDdOff, 16, true);
  peView.setUint32(optOff + rsrcDdOff, rsrcRva, true);
  peView.setUint32(optOff + rsrcDdOff + 4, rsrc.byteLength, true);

  // Section header ".rsrc"
  const secOff = optOff + optSize;
  pe.set(enc(".rsrc"), secOff);
  peView.setUint32(secOff + 8, rsrc.byteLength, true); // VirtualSize
  peView.setUint32(secOff + 12, rsrcRva, true); // VirtualAddress
  peView.setUint32(secOff + 16, rsrc.byteLength, true); // SizeOfRawData
  peView.setUint32(secOff + 20, rsrcFileOff, true); // PointerToRawData

  pe.set(rsrc, rsrcFileOff);
  return pe;
}

describe("CRC-32 streaming engine", () => {
  it("matches standard IEEE 802.3 test vectors", async () => {
    expect(crc32Bytes(enc("123456789"))).toBe(0xcbf43926);
    expect(crc32Bytes(new Uint8Array(0))).toBe(0x00000000);

    // Multi-chunk update equals single-shot digest
    const c = new Crc32();
    c.update(enc("1234"));
    c.update(enc("56789"));
    expect(c.digest()).toBe(0xcbf43926);

    // Streaming with tiny chunks produces exact digest
    const stream = bytesToStream(enc("123456789"), { chunkSize: 2 });
    expect(await crc32Stream(stream)).toBe(0xcbf43926);

    // Display formatting never fabricates CRC when absent
    expect(formatCrc32(undefined)).toBe("—");
    expect(formatCrc32(0xcbf43926)).toBe("CBF43926");
  });

  it("cancels mid-stream via AbortSignal", async () => {
    const ctrl = new AbortController();
    let chunks = 0;
    const slowStream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        chunks++;
        if (chunks === 2) ctrl.abort();
        controller.enqueue(new Uint8Array(1024));
      },
    });
    await expect(crc32Stream(slowStream, ctrl.signal)).rejects.toThrow(/cancelled/i);
    expect(chunks).toBeLessThanOrEqual(2);
  });

  it("caches CRC-32 by (provider, path, size, mtime) and evicts LRU under cap", () => {
    const cache = new FolderCriteriaCache(2);
    cache.setCrc("memory", "memory://a", 10, 1000, 0x11111111);
    cache.setCrc("memory", "memory://b", 20, 2000, 0x22222222);
    // Touch a so b becomes oldest
    expect(cache.getCrc("memory", "memory://a", 10, 1000)).toBe(0x11111111);
    cache.setCrc("memory", "memory://c", 30, 3000, 0x33333333);
    expect(cache.getCrc("memory", "memory://b", 20, 2000)).toBeUndefined();
    expect(cache.getCrc("memory", "memory://a", 10, 1000)).toBe(0x11111111);
    // Changed mtime invalidates lookup
    expect(cache.getCrc("memory", "memory://a", 10, 1001)).toBeUndefined();
    expect(cache.stats().crcEntries).toBe(2);
  });
});

describe("Timestamp tolerance, DST, and timezone handling", () => {
  it("handles exact tolerance boundaries including FAT/exFAT 2-second skew", () => {
    const test = { enabled: true, toleranceMs: 2000, ignoreDst: false, timezone: "utc" as const };
    expect(compareTimestamps(10_000, 12_000, test).result).toBe("equal");
    expect(compareTimestamps(12_000, 10_000, test).result).toBe("equal");
    expect(compareTimestamps(12_001, 10_000, test).result).toBe("left_newer");
    expect(compareTimestamps(10_000, 12_001, test).result).toBe("right_newer");
  });

  it("normalizes 1-hour DST fall-back ambiguous timestamps when ignoreDst is true", () => {
    // 2025-11-02 01:30 America/New_York occurs twice: 05:30Z (EDT, UTC-4) and 06:30Z (EST, UTC-5)
    const edt = Date.UTC(2025, 10, 2, 5, 30, 0);
    const est = Date.UTC(2025, 10, 2, 6, 30, 0);

    const strictUtc = compareTimestamps(edt, est, {
      enabled: true,
      toleranceMs: 2000,
      ignoreDst: false,
      timezone: "utc",
      sessionTimezone: "America/New_York",
    });
    expect(strictUtc.result).toBe("right_newer");

    const dstUtc = compareTimestamps(edt, est, {
      enabled: true,
      toleranceMs: 2000,
      ignoreDst: true,
      timezone: "utc",
      sessionTimezone: "America/New_York",
    });
    expect(dstUtc.result).toBe("equal");
    expect(dstUtc.dstAdjusted).toBe(true);

    // Local wall-clock compares wall fields (both are 01:30:00)
    const localWall = compareTimestamps(edt, est, {
      enabled: true,
      toleranceMs: 2000,
      ignoreDst: false,
      timezone: "local",
      sessionTimezone: "America/New_York",
    });
    expect(localWall.result).toBe("equal");
  });

  it("handles DST spring-forward boundary in local vs utc modes and never masks non-DST 1-hour diffs", () => {
    // 2025-03-09 01:59:59 EST (06:59:59Z) vs 03:00:00 EDT (07:00:00Z): 1 second apart in UTC, 1h+1s apart in local wall clock
    const before = Date.UTC(2025, 2, 9, 6, 59, 59);
    const after = Date.UTC(2025, 2, 9, 7, 0, 0);

    expect(
      compareTimestamps(before, after, {
        enabled: true,
        toleranceMs: 2000,
        ignoreDst: false,
        timezone: "utc",
        sessionTimezone: "America/New_York",
      }).result
    ).toBe("equal");

    expect(
      compareTimestamps(before, after, {
        enabled: true,
        toleranceMs: 2000,
        ignoreDst: false,
        timezone: "local",
        sessionTimezone: "America/New_York",
      }).result
    ).toBe("right_newer");

    const localDst = compareTimestamps(before, after, {
      enabled: true,
      toleranceMs: 2000,
      ignoreDst: true,
      timezone: "local",
      sessionTimezone: "America/New_York",
    });
    expect(localDst.result).toBe("equal");
    expect(localDst.dstAdjusted).toBe(true);

    // Non-DST timezone (UTC): 1-hour difference is NEVER ignored
    expect(
      compareTimestamps(Date.UTC(2025, 6, 1, 10, 0, 0), Date.UTC(2025, 6, 1, 11, 0, 0), {
        enabled: true,
        toleranceMs: 2000,
        ignoreDst: true,
        timezone: "utc",
        sessionTimezone: "UTC",
      }).result
    ).toBe("right_newer");
  });
});

describe("Attributes and Unix metadata", () => {
  it("compares Unix mode, uid, gid independently and masks Windows attrs", () => {
    const a = { mode: 0o100644, uid: 1000, gid: 1000, attrs: 0x21 }; // RO + ARCHIVE
    const b = { mode: 0o100755, uid: 1000, gid: 2000, attrs: 0x01 }; // RO only

    const modeOnly = compareAttributes(a, b, { enabled: true, unixMode: true, uid: false, gid: false, windowsMask: 0 });
    expect(modeOnly?.metadata).toEqual({ result: "different", fields: ["mode"] });

    const uidOnly = compareAttributes(a, b, { enabled: true, unixMode: false, uid: true, gid: false, windowsMask: 0 });
    expect(uidOnly?.metadata).toEqual({ result: "equal", fields: [] });

    const gidOnly = compareAttributes(a, b, { enabled: true, unixMode: false, uid: false, gid: true, windowsMask: 0 });
    expect(gidOnly?.metadata).toEqual({ result: "different", fields: ["gid"] });

    // Only comparing READONLY bit (0x01) ignores ARCHIVE bit (0x20)
    const winRoOnly = compareAttributes(a, b, { enabled: true, unixMode: false, uid: false, gid: false, windowsMask: 0x01 });
    expect(winRoOnly?.metadata).toEqual({ result: "equal", fields: [] });

    const winRoArchive = compareAttributes(a, b, { enabled: true, unixMode: false, uid: false, gid: false, windowsMask: 0x21 });
    expect(winRoArchive?.metadata).toEqual({ result: "different", fields: ["attrs"] });
  });

  it("marks missing provider metadata (browser provider) as unsupported, never different", () => {
    const browserSide = { mode: undefined, uid: undefined, gid: undefined, attrs: undefined };
    const out = compareAttributes(browserSide, browserSide, {
      enabled: true,
      unixMode: true,
      uid: true,
      gid: true,
      windowsMask: 0,
    });
    expect(out?.metadata.result).toBe("unsupported");
    expect(out?.metadata.fields).toEqual(["mode", "uid", "gid"]);
  });
});

describe("Criteria decision matrix (quick x content x override)", () => {
  const sameMeta: EntrySideInfo = buildEntrySideInfo({ size: 100, mtimeMs: 10_000, mode: 0o644 });
  const newerMeta: EntrySideInfo = buildEntrySideInfo({ size: 100, mtimeMs: 20_000, mode: 0o644 });
  const diffModeMeta: EntrySideInfo = buildEntrySideInfo({ size: 100, mtimeMs: 10_000, mode: 0o755 });

  it("enforces contentWhen and overrideQuick combinations", () => {
    // 1. quick=different (mtime), contentWhen=if-quick-same -> content skipped -> right_newer
    const c1 = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      content: "binary",
      contentWhen: "if-quick-same",
      overrideQuick: false,
    });
    const q1 = evaluateQuickTest(sameMeta, newerMeta, c1);
    expect(q1.status).toBe("right_newer");
    expect(shouldRunContentTest(q1, c1)).toBe(false);
    expect(combineVerdict(q1, undefined, c1).status).toBe("right_newer");

    // 2. quick=different (mtime), contentWhen=always, content=equal, overrideQuick=false -> keeps right_newer + three-way summary
    const c2 = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      content: "binary",
      contentWhen: "always",
      overrideQuick: false,
    });
    expect(shouldRunContentTest(q1, c2)).toBe(true);
    const v2 = combineVerdict(q1, { result: "equal", method: "binary" }, c2);
    expect(v2.status).toBe("right_newer");
    expect(v2.detail.overridden).toBeUndefined();
    expect(v2.detail.verdictSummary).toMatch(/same content, different timestamp/);

    // 3. quick=different (mtime), contentWhen=always, content=equal, overrideQuick=true -> equal + overridden=true
    const c3 = mergeFolderCriteria(c2, { overrideQuick: true });
    const v3 = combineVerdict(q1, { result: "equal", method: "binary" }, c3);
    expect(v3.status).toBe("equal");
    expect(v3.detail.overridden).toBe(true);

    // 4. quick=different (mode), content=equal, overrideQuick=false -> three-way verdict: "same content, different metadata (mode)"
    const c4 = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      quick: { attributes: { enabled: true, unixMode: true, uid: false, gid: false, windowsMask: 0 } },
      content: "binary",
      contentWhen: "always",
      overrideQuick: false,
    });
    const q4 = evaluateQuickTest(sameMeta, diffModeMeta, c4);
    expect(q4.status).toBe("different");
    const v4 = combineVerdict(q4, { result: "equal", method: "binary" }, c4);
    expect(v4.status).toBe("different");
    expect(v4.detail.verdictSummary).toBe("same content, different metadata (mode)");

    // 5. contentWhen=if-quick-different -> skips content when quick matches
    const c5 = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      content: "crc32",
      contentWhen: "if-quick-different",
    });
    const qEq = evaluateQuickTest(sameMeta, sameMeta, c5);
    expect(shouldRunContentTest(qEq, c5)).toBe(false);
    expect(shouldRunContentTest(q1, c5)).toBe(true);

    // 6. auto threshold switches from binary (< 64 MiB) to crc32 (>= 64 MiB)
    expect(resolveEffectiveContentMethod(DEFAULT_FOLDER_CRITERIA, 1024, 1024)).toBe("binary");
    expect(resolveEffectiveContentMethod(DEFAULT_FOLDER_CRITERIA, 64 * 1024 * 1024, 64 * 1024 * 1024)).toBe("crc32");
  });

  it("sanitizes persisted criteria objects safely", () => {
    const clean = sanitizeFolderCriteria({
      quick: {
        size: false,
        mtime: { enabled: true, toleranceMs: 5000, ignoreDst: true, timezone: "local" },
        caseSensitiveNames: true,
        attributes: { enabled: true, unixMode: true, uid: true, gid: false },
      },
      content: "crc32",
      contentWhen: "always",
      overrideQuick: true,
      followSymlinks: "within-root",
      ignoreProtectedOsFiles: true,
    });
    expect(clean?.content).toBe("crc32");
    expect(clean?.quick.mtime.toleranceMs).toBe(5000);
    expect(clean?.quick.mtime.ignoreDst).toBe(true);
    expect(clean?.followSymlinks).toBe("within-root");
    expect(sanitizeFolderCriteria("invalid")).toBeUndefined();
  });
});

describe("PE VS_VERSIONINFO and macOS Info.plist version extraction", () => {
  it("extracts version info from PE32 and PE32+ binaries via bounded range reads", async () => {
    for (const pe64 of [false, true]) {
      const pe = buildSyntheticPeWithVersion({
        pe64,
        fileVerTuple: [2, 5, 1, 9],
        prodVerTuple: [2, 5, 0, 0],
        strings: {
          FileVersion: "2.5.1.9",
          ProductVersion: "2.5.0",
          CompanyName: "TwinCraft Labs",
          ProductName: "TwinCraft Tool",
          LegalCopyright: "Copyright 2026",
        },
      });
      let readCalls = 0;
      const info = await extractVersionInfo(
        {
          path: "memory://app.exe",
          name: "app.exe",
          kind: "file",
          size: pe.byteLength,
          mtimeMs: 0,
          readable: true,
          writable: false,
        },
        async (offset, length) => {
          readCalls++;
          return pe.subarray(offset, offset + length);
        }
      );
      expect(readCalls).toBeGreaterThan(0);
      expect(info).toMatchObject({
        fileVersion: "2.5.1.9",
        productVersion: "2.5.0",
        company: "TwinCraft Labs",
        product: "TwinCraft Tool",
        copyright: "Copyright 2026",
      });
    }
    expect(parseVsVersionInfo(new Uint8Array(4))).toBeNull();
  });

  it("extracts macOS Info.plist version info and returns unknown when version info is absent", async () => {
    const plist = enc(`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleVersion</key><string>420</string>
  <key>CFBundleShortVersionString</key><string>3.1.0</string>
  <key>CFBundleName</key><string>TwinCraft</string>
</dict></plist>`);

    const info = await extractVersionInfo(
      {
        path: "memory://Info.plist",
        name: "Info.plist",
        kind: "file",
        size: plist.byteLength,
        mtimeMs: 0,
        readable: true,
        writable: false,
      },
      async (off, len) => plist.subarray(off, off + len)
    );
    expect(info?.fileVersion).toBe("420");
    expect(info?.productVersion).toBe("3.1.0");
    expect(info?.product).toBe("TwinCraft");

    // Missing version info yields "unknown", not "different"
    expect(compareVersionInfo(null, null).result).toBe("unknown");
    expect(compareVersionInfo(info, null).result).toBe("unknown");
    expect(compareVersionInfo(info, { ...info, product: "Other" }, ["fileVersion", "productVersion"]).result).toBe("equal");
    expect(compareVersionInfo(info, { ...info, product: "Other" }, ["fileVersion", "product"]).result).toBe("different");
  });
});

describe("End-to-end provider criteria engine (symlinks, errors, rules, CRC, version, quick-only)", () => {
  it("never calls provider.read() during a quick-only scan", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);
    await mem.mkdir("memory://L", { recursive: true });
    await mem.mkdir("memory://R", { recursive: true });
    await mem.write("memory://L/a.txt", enc("hello"));
    await mem.write("memory://R/a.txt", enc("world")); // same size 5 bytes!
    mem.setMeta("memory://L/a.txt", { mtimeMs: 5000 });
    mem.setMeta("memory://R/a.txt", { mtimeMs: 5000 });

    const readSpy = vi.spyOn(mem, "read");
    const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, { content: "none" });
    const res = await compareFolders(
      "memory://L",
      "memory://R",
      { ...defaultFolderOptions, criteria, respect_gitignore: false },
      { registry, cache: new FolderCriteriaCache() }
    );

    expect(readSpy).not.toHaveBeenCalled();
    expect(res.entries[0].status).toBe("equal");
    expect(res.entries[0].left?.crc32).toBeUndefined();
    expect(res.entries[0].detail?.method).toBe("size");
  });

  it("handles symlink modes (never, within-root, always), broken links, and cycles without crashing", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);

    await mem.mkdir("memory://L/sub", { recursive: true });
    await mem.mkdir("memory://R/sub", { recursive: true });
    await mem.write("memory://L/target.txt", enc("same-data"));
    await mem.write("memory://R/target.txt", enc("same-data"));
    mem.setMeta("memory://L/target.txt", { mtimeMs: 1000 });
    mem.setMeta("memory://R/target.txt", { mtimeMs: 1000 });

    // Matching valid symlink
    mem.addSymlink("memory://L/good.lnk", "target.txt");
    mem.addSymlink("memory://R/good.lnk", "target.txt");
    // Broken symlink
    mem.addSymlink("memory://L/broken.lnk", "missing.txt");
    mem.addSymlink("memory://R/broken.lnk", "missing.txt");
    // Symlink loop
    mem.addSymlink("memory://L/loopA.lnk", "loopB.lnk");
    mem.addSymlink("memory://L/loopB.lnk", "loopA.lnk");
    // Directory cycle symlink
    mem.addSymlink("memory://L/sub/back", "..");

    // 1. followSymlinks: "never" -> symlinks compared as links, targets not read
    const neverCriteria: FolderCriteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      followSymlinks: "never",
      content: "binary",
      contentWhen: "always",
      overrideQuick: true,
    });
    const neverRes = await compareFolders(
      "memory://L",
      "memory://R",
      { ...defaultFolderOptions, criteria: neverCriteria, respect_gitignore: false },
      { registry, cache: new FolderCriteriaCache() }
    );
    const byNever = new Map(flatten(neverRes.entries).map((e) => [e.relative_path, e]));
    expect(byNever.get("good.lnk")?.left?.kind).toBe("symlink");
    expect(byNever.get("good.lnk")?.status).toBe("different"); // targets memory://L/target.txt vs memory://R/target.txt
    expect(byNever.get("broken.lnk")?.left?.kind).toBe("symlink");

    // 2. followSymlinks: "within-root" -> valid followed & equal, broken -> error (ENOENT), loop -> error (ELOOP)
    const withinCriteria: FolderCriteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      followSymlinks: "within-root",
      content: "binary",
      contentWhen: "always",
      overrideQuick: true,
    });
    const withinRes = await compareFolders(
      "memory://L",
      "memory://R",
      { ...defaultFolderOptions, criteria: withinCriteria, respect_gitignore: false },
      { registry, cache: new FolderCriteriaCache() }
    );
    const byWithin = new Map(flatten(withinRes.entries).map((e) => [e.relative_path, e]));
    expect(byWithin.get("good.lnk")?.status).toBe("equal");
    expect(byWithin.get("broken.lnk")?.status).toBe("error");
    expect(byWithin.get("broken.lnk")?.detail?.error?.code).toBe("ENOENT");
    expect(byWithin.get("loopA.lnk")?.status).toBe("error");
    expect(byWithin.get("loopA.lnk")?.detail?.error?.code).toBe("ELOOP");
    // Directory cycle detected and rolled up into folder_error
    expect(byWithin.get("sub/back")?.status).toBe("error");
    expect(byWithin.get("sub/back")?.detail?.error?.code).toBe("ELOOP");
    expect(byWithin.get("sub")?.status).toBe("folder_error");
  });

  it("isolates per-file read errors without aborting the scan and rolls up folder_error", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);

    await mem.mkdir("memory://L/dir", { recursive: true });
    await mem.mkdir("memory://R/dir", { recursive: true });
    await mem.write("memory://L/dir/ok.txt", enc("same"));
    await mem.write("memory://R/dir/ok.txt", enc("same"));
    await mem.write("memory://L/dir/bad.txt", enc("secret"));
    await mem.write("memory://R/dir/bad.txt", enc("secret"));
    mem.addFault({ op: "read", match: "L/dir/bad.txt", errorCode: "EACCES", message: "Access denied" });

    const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
      content: "crc32",
      contentWhen: "always",
      overrideQuick: true,
    });
    const res = await compareFolders(
      "memory://L",
      "memory://R",
      { ...defaultFolderOptions, criteria, respect_gitignore: false },
      { registry, cache: new FolderCriteriaCache() }
    );
    const byPath = new Map(flatten(res.entries).map((e) => [e.relative_path, e]));
    expect(byPath.get("dir/ok.txt")?.status).toBe("equal");
    expect(byPath.get("dir/ok.txt")?.left?.crc32).toBe(crc32Bytes(enc("same")));
    expect(byPath.get("dir/bad.txt")?.status).toBe("error");
    expect(byPath.get("dir/bad.txt")?.detail?.error?.code).toBe("EACCES");
    expect(byPath.get("dir")?.status).toBe("folder_error");
    expect(res.stats.errors).toBe(1);

    // Same behavior through startFolderScanJob
    const jobRes = await startFolderScanJob({
      leftKey: "memory://L",
      rightKey: "memory://R",
      options: { ...defaultFolderOptions, criteria, respect_gitignore: false },
      manager: new JobManager({ forceInline: true }),
      cache: new ByteLruCache(),
      criteriaCache: new FolderCriteriaCache(),
      registry,
    }).promise;
    const jobByPath = new Map(flatten(jobRes.entries).map((e) => [e.relative_path, e]));
    expect(jobByPath.get("dir/ok.txt")?.status).toBe("equal");
    expect(jobByPath.get("dir/bad.txt")?.status).toBe("error");
    expect(jobByPath.get("dir")?.status).toBe("folder_error");
  });

  it("supports rules-based comment ignoring, symmetric format fallback, version mode, and browser unsupported metadata", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider();
    registry.register(mem);

    const peV1 = buildSyntheticPeWithVersion({ strings: { FileVersion: "1.0.0.0", ProductVersion: "1.0" } });
    const peV2 = buildSyntheticPeWithVersion({ strings: { FileVersion: "2.0.0.0", ProductVersion: "1.0" } });

    await mem.mkdir("memory://L", { recursive: true });
    await mem.mkdir("memory://R", { recursive: true });
    await mem.write("memory://L/code.ts", enc("const x = 1; // note\n"));
    await mem.write("memory://R/code.ts", enc("const x = 1;\n"));
    await mem.write("memory://L/tool.exe", peV1);
    await mem.write("memory://R/tool.exe", peV2);
    await mem.write("memory://L/readme.txt", enc("plain text"));
    await mem.write("memory://R/readme.txt", enc("plain text"));
    // Symmetric format mismatch: same extensionless name, PNG magic on left vs UTF-8 text on right
    await mem.write("memory://L/mystery", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    await mem.write("memory://R/mystery", enc("plain text"));

    // Rules-based mode with ignore comments
    const rulesRes = await compareFolders(
      "memory://L",
      "memory://R",
      {
        ...defaultFolderOptions,
        criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
          content: "rules",
          contentWhen: "always",
          overrideQuick: true,
        }),
        rules: { comments: "ignore" },
        respect_gitignore: false,
      },
      { registry, cache: new FolderCriteriaCache() }
    );
    const rulesMap = new Map(rulesRes.entries.map((e) => [e.relative_path, e]));
    expect(rulesMap.get("code.ts")?.status).toBe("equal");
    expect(rulesMap.get("mystery")?.status).toBe("different");
    expect(rulesMap.get("mystery")?.detail?.content?.reason).toMatch(/format mismatch/i);

    // Version mode: PE differs, plain text without version info -> unknown (not different!)
    const verRes = await compareFolders(
      "memory://L",
      "memory://R",
      {
        ...defaultFolderOptions,
        criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
          content: "version",
          contentWhen: "always",
          overrideQuick: true,
        }),
        respect_gitignore: false,
      },
      { registry, cache: new FolderCriteriaCache() }
    );
    const verMap = new Map(verRes.entries.map((e) => [e.relative_path, e]));
    expect(verMap.get("tool.exe")?.status).toBe("different");
    expect(verMap.get("tool.exe")?.left?.version?.fileVersion).toBe("1.0.0.0");
    expect(verMap.get("tool.exe")?.right?.version?.fileVersion).toBe("2.0.0.0");
    expect(verMap.get("readme.txt")?.status).toBe("unknown");
    expect(verRes.stats.unknown).toBeGreaterThanOrEqual(1);

    // Browser-like provider without mode/uid/gid skips metadata gracefully
    const minimalBrowserLike: FileSystemProvider = {
      id: "browser-sim",
      label: "Browser Sim",
      scheme: "bsim",
      capabilities: new Set<FsCapability>(["read", "list", "stat"]),
      async stat(p: FsPath): Promise<FsStat> {
        const isFile = p.endsWith(".txt");
        return {
          path: p,
          name: p.split("/").pop() ?? "root",
          kind: isFile ? "file" : "dir",
          size: isFile ? 4 : 0,
          mtimeMs: 1000,
          readable: true,
          writable: false,
        };
      },
      async list(p: FsPath): Promise<FsDirEntry[]> {
        return [{ name: "a.txt", path: joinFsPath(p, "a.txt"), kind: "file", size: 4, mtimeMs: 1000 }];
      },
      async read() {
        return bytesToStream(enc("same"));
      },
    };
    registry.register(minimalBrowserLike);

    const browserRes = await compareFolders(
      "bsim://L",
      "bsim://R",
      {
        ...defaultFolderOptions,
        criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, {
          quick: { attributes: { enabled: true, unixMode: true, uid: true, gid: true, windowsMask: 0 } },
          content: "binary",
          contentWhen: "if-quick-same",
        }),
        respect_gitignore: false,
      },
      { registry, cache: new FolderCriteriaCache() }
    );
    expect(browserRes.entries[0].status).toBe("equal");
    expect(browserRes.entries[0].detail?.metadata).toEqual({
      result: "unsupported",
      fields: ["mode", "uid", "gid"],
    });
  });

  it("streams large virtual files in auto/crc32 mode and supports mid-scan cancellation", async () => {
    const registry = new DefaultProviderRegistry();
    const mem = new MemoryProvider({ readChunkSize: 1024 * 1024 });
    registry.register(mem);
    await mem.mkdir("memory://L", { recursive: true });
    await mem.mkdir("memory://R", { recursive: true });

    // 70 MiB virtual file (> 64 MiB auto threshold -> auto selects streaming CRC-32)
    const size = 70 * 1024 * 1024;
    const spec = {
      size,
      chunkSize: 4 * 1024 * 1024,
      fillChunk(offset: number, target: Uint8Array) {
        target.fill((offset >>> 22) & 0xff);
      },
    };
    mem.setVirtualFile("memory://L/huge.bin", spec, { mtimeMs: 1000 });
    mem.setVirtualFile("memory://R/huge.bin", spec, { mtimeMs: 1000 });

    const job = startFolderScanJob({
      leftKey: "memory://L",
      rightKey: "memory://R",
      options: {
        ...defaultFolderOptions,
        criteria: DEFAULT_FOLDER_CRITERIA,
        respect_gitignore: false,
      },
      manager: new JobManager({ forceInline: true }),
      cache: new ByteLruCache(),
      criteriaCache: new FolderCriteriaCache(),
      registry,
    });
    const res = await job.promise;
    expect(res.entries[0].status).toBe("equal");
    expect(res.entries[0].detail?.method).toBe("crc32");
    expect(typeof res.entries[0].left?.crc32).toBe("number");
    expect(res.entries[0].left?.crc32).toBe(res.entries[0].right?.crc32);

    // Mid-stream cancellation with delay fault
    mem.addFault({ op: "read", delayMs: 40 });
    const cancelJob = startFolderScanJob({
      leftKey: "memory://L",
      rightKey: "memory://R",
      options: {
        ...defaultFolderOptions,
        criteria: mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, { content: "crc32" }),
        respect_gitignore: false,
      },
      bypassCache: true,
      manager: new JobManager({ forceInline: true }),
      cache: new ByteLruCache(),
      criteriaCache: new FolderCriteriaCache(),
      registry,
    });
    setTimeout(() => cancelJob.cancel(), 15);
    await expect(cancelJob.promise).rejects.toSatisfy(isCancelledError);
  });

  it("rolls up folder statuses accurately for errors, links, and unknowns", () => {
    const mk = (status: FolderEntry["status"]): FolderEntry => ({
      name: status,
      relative_path: status,
      is_directory: false,
      status,
      left_size: 0,
      right_size: 0,
      left_modified: 0,
      right_modified: 0,
      children: [],
    });

    expect(folderStatusFrom(aggregateFolderChildren([mk("equal"), mk("error")]), true, true, true)).toBe(
      "folder_error"
    );
    expect(folderStatusFrom(aggregateFolderChildren([mk("equal"), mk("unknown")]), true, true, true)).toBe(
      "folder_different"
    );
    expect(folderStatusFrom(aggregateFolderChildren([mk("equal"), mk("link")]), true, true, true)).toBe(
      "folder_equal"
    );
  });
});

describe("runtime purity: src/lib/folder has zero DOM/React/Electron/window refs", () => {
  it("contains zero forbidden browser/React/Electron references", () => {
    const folderDir = join(__dirname, "..");
    const files = readdirSync(folderDir)
      .filter((f) => f.endsWith(".ts") && statSync(join(folderDir, f)).isFile())
      .map((f) => join(folderDir, f));
    expect(files.length).toBeGreaterThanOrEqual(7);

    const forbidden = [
      /\bwindow\b/,
      /\bdocument\b/,
      /\blocalStorage\b/,
      /from\s+["']react["']/,
      /from\s+["']electron["']/,
    ];
    for (const file of files) {
      const codeOnly = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      for (const pat of forbidden) {
        expect(codeOnly, `${file} matched forbidden pattern ${pat}`).not.toMatch(pat);
      }
    }
  });
});
