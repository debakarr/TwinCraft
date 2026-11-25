import { describe, expect, it } from "vitest";
import { RULES_VERSION } from "@/lib/compare";
import { storeFile } from "@/lib/fileStore";
import { JobManager, isCancelledError } from "@/lib/jobs";
import { SessionLockedError } from "@/lib/sessions";
import {
  BUILTIN_STRUCT_SCHEMAS,
  BufferHexSource,
  FileHexSource,
  InvalidHexPatternError,
  PatchedHexSource,
  SyntheticHexSource,
  buildDiffRegionSummary,
  byteToChar,
  computeEntropy,
  decodeEndianValues,
  detectStructSchema,
  diffHexSources,
  evaluateStructSchema,
  findAdjacentDiffRange,
  formatByteBases,
  formatOffset,
  formatSelectionCopy,
  isOffsetDifferent,
  lookupShiftAt,
  parseOffsetInput,
  searchHexSource,
} from "../index";
import {
  applyOverwritePatch,
  createHexEditState,
  getPendingPatches,
  groupPatchRuns,
  materializePatchedBytes,
  redoHexPatch,
  saveHexPatches,
  undoHexPatch,
} from "../patches";

const PNG_HEADER = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x01, 0x00, // width = 256
  0x00, 0x00, 0x00, 0x80, // height = 128
  0x08, 0x06, 0x00, 0x00, 0x00,
  0x1f, 0x15, 0xc4, 0x89,
]);

function makePatternBytes(length: number, offset = 0): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(new ArrayBuffer(length));
  for (let i = 0; i < length; i++) {
    out[i] = ((i + offset) * 73 + 19) & 0xff;
  }
  return out;
}

describe("HexSource implementations and LRU chunk cache", () => {
  it("BufferHexSource reads safe clamped windows including past EOF", async () => {
    const src = new BufferHexSource(new Uint8Array([10, 20, 30, 40]));
    expect(src.size).toBe(4);
    expect(Array.from(await src.read(1, 2))).toEqual([20, 30]);
    expect(Array.from(await src.read(2, 10))).toEqual([30, 40]);
    expect(Array.from(await src.read(4, 5))).toEqual([]);
    expect(Array.from(await src.read(100, 5))).toEqual([]);
    expect(Array.from(await src.read(0, 0))).toEqual([]);
  });

  it("FileHexSource caches chunks with LRU eviction and stitches cross-chunk reads", async () => {
    const raw = makePatternBytes(16 * 1024);
    const blob = new Blob([raw]);
    const src = new FileHexSource(blob, {
      chunkSize: 4096,
      maxCacheBytes: 8192, // at most 2 chunks
    });

    // Cross-chunk read across chunks 0 and 1
    const cross = await src.read(4090, 20);
    expect(Array.from(cross)).toEqual(Array.from(raw.subarray(4090, 4110)));
    expect(src.stats().cachedChunks).toBe(2);
    expect(src.stats().cachedBytes).toBe(8192);

    // Cache hit on chunk 0
    const hit = await src.read(100, 16);
    expect(Array.from(hit)).toEqual(Array.from(raw.subarray(100, 116)));
    expect(src.stats().hits).toBe(1);

    // Read chunk 2 -> evicts least-recently-used chunk 1
    const c2 = await src.read(8192, 32);
    expect(Array.from(c2)).toEqual(Array.from(raw.subarray(8192, 8224)));
    expect(src.stats().cachedBytes).toBeLessThanOrEqual(8192);
    expect(src.stats().evictions).toBe(1);
  });

  it("PatchedHexSource overlays pending edits without mutating the base source", async () => {
    const base = new BufferHexSource(new Uint8Array([0x01, 0x02, 0x03, 0x04]));
    const patched = new PatchedHexSource(base, new Map([[1, 0xaa], [3, 0xbb]]));
    expect(Array.from(await patched.read(0, 4))).toEqual([0x01, 0xaa, 0x03, 0xbb]);
    expect(Array.from(await base.read(0, 4))).toEqual([0x01, 0x02, 0x03, 0x04]);
  });

  it("SyntheticHexSource models a 1 GiB file in O(1) memory", async () => {
    const oneGiB = 1024 * 1024 * 1024;
    const src = new SyntheticHexSource(oneGiB, new Map([[oneGiB - 1, 0xfe]]));
    expect(src.size).toBe(oneGiB);
    const tail = await src.read(oneGiB - 4, 16);
    expect(tail.byteLength).toBe(4);
    expect(tail[3]).toBe(0xfe);
  });
});

describe("Hex diff engine (none, fast, complete)", () => {
  it("reports zero differences for identical files", async () => {
    const data = makePatternBytes(4096);
    const res = await diffHexSources(new BufferHexSource(data), new BufferHexSource(data), {
      alignment: "none",
    });
    expect(res.differences).toEqual([]);
    expect(res.shifts).toEqual([]);
    expect(res.identicalBytes).toBe(4096);
    expect(res.differentBytes).toBe(0);
    expect(res.degraded).toBe(false);
  });

  it("detects single-byte changes including first, middle, last byte, and cross-chunk runs", async () => {
    const size = 70_000; // spans 64 KiB chunk boundary (65536)
    const left = makePatternBytes(size);
    const right = new Uint8Array(left);
    right[0] ^= 0xff;
    right[65535] ^= 0xff;
    right[65536] ^= 0xff; // contiguous across 64 KiB chunk boundary
    right[size - 1] ^= 0xff;

    const res = await diffHexSources(new BufferHexSource(left), new BufferHexSource(right), {
      alignment: "none",
    });
    expect(res.differences).toEqual([
      { offset: 0, length: 1 },
      { offset: 65535, length: 2 },
      { offset: size - 1, length: 1 },
    ]);
    expect(res.differentBytes).toBe(4);
    expect(res.identicalBytes).toBe(size - 4);
    expect(isOffsetDifferent(65535, res.differences)).toBe(true);
    expect(isOffsetDifferent(65536, res.differences)).toBe(true);
    expect(isOffsetDifferent(65534, res.differences)).toBe(false);
  });

  it("handles all-zero vs all-FF and ignoreValues (0x00 padding)", async () => {
    const zeros = new Uint8Array(256).fill(0x00);
    const ffs = new Uint8Array(256).fill(0xff);

    const strict = await diffHexSources(new BufferHexSource(zeros), new BufferHexSource(ffs), {
      alignment: "none",
    });
    expect(strict.differences).toEqual([{ offset: 0, length: 256 }]);
    expect(strict.differentBytes).toBe(256);

    const ignored = await diffHexSources(new BufferHexSource(zeros), new BufferHexSource(ffs), {
      alignment: "none",
      ignoreValues: [0x00],
    });
    expect(ignored.differences).toEqual([]);
    expect(ignored.identicalBytes).toBe(256);
    expect(ignored.differentBytes).toBe(0);
  });

  it("fast alignment detects insertions, deletions, and prepended headers", async () => {
    const body = makePatternBytes(2048);

    // 1. Insertion in the middle (8 bytes inserted at offset 500)
    const inserted = new Uint8Array(body.length + 8);
    inserted.set(body.subarray(0, 500), 0);
    inserted.set([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe, 0xba, 0xbe], 500);
    inserted.set(body.subarray(500), 508);

    const insRes = await diffHexSources(new BufferHexSource(body), new BufferHexSource(inserted), {
      alignment: "fast",
    });
    expect(insRes.shifts.length).toBeGreaterThanOrEqual(1);
    expect(insRes.shifts[0].delta).toBe(8);
    expect(insRes.identicalBytes).toBe(2048);
    expect(insRes.differentBytes).toBe(8);
    expect(lookupShiftAt(600, insRes.shifts)?.delta).toBe(8);

    // 2. Deletion in the middle (12 bytes deleted at offset 400)
    const deleted = new Uint8Array(body.length - 12);
    deleted.set(body.subarray(0, 400), 0);
    deleted.set(body.subarray(412), 400);

    const delRes = await diffHexSources(new BufferHexSource(body), new BufferHexSource(deleted), {
      alignment: "fast",
    });
    expect(delRes.shifts.length).toBeGreaterThanOrEqual(1);
    expect(delRes.shifts[0].delta).toBe(-12);
    expect(delRes.identicalBytes).toBe(body.length - 12);
    expect(delRes.differentBytes).toBe(12);

    // 3. Prepended 16-byte header
    const prepended = new Uint8Array(body.length + 16);
    prepended.fill(0xaa, 0, 16);
    prepended.set(body, 16);

    const preRes = await diffHexSources(new BufferHexSource(body), new BufferHexSource(prepended), {
      alignment: "fast",
    });
    expect(preRes.shifts[0]).toEqual({ leftOffset: 0, rightOffset: 16, delta: 16 });
    expect(preRes.identicalBytes).toBe(2048);
    expect(preRes.differentBytes).toBe(16);
  });

  it("complete alignment produces strictly monotonic anchors and handles prepended headers", async () => {
    const body = makePatternBytes(12_000);
    const prepended = new Uint8Array(body.length + 24);
    prepended.fill(0x55, 0, 24);
    prepended.set(body, 24);

    const res = await diffHexSources(new BufferHexSource(body), new BufferHexSource(prepended), {
      alignment: "complete",
    });
    expect(res.degraded).toBe(false);
    expect(res.shifts.length).toBeGreaterThanOrEqual(1);
    expect(res.shifts[0].delta).toBe(24);
    // Monotonicity check
    for (let i = 1; i < res.shifts.length; i++) {
      expect(res.shifts[i].leftOffset).toBeGreaterThanOrEqual(res.shifts[i - 1].leftOffset);
      expect(res.shifts[i].rightOffset).toBeGreaterThanOrEqual(res.shifts[i - 1].rightOffset);
    }
    expect(res.identicalBytes).toBe(12_000);
  });

  it("degrades cleanly when complete alignment exceeds 32 MiB budget or timeout triggers", async () => {
    const bigSize = 33 * 1024 * 1024;
    const res = await diffHexSources(
      new SyntheticHexSource(bigSize),
      new SyntheticHexSource(bigSize),
      { alignment: "complete" },
      { timeoutMs: 0 }
    );
    expect(res.degraded).toBe(true);
    expect(res.leftSize).toBe(bigSize);
  });

  it("compares UTF-16 text and PNG headers accurately", async () => {
    const utf16Left = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x69, 0x00]); // BOM + "Hi"
    const utf16Right = new Uint8Array([0xff, 0xfe, 0x48, 0x00, 0x6f, 0x00]); // BOM + "Ho"
    const uRes = await diffHexSources(
      new BufferHexSource(utf16Left),
      new BufferHexSource(utf16Right),
      { alignment: "none" }
    );
    expect(uRes.differences).toEqual([{ offset: 4, length: 1 }]);

    const pngRight = new Uint8Array(PNG_HEADER);
    pngRight[18] = 0x02; // width changed 256 -> 512
    const pRes = await diffHexSources(
      new BufferHexSource(PNG_HEADER),
      new BufferHexSource(pngRight),
      { alignment: "none" }
    );
    expect(pRes.differences).toEqual([{ offset: 18, length: 1 }]);

    const schema = detectStructSchema(PNG_HEADER);
    expect(schema?.id).toBe(BUILTIN_STRUCT_SCHEMAS[0].id);
    const fields = evaluateStructSchema(schema!, PNG_HEADER, pngRight);
    const widthField = fields.find((f) => f.field.name === "Width");
    expect(widthField?.leftDisplay).toBe("256");
    expect(widthField?.rightDisplay).toBe("512");
    expect(widthField?.differs).toBe(true);
  });

  it("navigates every difference range including the very last byte", () => {
    const diffs = [
      { offset: 4, length: 2 },
      { offset: 100, length: 1 },
      { offset: 999, length: 1 }, // last byte of 1000-byte file
    ];
    expect(findAdjacentDiffRange(0, diffs, "next")).toEqual(diffs[0]);
    expect(findAdjacentDiffRange(4, diffs, "next")).toEqual(diffs[1]);
    expect(findAdjacentDiffRange(100, diffs, "next")).toEqual(diffs[2]);
    expect(findAdjacentDiffRange(999, diffs, "next")).toBeNull();

    expect(findAdjacentDiffRange(999, diffs, "prev")).toEqual(diffs[1]);
    expect(findAdjacentDiffRange(100, diffs, "prev")).toEqual(diffs[0]);
    expect(findAdjacentDiffRange(4, diffs, "prev")).toBeNull();
  });
});

describe("Endian decoding, offset parsing, and formatting", () => {
  it("decodes all widths in little and big endian at unaligned offsets and EOF", () => {
    // Place test payload starting at unaligned offset 1:
    // bytes[1..8] = [0x01, 0x02, 0x03, 0x04, 0x00, 0x00, 0x80, 0x3f]
    const buf = new Uint8Array([
      0x99,
      0x00, 0x00, 0x80, 0x3f, // f32 LE = 1.0
      0x00, 0x00, 0x00, 0x00,
    ]);
    const le = decodeEndianValues(buf, 1, "little");
    expect(le.u8).toBe(0x00);
    expect(le.i8).toBe(0);
    expect(le.u16).toBe(0x0000);
    expect(le.u32).toBe(0x3f800000);
    expect(le.i32).toBe(0x3f800000);
    expect(le.f32).toBeCloseTo(1.0, 6);
    expect(le.f64).not.toBeNull();

    // Big-endian check at unaligned offset 1: 0xFE 0xFF -> u16=65279, i16=-257
    const beBuf = new Uint8Array([0x00, 0xfe, 0xff, 0x00, 0x01]);
    const be = decodeEndianValues(beBuf, 1, "big");
    expect(be.u8).toBe(0xfe);
    expect(be.i8).toBe(-2);
    expect(be.u16).toBe(0xfeff);
    expect(be.i16).toBe(-257);
    expect(be.u32).toBe(0xfeff0001);
    expect(be.f64).toBeNull(); // only 4 bytes available -> out of range

    // Near EOF: only 1 byte left -> u16..f64 all null
    const eof = decodeEndianValues(beBuf, 4, "little");
    expect(eof.u8).toBe(1);
    expect(eof.u16).toBeNull();
    expect(eof.u32).toBeNull();
    expect(eof.f32).toBeNull();
    expect(eof.f64).toBeNull();
  });

  it("parses hex, decimal, d-prefixed offsets and clamps at EOF", () => {
    expect(parseOffsetInput("0x1F", 100)).toEqual({ ok: true, offset: 31, clamped: false });
    expect(parseOffsetInput("1f", 100)).toEqual({ ok: true, offset: 31, clamped: false });
    expect(parseOffsetInput("31", 100)).toEqual({ ok: true, offset: 31, clamped: false });
    expect(parseOffsetInput("d31", 100)).toEqual({ ok: true, offset: 31, clamped: false });
    expect(parseOffsetInput("0xFFFF", 100)).toEqual({ ok: true, offset: 99, clamped: true });
    expect(parseOffsetInput("-5", 100).ok).toBe(false);
    expect(parseOffsetInput("zzz", 100).ok).toBe(false);
  });

  it("formats byte bases, copy outputs, offsets, Latin-1, entropy, and diff regions", () => {
    expect(formatByteBases(0x41)).toEqual({
      hex: "0x41",
      dec: "65",
      oct: "0101",
      bin: "01000001",
      ascii: "'A'",
    });
    expect(byteToChar(0x41, false)).toBe("A");
    expect(byteToChar(0xe9, false)).toBe(".");
    expect(byteToChar(0xe9, true)).toBe("\u00e9");
    expect(formatOffset(31, 8, "hex")).toBe("0000001f");
    expect(formatOffset(31, 16, "hex")).toBe("000000000000001f");

    const sample = new Uint8Array([0xde, 0xad, 0x41, 0x00]);
    expect(formatSelectionCopy(sample, 0x10, "hex-spaced")).toBe("DE AD 41 00");
    expect(formatSelectionCopy(sample, 0x10, "hex-compact")).toBe("DEAD4100");
    expect(formatSelectionCopy(sample, 0x10, "ascii")).toBe("..A.");
    expect(formatSelectionCopy(sample, 0x10, "c-array")).toBe(
      "const unsigned char data[4] = { 0xDE, 0xAD, 0x41, 0x00 };"
    );
    expect(formatSelectionCopy(sample, 0x10, "base64")).toBe("3q1BAA==");
    expect(formatSelectionCopy(sample, 0x10, "offset-bytes")).toBe("00000010: DE AD 41 00");

    expect(computeEntropy(new Uint8Array(100).fill(0))).toBe(0);
    const uniform = Uint8Array.from({ length: 256 }, (_, i) => i);
    expect(computeEntropy(uniform)).toBeCloseTo(8, 5);

    const regions = buildDiffRegionSummary([
      { offset: 10, length: 2 },
      { offset: 20, length: 3 },
      { offset: 1000, length: 5 },
    ]);
    expect(regions).toHaveLength(2);
    expect(regions[0]).toEqual({
      startOffset: 10,
      endOffset: 23,
      rangeCount: 2,
      differingBytes: 5,
    });
  });
});

describe("Chunked overlapping pattern search", () => {
  it("finds hex wildcard patterns spanning chunk boundaries without duplicates", async () => {
    const data = new Uint8Array(64).fill(0x00);
    // Place match straddling chunk boundary at offset 14 (chunkSize=16 -> bytes 14,15,16,17)
    data.set([0xde, 0xad, 0x99, 0xef], 14);
    // Place second match at offset 40 with different wildcard byte
    data.set([0xde, 0xad, 0x12, 0xef], 40);

    const res = await searchHexSource(
      new BufferHexSource(data),
      { value: "DE AD ?? EF", mode: "hex" },
      { chunkSize: 16 }
    );
    expect(res.truncated).toBe(false);
    expect(res.matches.map((m) => m.offset)).toEqual([14, 40]);
  });

  it("supports ASCII, UTF-8, UTF-16LE, UTF-16BE, case sensitivity, truncation, and diffs-only filter", async () => {
    const ascii = new TextEncoder().encode("Hello hello HELLO");
    const insensitive = await searchHexSource(
      new BufferHexSource(ascii),
      { value: "hello", mode: "ascii", caseSensitive: false },
      { chunkSize: 8 }
    );
    expect(insensitive.matches.map((m) => m.offset)).toEqual([0, 6, 12]);

    const sensitive = await searchHexSource(
      new BufferHexSource(ascii),
      { value: "hello", mode: "ascii", caseSensitive: true },
      { chunkSize: 8 }
    );
    expect(sensitive.matches.map((m) => m.offset)).toEqual([6]);

    // Diffs-only filter
    const diffFiltered = await searchHexSource(
      new BufferHexSource(ascii),
      { value: "hello", mode: "ascii", caseSensitive: false },
      { filterRanges: [{ offset: 12, length: 5 }] }
    );
    expect(diffFiltered.matches.map((m) => m.offset)).toEqual([12]);

    // Truncation cap
    const capped = await searchHexSource(
      new BufferHexSource(ascii),
      { value: "hello", mode: "ascii", caseSensitive: false },
      { maxMatches: 2 }
    );
    expect(capped.matches).toHaveLength(2);
    expect(capped.truncated).toBe(true);

    // UTF-16LE & UTF-16BE
    const utf16le = new Uint8Array([0x00, 0x41, 0x00, 0x42, 0x00, 0x43, 0x00]); // "ABC" at offset 1
    const rLe = await searchHexSource(
      new BufferHexSource(utf16le),
      { value: "ab", mode: "utf16le", caseSensitive: false },
      { chunkSize: 4 }
    );
    expect(rLe.matches.map((m) => m.offset)).toEqual([1]);

    const utf16be = new Uint8Array([0x00, 0x41, 0x00, 0x42]); // "AB" at offset 0
    const rBe = await searchHexSource(
      new BufferHexSource(utf16be),
      { value: "AB", mode: "utf16be", caseSensitive: true },
      { chunkSize: 4 }
    );
    expect(rBe.matches.map((m) => m.offset)).toEqual([0]);

    await expect(
      searchHexSource(new BufferHexSource(ascii), { value: "ZZ", mode: "hex" })
    ).rejects.toBeInstanceOf(InvalidHexPatternError);
  });
});

describe("Overwrite patches, undo/redo, validation, and session lock enforcement", () => {
  it("applies, undoes, redoes, groups, and validates overwrite patches", async () => {
    let state = createHexEditState();
    state = applyOverwritePatch(state, 2, 0x10, 0xaa, 8);
    state = applyOverwritePatch(state, 3, 0x20, 0xbb, 8);
    state = applyOverwritePatch(state, 6, 0x30, 0xcc, 8);

    expect(getPendingPatches(state)).toEqual([
      { offset: 2, oldByte: 0x10, newByte: 0xaa },
      { offset: 3, oldByte: 0x20, newByte: 0xbb },
      { offset: 6, oldByte: 0x30, newByte: 0xcc },
    ]);

    const runs = groupPatchRuns(getPendingPatches(state));
    expect(runs).toHaveLength(2);
    expect(runs[0].offset).toBe(2);
    expect(Array.from(runs[0].bytes)).toEqual([0xaa, 0xbb]);
    expect(runs[1].offset).toBe(6);
    expect(Array.from(runs[1].bytes)).toEqual([0xcc]);

    state = undoHexPatch(state);
    expect(getPendingPatches(state)).toHaveLength(2);
    state = redoHexPatch(state);
    expect(getPendingPatches(state)).toHaveLength(3);

    const base = new BufferHexSource(new Uint8Array([0, 0, 0x10, 0x20, 0, 0, 0x30, 0]));
    const out = await materializePatchedBytes(base, getPendingPatches(state));
    expect(Array.from(out)).toEqual([0, 0, 0xaa, 0xbb, 0, 0, 0xcc, 0]);

    // Out-of-range offset or invalid byte throws RangeError
    expect(() => applyOverwritePatch(state, 8, 0, 1, 8)).toThrow(RangeError);
    expect(() => applyOverwritePatch(state, -1, 0, 1, 8)).toThrow(RangeError);
    expect(() => applyOverwritePatch(state, 0, 0, 256, 8)).toThrow(RangeError);
  });

  it("blocks saving patches when session is locked (read-only)", async () => {
    const key = storeFile(new File([new Uint8Array([1, 2, 3, 4])], "locked.bin"));
    await expect(
      saveHexPatches(key, [{ offset: 0, oldByte: 1, newByte: 9 }], { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);
  });
});

describe("hex-diff job integration", () => {
  it("executes hex-diff via JobManager with Buffers and Blobs and supports cancellation", async () => {
    const manager = new JobManager({ forceInline: true });
    const left = makePatternBytes(1024);
    const right = new Uint8Array(new ArrayBuffer(left.byteLength));
    right.set(left);
    right[512] ^= 0xff;

    const bufRes = await manager.runJobInline({
      kind: "hex-diff",
      rulesVersion: RULES_VERSION,
      payload: {
        leftBuffer: left.buffer.slice(0),
        rightBuffer: right.buffer.slice(0),
        options: { bytesPerRow: 16, alignment: "none", wordSize: 4, endian: "little" },
      },
    }).promise;
    expect(bufRes.differences).toEqual([{ offset: 512, length: 1 }]);

    const blobRes = await manager.runJobInline({
      kind: "hex-diff",
      rulesVersion: RULES_VERSION,
      payload: {
        leftBlob: new Blob([left]),
        rightBlob: new Blob([right]),
        leftPatches: [[512, right[512]]], // patch makes them equal
        options: { bytesPerRow: 16, alignment: "none", wordSize: 4, endian: "little" },
      },
    }).promise;
    expect(blobRes.differences).toEqual([]);
    expect(blobRes.identicalBytes).toBe(1024);

    // Immediate cancellation rejects cleanly with CancelledError
    const big = new Blob([new Uint8Array(1024 * 1024)]);
    const handle = manager.runJobInline({
      kind: "hex-diff",
      rulesVersion: RULES_VERSION,
      payload: { leftBlob: big, rightBlob: big },
    });
    handle.cancel();
    await expect(handle.promise).rejects.toSatisfy(isCancelledError);
  });
});
