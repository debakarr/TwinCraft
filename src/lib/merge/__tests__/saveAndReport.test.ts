import { createHash } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { fsRegistry, MemoryProvider, readPathBytes, type MemoryFaultRule } from "@/lib/fs";
import { mergeThreeWay } from "@/lib/merge3";
import { SessionLockedError } from "@/lib/sessions/lock";
import {
  applyLineEndings,
  buildMergeReportData,
  buildOutputWithConflictMarkers,
  checkInputsStale,
  computeBackupPath,
  computeSha256Hex,
  createMergeReviewState,
  detectMergeEncoding,
  detectMergeLineEnding,
  encodeTextWithEncoding,
  fingerprintInputs,
  formatConflictMarkers,
  gateMergeSave,
  renderMergeReport,
  saveMergeOutput,
  applySingleResolution,
} from "@/lib/merge";

describe("merge save gating, encoding, backup, stale detection, and report", () => {
  const createdProviders: string[] = [];

  afterEach(() => {
    for (const id of createdProviders.splice(0)) {
      fsRegistry.unregister?.(id);
    }
  });

  async function registerMemProvider(
    id: string,
    files: Record<string, string | Uint8Array>,
    faultRules?: MemoryFaultRule[]
  ) {
    const provider = new MemoryProvider({ id, scheme: id });
    for (const [relPath, content] of Object.entries(files)) {
      const parts = relPath.split("/").filter(Boolean);
      if (parts.length > 1) {
        await provider.mkdir(`${id}://${parts.slice(0, -1).join("/")}`, { recursive: true });
      }
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
      await provider.write(`${id}://${relPath}`, bytes);
    }
    for (const rule of faultRules ?? []) {
      provider.addFault(rule);
    }
    fsRegistry.register(provider);
    createdProviders.push(id);
    return provider;
  }

  it("detects and encodes UTF-8, UTF-8 BOM, UTF-16 LE, UTF-16 BE and LF/CRLF/CR", () => {
    expect(detectMergeEncoding(encodeTextWithEncoding("hi", "utf-8"))).toBe("utf-8");
    expect(detectMergeEncoding(encodeTextWithEncoding("hi", "utf-8-bom"))).toBe("utf-8-bom");
    expect(detectMergeEncoding(encodeTextWithEncoding("hi", "utf-16le"))).toBe("utf-16le");
    expect(detectMergeEncoding(encodeTextWithEncoding("hi", "utf-16be"))).toBe("utf-16be");

    expect(detectMergeLineEnding("a\r\nb\r\n")).toBe("crlf");
    expect(detectMergeLineEnding("a\nb\n")).toBe("lf");
    expect(detectMergeLineEnding("a\rb\r")).toBe("cr");

    expect(applyLineEndings("a\r\nb\nc", "crlf")).toBe("a\r\nb\r\nc");
    expect(applyLineEndings("a\r\nb\nc", "lf")).toBe("a\nb\nc");
    expect(applyLineEndings("a\r\nb\nc", "cr")).toBe("a\rb\rc");
  });

  it("enforces all save-gating safety rules", () => {
    const baseParams = {
      locked: false,
      stale: { stale: false, changed: [] },
      unresolvedCount: 0,
      hasMarkersInDoc: false,
      allowConflicts: false,
      outputEmpty: false,
      targetHadContent: true,
      allowEmptyOverwrite: false,
      targetWritable: true,
      mode: "save" as const,
    };

    expect(gateMergeSave(baseParams).allowed).toBe(true);
    expect(gateMergeSave({ ...baseParams, locked: true })).toMatchObject({
      allowed: false,
      code: "LOCKED",
    });
    expect(
      gateMergeSave({
        ...baseParams,
        stale: {
          stale: true,
          changed: [{ slot: "right", path: "mem://r", displayName: "right.txt", reason: "modified" }],
        },
      })
    ).toMatchObject({ allowed: false, code: "STALE" });
    expect(gateMergeSave({ ...baseParams, unresolvedCount: 2 })).toMatchObject({
      allowed: false,
      code: "UNRESOLVED_CONFLICTS",
    });
    expect(gateMergeSave({ ...baseParams, hasMarkersInDoc: true })).toMatchObject({
      allowed: false,
      code: "UNRESOLVED_CONFLICTS",
    });
    expect(
      gateMergeSave({ ...baseParams, unresolvedCount: 2, allowConflicts: true }).allowed
    ).toBe(true);
    expect(gateMergeSave({ ...baseParams, targetWritable: false, mode: "save" })).toMatchObject({
      allowed: false,
      code: "READ_ONLY_TARGET",
    });
    expect(
      gateMergeSave({ ...baseParams, targetWritable: false, mode: "save-as" }).allowed
    ).toBe(true);
    expect(gateMergeSave({ ...baseParams, outputEmpty: true })).toMatchObject({
      allowed: false,
      code: "EMPTY_OVERWRITE",
    });
    expect(
      gateMergeSave({ ...baseParams, outputEmpty: true, allowEmptyOverwrite: true }).allowed
    ).toBe(true);
  });

  it("computes sibling backup paths only inside directory-backed authorized roots", () => {
    const memBackup = computeBackupPath("memtest://root/file.txt", Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(memBackup).toMatch(/^memtest:\/\/root\/file\.txt\.bak-\d{8}-\d{6}$/);

    // Single-file browser / desktop roots must NOT escape sandbox
    expect(computeBackupPath("browser://f1/file.txt")).toBeNull();
    expect(computeBackupPath("desktop://r1/file.txt")).toBeNull();
    // Directory-backed roots allow sibling backup
    expect(computeBackupPath("browser://d1/proj/file.txt")).toMatch(/^browser:\/\/d1\/proj\/file\.txt\.bak-/);
    expect(computeBackupPath("desktop://r1/proj/file.txt")).toMatch(/^desktop:\/\/r1\/proj\/file\.txt\.bak-/);
  });

  it("writes via @/lib/fs writePath with backup, enforces session lock, and never marks saved on write failure", async () => {
    const scheme = "mergesave1";
    await registerMemProvider(scheme, {
      "dir/base.txt": "a\nshared\nc\n",
      "dir/left.txt": "a\nleft\nc\n",
      "dir/right.txt": "a\nright\nc\n",
    });

    const target = `${scheme}://dir/right.txt`;

    // Locked session rejects before any write
    await expect(
      saveMergeOutput({
        mode: "save",
        targetPath: target,
        suggestedName: "right.txt",
        content: "a\nleft\nc\n",
        encoding: "utf-8",
        lineEnding: "lf",
        locked: true,
        unresolvedCount: 0,
        allowConflicts: false,
        backupBeforeOverwrite: true,
        stale: { stale: false, changed: [] },
        targetHadContent: true,
        allowEmptyOverwrite: false,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);

    // Clean save writes target with CRLF + UTF-8 BOM and creates backup of original bytes
    const res = await saveMergeOutput({
      mode: "save",
      targetPath: target,
      suggestedName: "right.txt",
      content: "a\nleft\nc\n",
      encoding: "utf-8-bom",
      lineEnding: "crlf",
      locked: false,
      unresolvedCount: 0,
      allowConflicts: false,
      backupBeforeOverwrite: true,
      stale: { stale: false, changed: [] },
      targetHadContent: true,
      allowEmptyOverwrite: false,
    });

    expect(res.saved).toBe(true);
    expect(res.mode).toBe("handle");
    expect(res.backupPath).toBeTruthy();

    const writtenBytes = await readPathBytes(target);
    expect(detectMergeEncoding(writtenBytes)).toBe("utf-8-bom");
    expect(new TextDecoder().decode(writtenBytes.subarray(3))).toBe("a\r\nleft\r\nc\r\n");

    const backupBytes = await readPathBytes(res.backupPath!);
    expect(new TextDecoder().decode(backupBytes)).toBe("a\nright\nc\n");

    // Injected I/O failure must throw and NOT fall back or report saved
    const failScheme = "mergesavefail";
    await registerMemProvider(
      failScheme,
      { "dir/right.txt": "orig\n" },
      [{ op: "write", errorCode: "EIO", message: "disk full" }]
    );
    await expect(
      saveMergeOutput({
        mode: "save",
        targetPath: `${failScheme}://dir/right.txt`,
        suggestedName: "right.txt",
        content: "new\n",
        encoding: "utf-8",
        lineEnding: "lf",
        locked: false,
        unresolvedCount: 0,
        allowConflicts: false,
        backupBeforeOverwrite: false,
        stale: { stale: false, changed: [] },
        targetHadContent: true,
        allowEmptyOverwrite: false,
      })
    ).rejects.toThrow(/disk full/i);
  });

  it("detects modified and missing input files via checkInputsStale", async () => {
    const scheme = "mergestale";
    const provider = await registerMemProvider(scheme, {
      "dir/base.txt": "b\n",
      "dir/left.txt": "l\n",
      "dir/right.txt": "r\n",
    });

    const paths = {
      base: `${scheme}://dir/base.txt`,
      left: `${scheme}://dir/left.txt`,
      right: `${scheme}://dir/right.txt`,
    };
    const fps = await fingerprintInputs(paths);
    expect((await checkInputsStale(fps)).stale).toBe(false);

    // Externally modify left and delete right
    await provider.write(paths.left, new TextEncoder().encode("left externally edited\n"));
    await provider.remove(paths.right);

    const stale = await checkInputsStale(fps);
    expect(stale.stale).toBe(true);
    expect(stale.changed).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ slot: "left", reason: "modified" }),
        expect.objectContaining({ slot: "right", reason: "missing" }),
      ])
    );
  });

  it("formats explicit conflict markers with custom labels and optional diff3 base", () => {
    const result = mergeThreeWay("h\nbase\nf\n", "h\nleft\nf\n", "h\nright\nf\n");
    const conflictSeg = result.segments.find((s) => !s.resolved)!;
    const markers = formatConflictMarkers(conflictSeg, {
      left: "ours.ts",
      base: "ancestor.ts",
      right: "theirs.ts",
      includeBase: true,
    });
    expect(markers).toEqual([
      "<<<<<<< ours.ts",
      "left",
      "||||||| ancestor.ts",
      "base",
      "=======",
      "right",
      ">>>>>>> theirs.ts",
    ]);

    const state = createMergeReviewState(result);
    const out = buildOutputWithConflictMarkers(result, state.segments, {
      left: "L",
      right: "R",
    });
    expect(out).toBe("h\n<<<<<<< L\nleft\n=======\nright\n>>>>>>> R\nf\n");

    // Preserves manual edits in surrounding segments when currentDoc + remapped ranges are provided
    const withManual = buildOutputWithConflictMarkers(
      result,
      state.segments,
      { left: "L", right: "R" },
      "// manual header\nh\nf\n",
      [
        { segIdx: 0, startLine: 0, endLine: 2 },
        { segIdx: 1, startLine: 2, endLine: 2 },
        { segIdx: 2, startLine: 2, endLine: 3 },
      ]
    );
    expect(withManual).toBe("// manual header\nh\n<<<<<<< L\nleft\n=======\nright\n>>>>>>> R\nf\n");
  });

  it("builds truthful merge report with exact SHA-256 and safe Markdown/HTML/CSV/JSON rendering", async () => {
    const result = mergeThreeWay("h\nbase\nf\n", "h\nleft\nf\n", "h\nright\nf\n");
    let state = createMergeReviewState(result);
    const cIdx = state.segments.find((s) => s.changeType === "conflict")!.index;
    state = applySingleResolution(state, result, cIdx, { kind: "left" });
    state = {
      ...state,
      segments: state.segments.map((s) =>
        s.index === cIdx ? { ...s, note: '=SUM(A1:A2) <script>alert("xss")</script>' } : s
      ),
    };

    const outputDoc = "h\nleft\nf\n";
    const expectedHash = createHash("sha256").update(outputDoc, "utf8").digest("hex");
    expect(await computeSha256Hex(new TextEncoder().encode(outputDoc))).toBe(expectedHash);

    const unsavedReport = await buildMergeReportData({
      result,
      reviewState: state,
      outputDoc,
      encoding: "utf-8",
      lineEnding: "lf",
      saved: false,
      savedPath: "desktop://r1/right.txt",
      savedAt: "2026-01-01T00:00:00.000Z",
      sources: {
        base: { displayName: "base.txt", path: "mem://base.txt" },
        left: { displayName: "left.txt", path: "mem://left.txt" },
        right: { displayName: "right.txt", path: "mem://right.txt" },
      },
    });

    // Must NEVER claim saved when saved === false
    expect(unsavedReport.saved).toBe(false);
    expect(unsavedReport.savedPath).toBeNull();
    expect(unsavedReport.output.sha256).toBe(expectedHash);
    expect(unsavedReport.summary.unresolved).toBe(0);
    expect(unsavedReport.summary.userResolved).toBe(1);

    const md = renderMergeReport(unsavedReport, "markdown");
    expect(md).toContain("Not saved");
    expect(md).toContain(expectedHash);

    const html = renderMergeReport(unsavedReport, "html");
    expect(html).toContain("Not saved");
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;");

    const csv = renderMergeReport(unsavedReport, "csv");
    // Formula injection neutralized with leading apostrophe
    expect(csv).toContain("'=SUM(A1:A2)");

    const json = JSON.parse(renderMergeReport(unsavedReport, "json"));
    expect(json.saved).toBe(false);
    expect(json.output.sha256).toBe(expectedHash);
  });
});
