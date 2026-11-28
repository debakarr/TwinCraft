import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExitCode, mapErrorToCliError, resolveFailOnExitCode } from "../exit";
import { parseCliArgs, runCli } from "../index";
import type { CliIoStreams, CliJsonEnvelope } from "../output";
import { validateRulesObject } from "../rulesConfig";

function makeMemoryStreams() {
  let stdout = "";
  let stderr = "";
  const streams: CliIoStreams = {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    isStdoutTty: false,
    isStderrTty: false,
  };
  return {
    streams,
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

function makeSolidPng(width: number, height: number, rgba: [number, number, number, number], mutatePixel?: { x: number; y: number; rgba: [number, number, number, number] }): Uint8Array {
  const rowBytes = width * 4;
  const raw = new Uint8Array(height * (rowBytes + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (rowBytes + 1)] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = mutatePixel && mutatePixel.x === x && mutatePixel.y === y ? mutatePixel.rgba : rgba;
      const off = y * (rowBytes + 1) + 1 + x * 4;
      raw[off] = px[0];
      raw[off + 1] = px[1];
      raw[off + 2] = px[2];
      raw[off + 3] = px[3];
    }
  }
  const idat = zlib.deflateSync(raw);

  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.byteLength; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.byteLength, crc32(out.subarray(4, 8 + data.byteLength)), false);
    return out;
  };

  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width, false);
  iv.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const sig = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const c1 = chunk("IHDR", ihdr);
  const c2 = chunk("IDAT", new Uint8Array(idat.buffer, idat.byteOffset, idat.byteLength));
  const c3 = chunk("IEND", new Uint8Array(0));
  const full = new Uint8Array(sig.byteLength + c1.byteLength + c2.byteLength + c3.byteLength);
  let p = 0;
  for (const part of [sig, c1, c2, c3]) {
    full.set(part, p);
    p += part.byteLength;
  }
  return full;
}

describe("CLI arg parser, exit code mapping, and rules validation", () => {
  it("parses commands, repeatable flags, and negated flags", async () => {
    const parsed = await parseCliArgs([
      "compare",
      "a.txt",
      "b.txt",
      "--ignore",
      "*.log",
      "--ignore",
      "dist",
      "--exclude",
      "*.tmp",
      "--no-recursive",
      "--ignore-whitespace",
      "--fail-on",
      "error",
      "--json",
      "--max-entries",
      "500",
    ]);
    expect(parsed.command).toBe("compare");
    expect(parsed.positionals).toEqual(["a.txt", "b.txt"]);
    expect(parsed.ignore).toEqual(["*.log", "dist"]);
    expect(parsed.exclude).toEqual(["*.tmp"]);
    expect(parsed.recursive).toBe(false);
    expect(parsed.ignoreWhitespace).toBe(true);
    expect(parsed.failOn).toBe("error");
    expect(parsed.json).toBe(true);
    expect(parsed.maxEntries).toBe(500);
  });

  it("rejects unknown flags and invalid option values with USAGE (2)", async () => {
    await expect(parseCliArgs(["compare", "a", "b", "--unknown-flag"])).rejects.toMatchObject({
      exitCode: ExitCode.USAGE,
    });
    await expect(parseCliArgs(["compare", "a", "b", "--fail-on", "bogus"])).rejects.toMatchObject({
      exitCode: ExitCode.USAGE,
    });
    await expect(parseCliArgs(["compare", "a", "b", "--timeout", "-1"])).rejects.toMatchObject({
      exitCode: ExitCode.USAGE,
    });
  });

  it("maps --fail-on conditions and errors to exact documented exit codes", () => {
    expect(resolveFailOnExitCode({ failOn: "different", hasDifferences: false })).toBe(ExitCode.OK);
    expect(resolveFailOnExitCode({ failOn: "different", hasDifferences: true })).toBe(ExitCode.DIFFERENT);
    expect(resolveFailOnExitCode({ failOn: "same", hasDifferences: false })).toBe(ExitCode.DIFFERENT);
    expect(resolveFailOnExitCode({ failOn: "same", hasDifferences: true })).toBe(ExitCode.OK);
    expect(resolveFailOnExitCode({ failOn: "error", hasDifferences: true, hasErrors: false })).toBe(ExitCode.OK);
    expect(resolveFailOnExitCode({ failOn: "conflict", hasDifferences: true, hasConflicts: true })).toBe(ExitCode.CONFLICT);

    expect(mapErrorToCliError(new SyntaxError("bad json")).exitCode).toBe(ExitCode.PARSE_ERROR);
    expect(mapErrorToCliError(new Error("boom")).exitCode).toBe(ExitCode.INTERNAL);
  });

  it("validates comparison rules JSON including regex patterns", () => {
    const ok = validateRulesObject({
      whitespace: "ignore-all",
      case: "insensitive",
      replacements: [{ pattern: "\\d+", replacement: "#" }],
      lineFilters: [{ pattern: "^//", action: "ignore" }],
    });
    expect(ok.valid).toBe(true);

    const badRegex = validateRulesObject({
      replacements: [{ pattern: "[unclosed", replacement: "" }],
    });
    expect(badRegex.valid).toBe(false);
    expect(badRegex.errors.length).toBeGreaterThan(0);

    const badEnum = validateRulesObject({ whitespace: "not-a-mode" });
    expect(badEnum.valid).toBe(false);
  });
});

describe("CLI end-to-end command integration", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-cli-int-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it("compare supports text, folder, hex, table, and picture inputs with stable JSON envelope", async () => {
    const aTxt = path.join(tmpDir, "a.txt");
    const bTxt = path.join(tmpDir, "b.txt");
    await fsp.writeFile(aTxt, "hello   world\n");
    await fsp.writeFile(bTxt, "hello world\n");

    const io1 = makeMemoryStreams();
    expect(await runCli(["compare", aTxt, bTxt, "--json"], { streams: io1.streams })).toBe(ExitCode.DIFFERENT);
    const env1 = JSON.parse(io1.getStdout()) as CliJsonEnvelope;
    expect(env1.cliVersion).toBe(1);
    expect(env1.command).toBe("compare");
    expect(env1.ok).toBe(false);
    expect(env1.exitCode).toBe(1);

    const io2 = makeMemoryStreams();
    expect(
      await runCli(["compare", aTxt, bTxt, "--ignore-whitespace", "--json"], { streams: io2.streams })
    ).toBe(ExitCode.OK);
    expect((JSON.parse(io2.getStdout()) as CliJsonEnvelope).ok).toBe(true);

    // Table CSV compare
    const aCsv = path.join(tmpDir, "a.csv");
    const bCsv = path.join(tmpDir, "b.csv");
    await fsp.writeFile(aCsv, "id,name\n1,Alice\n2,Bob\n");
    await fsp.writeFile(bCsv, "id,name\n1,Alice\n2,Bobby\n");
    const ioTable = makeMemoryStreams();
    expect(await runCli(["compare", aCsv, bCsv, "--json"], { streams: ioTable.streams })).toBe(ExitCode.DIFFERENT);
    const envTable = JSON.parse(ioTable.getStdout()) as CliJsonEnvelope;
    expect(envTable.result.mode).toBe("table");
    expect(envTable.summary.different).toBe(1);

    // Hex binary compare
    const aBin = path.join(tmpDir, "a.bin");
    const bBin = path.join(tmpDir, "b.bin");
    await fsp.writeFile(aBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01]));
    await fsp.writeFile(bBin, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02]));
    const ioHex = makeMemoryStreams();
    expect(await runCli(["compare", aBin, bBin, "--json"], { streams: ioHex.streams })).toBe(ExitCode.DIFFERENT);
    const envHex = JSON.parse(ioHex.getStdout()) as CliJsonEnvelope;
    expect(envHex.result.mode).toBe("hex");
    expect(envHex.summary.different).toBe(1);

    // Picture PNG pixel compare
    const aPng = path.join(tmpDir, "a.png");
    const bPng = path.join(tmpDir, "b.png");
    await fsp.writeFile(aPng, makeSolidPng(4, 4, [10, 20, 30, 255]));
    await fsp.writeFile(bPng, makeSolidPng(4, 4, [10, 20, 30, 255], { x: 2, y: 1, rgba: [200, 20, 30, 255] }));
    const ioPic = makeMemoryStreams();
    expect(await runCli(["compare", aPng, bPng, "--json"], { streams: ioPic.streams })).toBe(ExitCode.DIFFERENT);
    const envPic = JSON.parse(ioPic.getStdout()) as CliJsonEnvelope;
    expect(envPic.result.mode).toBe("picture");
    expect(envPic.result.pixelCompared).toBe(true);
    expect(envPic.result.differentPixels).toBe(1);

    // Folder compare with --ignore and --max-entries bounding
    const leftDir = path.join(tmpDir, "leftDir");
    const rightDir = path.join(tmpDir, "rightDir");
    await fsp.mkdir(leftDir);
    await fsp.mkdir(rightDir);
    await fsp.writeFile(path.join(leftDir, "keep.txt"), "same");
    await fsp.writeFile(path.join(rightDir, "keep.txt"), "same");
    await fsp.writeFile(path.join(leftDir, "debug.log"), "ignored");
    await fsp.writeFile(path.join(rightDir, "extra.txt"), "new");
    const ioFolder = makeMemoryStreams();
    expect(
      await runCli(
        ["compare", leftDir, rightDir, "--ignore", "*.log", "--max-entries", "1", "--json"],
        { streams: ioFolder.streams }
      )
    ).toBe(ExitCode.DIFFERENT);
    const envFolder = JSON.parse(ioFolder.getStdout()) as CliJsonEnvelope;
    expect(envFolder.result.mode).toBe("folder");
    expect(envFolder.summary.equal).toBe(1);
    expect(envFolder.summary.added).toBe(1);
    expect(envFolder.truncated).toBe(true);
  });

  it("merge detects conflicts, honors --favor / --force / --dry-run, and writes backups", async () => {
    const base = path.join(tmpDir, "base.txt");
    const left = path.join(tmpDir, "left.txt");
    const right = path.join(tmpDir, "right.txt");
    const out = path.join(tmpDir, "out.txt");
    await fsp.writeFile(base, "line1\nline2\n");
    await fsp.writeFile(left, "line1\nleft-edit\n");
    await fsp.writeFile(right, "line1\nright-edit\n");

    // Conflict without --favor or --force -> exit 3, no output written
    const io1 = makeMemoryStreams();
    expect(await runCli(["merge", left, base, right, "--output", out], { streams: io1.streams })).toBe(
      ExitCode.CONFLICT
    );
    await expect(fsp.stat(out)).rejects.toThrow();

    // --dry-run with --favor left -> exit 0, still no output written
    const io2 = makeMemoryStreams();
    expect(
      await runCli(["merge", left, base, right, "--output", out, "--favor", "left", "--dry-run"], {
        streams: io2.streams,
      })
    ).toBe(ExitCode.OK);
    await expect(fsp.stat(out)).rejects.toThrow();

    // --favor right -> writes output, exit 0
    await fsp.writeFile(out, "previous-content\n");
    const io3 = makeMemoryStreams();
    expect(
      await runCli(["merge", left, base, right, "--output", out, "--favor", "right"], {
        streams: io3.streams,
      })
    ).toBe(ExitCode.OK);
    expect(await fsp.readFile(out, "utf8")).toBe("line1\nright-edit\n");
    expect(await fsp.readFile(`${out}.bak`, "utf8")).toBe("previous-content\n");

    // --force -> writes conflict markers, exit 3
    const outForce = path.join(tmpDir, "forced.txt");
    const io4 = makeMemoryStreams();
    expect(
      await runCli(["merge", left, base, right, "--output", outForce, "--force"], {
        streams: io4.streams,
      })
    ).toBe(ExitCode.CONFLICT);
    const forcedText = await fsp.readFile(outForce, "utf8");
    expect(forcedText).toContain("<<<<<<<");
    expect(forcedText).toContain("=======");
    expect(forcedText).toContain(">>>>>>>");
  });

  it("sync supports dry-run, --yes confirmation guard, --delete-to-trash, and --verify", async () => {
    const left = path.join(tmpDir, "syncL");
    const right = path.join(tmpDir, "syncR");
    await fsp.mkdir(left);
    await fsp.mkdir(right);
    await fsp.writeFile(path.join(left, "a.txt"), "from-left");
    await fsp.writeFile(path.join(right, "b.txt"), "only-right");

    // Dry-run mirror-right exits 1 with diffs without modifying right
    const ioDry = makeMemoryStreams();
    expect(
      await runCli(["sync", left, right, "--mode", "mirror-right", "--dry-run", "--json"], {
        streams: ioDry.streams,
      })
    ).toBe(ExitCode.DIFFERENT);
    expect(await fsp.readFile(path.join(right, "b.txt"), "utf8")).toBe("only-right");

    // Mirror-right without --yes fails with USAGE (2)
    const ioNoYes = makeMemoryStreams();
    expect(
      await runCli(["sync", left, right, "--mode", "mirror-right"], { streams: ioNoYes.streams })
    ).toBe(ExitCode.USAGE);

    // Mirror-right with --yes --delete-to-trash --verify succeeds and preserves trash
    const ioSync = makeMemoryStreams();
    expect(
      await runCli(
        ["sync", left, right, "--mode", "mirror-right", "--yes", "--delete-to-trash", "--verify", "--json"],
        { streams: ioSync.streams }
      )
    ).toBe(ExitCode.OK);
    expect(await fsp.readFile(path.join(right, "a.txt"), "utf8")).toBe("from-left");
    await expect(fsp.stat(path.join(right, "b.txt"))).rejects.toThrow();
    expect(await fsp.stat(path.join(right, ".twincraft-trash"))).toBeTruthy();

    // update-right leaves right-only files untouched and is not a conflict
    await fsp.writeFile(path.join(right, "only-r.txt"), "keep");
    const ioKeep = makeMemoryStreams();
    expect(
      await runCli(["sync", left, right, "--mode", "update-right", "--yes", "--json"], {
        streams: ioKeep.streams,
      })
    ).toBe(ExitCode.OK);
    expect(await fsp.readFile(path.join(right, "only-r.txt"), "utf8")).toBe("keep");
  });

  it("patch applies cleanly, rejects bad hunks with exit 3, and blocks traversal outside --root", async () => {
    const root = path.join(tmpDir, "repo");
    await fsp.mkdir(root);
    await fsp.writeFile(path.join(root, "hello.txt"), "alpha\nbeta\ngamma\n");

    const patchFile = path.join(tmpDir, "good.patch");
    await fsp.writeFile(
      patchFile,
      "--- a/hello.txt\n+++ b/hello.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma\n"
    );

    const ioApply = makeMemoryStreams();
    expect(
      await runCli(["patch", patchFile, "--root", root, "--strip", "1", "--json"], {
        streams: ioApply.streams,
      })
    ).toBe(ExitCode.OK);
    expect(await fsp.readFile(path.join(root, "hello.txt"), "utf8")).toBe("alpha\nBETA\ngamma\n");

    // Re-applying non-matching hunk -> CONFLICT (3)
    const badPatch = path.join(tmpDir, "bad.patch");
    await fsp.writeFile(
      badPatch,
      "--- a/hello.txt\n+++ b/hello.txt\n@@ -1,3 +1,3 @@\n nope\n-missing\n+x\n zzz\n"
    );
    const ioBad = makeMemoryStreams();
    expect(
      await runCli(["patch", badPatch, "--root", root, "--strip", "1"], { streams: ioBad.streams })
    ).toBe(ExitCode.CONFLICT);

    // Traversal outside --root -> IO_ERROR (5)
    const evilPatch = path.join(tmpDir, "evil.patch");
    await fsp.writeFile(
      evilPatch,
      "--- a/../escape.txt\n+++ b/../escape.txt\n@@ -0,0 +1 @@\n+owned\n"
    );
    const ioEvil = makeMemoryStreams();
    expect(
      await runCli(["patch", evilPatch, "--root", root, "--strip", "1"], { streams: ioEvil.streams })
    ).toBe(ExitCode.IO_ERROR);
  });

  it("snapshot create/verify round-trips, detects drift, and reports render all formats", async () => {
    const tree = path.join(tmpDir, "tree");
    await fsp.mkdir(path.join(tree, "empty"), { recursive: true });
    await fsp.writeFile(path.join(tree, "file.txt"), "v1");
    const snap = path.join(tmpDir, "tree.twincraft-snap");

    const ioCreate = makeMemoryStreams();
    expect(
      await runCli(
        ["snapshot", "create", tree, "--output", snap, "--crc32", "--empty-dirs", "--json"],
        { streams: ioCreate.streams }
      )
    ).toBe(ExitCode.OK);

    const ioVerifyOk = makeMemoryStreams();
    expect(
      await runCli(["snapshot", "verify", snap, "--root", tree, "--crc32", "--json"], {
        streams: ioVerifyOk.streams,
      })
    ).toBe(ExitCode.OK);

    // Mutate file with same length -> CRC-32 catches drift!
    await fsp.writeFile(path.join(tree, "file.txt"), "v2");
    const ioVerifyDrift = makeMemoryStreams();
    expect(
      await runCli(["snapshot", "verify", snap, "--root", tree, "--crc32", "--json"], {
        streams: ioVerifyDrift.streams,
      })
    ).toBe(ExitCode.DIFFERENT);

    // Reports in html/md/txt/csv/json
    const f1 = path.join(tmpDir, "r1.txt");
    const f2 = path.join(tmpDir, "r2.txt");
    await fsp.writeFile(f1, "one\ntwo\nthree\n");
    await fsp.writeFile(f2, "one\nTWO\nthree\n");
    for (const fmt of ["html", "md", "txt", "csv", "json"] as const) {
      const ioRep = makeMemoryStreams();
      expect(
        await runCli(["report", f1, f2, "--format", fmt, "--include", "differences", "--context", "1"], {
          streams: ioRep.streams,
        })
      ).toBe(ExitCode.OK);
      expect(ioRep.getStdout().length).toBeGreaterThan(10);
    }

    // Config policy + rules validate
    const rulesPath = path.join(tmpDir, "rules.json");
    await fsp.writeFile(rulesPath, JSON.stringify({ whitespace: "ignore-all", case: "insensitive" }));
    const ioRules = makeMemoryStreams();
    expect(await runCli(["rules", "validate", rulesPath, "--json"], { streams: ioRules.streams })).toBe(
      ExitCode.OK
    );

    const cfgPath = path.join(tmpDir, "twincraft.config.json");
    await fsp.writeFile(cfgPath, JSON.stringify({ rulesFile: "rules.json", ignoreWhitespace: true }));
    const ioCfg = makeMemoryStreams();
    expect(
      await runCli(["compare", f1, f2, "--config", cfgPath, "--json"], { streams: ioCfg.streams })
    ).toBe(ExitCode.OK);
  });
});
