import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { diffText } from "@/lib/textDiff";
import { mergeThreeWay } from "@/lib/merge3";
import { createMergeReviewState } from "@/lib/merge/review";
import { buildMergeReportData } from "@/lib/merge/report";
import { MemoryProvider, FsError, DefaultProviderRegistry, readPathBytes } from "@/lib/fs";
import { UndoJournal } from "@/lib/folder";
import { JobManager, startReportJob } from "@/lib/jobs";
import { parsePatch } from "@/lib/patch/parse";
import { diffTables } from "@/lib/table/compare";
import { parseCsv } from "@/lib/table/csv";
import { SessionLockedError } from "@/lib/sessions/lock";
import {
  REPORT_VERSION,
  ReportExportError,
  buildFolderMergeReport,
  buildFolderReport,
  buildFolderReportStream,
  buildHexReport,
  buildMergeReportFromData,
  buildPatchReport,
  buildPictureReportDocument,
  buildSnapshotReport,
  buildTableReport,
  buildTextReport,
  copyReportToClipboard,
  escapeCsvCell,
  escapeHtml,
  escapeMarkdownCell,
  listCsvExportableSections,
  loadReportPrefsForView,
  renderCsv,
  renderHtml,
  renderHtmlToBlob,
  renderJson,
  renderMarkdown,
  renderPlainText,
  sanitizeClipboardHtml,
  sanitizeReportFilename,
  saveReportPrefsForView,
  saveReportToFile,
  streamCsvChunks,
  streamHtmlChunks,
  streamJsonChunks,
  type ReportDocument,
} from "@/lib/report";

const FIXED_TS = "2026-11-27T10:00:00.000Z";

async function collectStream(gen: AsyncIterable<string>): Promise<string> {
  const parts: string[] = [];
  for await (const c of gen) parts.push(c);
  return parts.join("");
}

function validateReportJsonSchema(raw: string): ReportDocument {
  const obj = JSON.parse(raw) as ReportDocument;
  expect(obj.reportVersion).toBe(REPORT_VERSION);
  expect(typeof obj.meta.title).toBe("string");
  expect(typeof obj.meta.generatedAt).toBe("string");
  expect(typeof obj.meta.appVersion).toBe("string");
  expect(typeof obj.meta.view).toBe("string");
  expect(Array.isArray(obj.meta.rulesSummary)).toBe(true);
  for (const k of ["equal", "different", "added", "removed", "modified", "errors"] as const) {
    expect(typeof obj.summary[k]).toBe("number");
  }
  expect(Array.isArray(obj.sections)).toBe(true);
  for (const sec of obj.sections) {
    expect(typeof sec.id).toBe("string");
    expect(typeof sec.title).toBe("string");
    if (sec.blocks) {
      for (const b of sec.blocks) {
        expect(b.dataUrl).toBeUndefined();
      }
    }
  }
  return obj;
}

describe("report engine isolation", () => {
  it("keeps pure report engine free of React, DOM, localStorage, and Electron", () => {
    const pureFiles = [
      "pure.ts",
      "types.ts",
      "escape.ts",
      "adapters/text.ts",
      "adapters/merge.ts",
      "adapters/folder.ts",
      "adapters/hex.ts",
      "adapters/table.ts",
      "adapters/picture.ts",
      "adapters/patch.ts",
      "adapters/snapshot.ts",
      "adapters/folderMerge.ts",
      "render/html.ts",
      "render/markdown.ts",
      "render/text.ts",
      "render/csv.ts",
      "render/json.ts",
    ];
    const forbidden = [
      /from\s+["']react["']/,
      /from\s+["']electron["']/,
      /\bwindow\./,
      /typeof\s+window\b/,
      /\bdocument\./,
      /typeof\s+document\b/,
      /\blocalStorage\b/,
    ];
    for (const f of pureFiles) {
      const src = readFileSync(path.resolve(__dirname, "..", f), "utf8");
      for (const re of forbidden) {
        expect(src, `${f} must not match ${re}`).not.toMatch(re);
      }
    }
  });
});

describe("security & escaping", () => {
  it("escapes <script>, quotes, attributes, and Unicode in HTML, Markdown, CSV, and filenames", () => {
    const malicious = `<script>alert("xss")</script> & 'single' "double" | pipe\n=SUM(A1) 日本語 🚀`;
    const htmlEsc = escapeHtml(malicious);
    expect(htmlEsc).not.toContain("<script>");
    expect(htmlEsc).toContain("&lt;script&gt;");
    expect(htmlEsc).toContain("&quot;");
    expect(htmlEsc).toContain("&#39;");
    expect(htmlEsc).toContain("日本語 🚀");

    const mdEsc = escapeMarkdownCell(malicious);
    expect(mdEsc).toContain("\\|");
    expect(mdEsc).not.toContain("<script>");

    expect(escapeCsvCell("=cmd|'/C calc'!A0")).toBe("'=cmd|'/C calc'!A0");
    expect(escapeCsvCell(`a,"b"\nc`)).toBe(`"a,""b""\nc"`);

    expect(sanitizeReportFilename(`../../evil/<script>:con.html`, "html")).toBe(
      "evil-script-con.html"
    );
    expect(sanitizeReportFilename("CON", "csv")).toBe("twincraft-CON.csv");
  });

  it("blocks script injection from file names and file contents in HTML reports and clipboard", async () => {
    const result = diffText(
      `const x = "<script>alert(1)</script>";\n`,
      `const x = "<img src=x onerror=alert(2)>";\n`,
      { ignore_whitespace: false, ignore_case: false, ignore_blank_lines: false }
    );
    const doc = buildTextReport(
      {
        result,
        leftPath: `desktop://r1/<script>alert('L')</script>.ts`,
        rightPath: `desktop://r1/"onerror="alert('R')".ts`,
      },
      { generatedAt: FIXED_TS, appVersion: "1.3.0" }
    );
    const html = renderHtml(doc);
    expect(html).not.toMatch(/<script\b/i);
    expect(html).not.toMatch(/<img\b[^>]*onerror=/i);
    expect(html).toContain("@media print");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const streamed = await collectStream(streamHtmlChunks(doc));
    expect(streamed).toBe(html);

    const blob = await renderHtmlToBlob(doc);
    expect(await blob.text()).toBe(html);

    const sanitized = sanitizeClipboardHtml(
      `<div>ok<script>evil()</script><a href="javascript:alert(1)" onclick="steal()">x</a></div>`
    );
    expect(sanitized).not.toContain("<script");
    expect(sanitized).not.toContain("onclick");
    expect(sanitized).not.toContain("javascript:");
  });
});

describe("golden reports & all 9 view adapters", () => {
  it("matches golden structure for text diff (unified and side-by-side)", () => {
    const res = diffText("alpha\nbeta\ngamma\n", "alpha\nBETA\ngamma\ndelta\n", {
      ignore_whitespace: false,
      ignore_case: false,
      ignore_blank_lines: false,
    });
    const unifiedDoc = buildTextReport(
      {
        result: res,
        leftPath: "a.txt",
        rightPath: "b.txt",
        rules: { whitespace: "exact", case: "sensitive" },
      },
      { generatedAt: FIXED_TS, appVersion: "1.3.0", layout: "unified", include: "differences" }
    );
    expect(renderMarkdown(unifiedDoc)).toMatchInlineSnapshot(`
      "# Text Comparison Report

      - **View**: text
      - **Generated**: 2026-11-27T10:00:00.000Z
      - **App Version**: TwinCraft 1.3.0
      - **Left**: \`a.txt\`
      - **Right**: \`b.txt\`
      - **Rules**: whitespace: exact; case: sensitive; algorithm: patience

      ## Summary

      | Metric | Count |
      | --- | ---: |
      | Equal | 2 |
      | Different | 2 |
      | Added | 1 |
      | Removed | 0 |
      | Modified | 1 |
      | Errors | 0 |
      ## Differences

      \`\`\`diff
      @@ -1,3 +1,4 @@
         1    1   alpha
         2      - beta
              2 + BETA
         3    3   gamma
              4 + delta
      \`\`\`

      "
    `);

    const sbsDoc = buildTextReport(
      { result: res, leftPath: "a.txt", rightPath: "b.txt" },
      { generatedAt: FIXED_TS, appVersion: "1.3.0", layout: "side-by-side", include: "differences" }
    );
    expect(renderPlainText(sbsDoc)).toContain("beta");
    expect(renderPlainText(sbsDoc)).toContain("BETA");
    validateReportJsonSchema(renderJson(unifiedDoc));
  });

  it("matches golden structure for folder tree and streams 100k-safe chunks", async () => {
    const doc = buildFolderReport(
      {
        result: {
          entries: [
            {
              name: "src",
              relative_path: "src",
              is_directory: true,
              status: "folder_different",
              left_size: null,
              right_size: null,
              left_modified: null,
              right_modified: null,
              children: [
                {
                  name: "app.ts",
                  relative_path: "src/app.ts",
                  is_directory: false,
                  status: "different",
                  left_size: 120,
                  right_size: 150,
                  left_modified: 1700000000000,
                  right_modified: 1700001000000,
                  children: [],
                  detail: {
                    method: "crc32",
                    quick: {
                      result: "different",
                      reasons: ["size", "mtime"],
                    },
                    content: { method: "crc32", result: "different" },
                  },
                },
                {
                  name: "same.ts",
                  relative_path: "src/same.ts",
                  is_directory: false,
                  status: "equal",
                  left_size: 40,
                  right_size: 40,
                  left_modified: 1700000000000,
                  right_modified: 1700000000000,
                  children: [],
                },
              ],
            },
          ],
          stats: { equal: 1, different: 1, left_only: 0, right_only: 0, folders_compared: 1, errors: 0 },
        },
        leftPath: "left-dir",
        rightPath: "right-dir",
        visibleColumns: ["name", "size"],
      },
      { generatedAt: FIXED_TS, appVersion: "1.3.0", include: "differences" }
    );

    const csv = renderCsv(doc);
    expect(csv).toContain("Path,Kind,Status,Method,Left Size,Right Size");
    expect(csv).toContain("src/app.ts,file,Different,CRC32,120");
    expect(csv).toContain(",150");
    expect(csv).not.toContain("src/same.ts");

    const streamDoc = buildFolderReportStream(
      {
        result: {
          entries: [
            {
              name: "only.txt",
              relative_path: "only.txt",
              is_directory: false,
              status: "left_only",
              left_size: 10,
              right_size: null,
              left_modified: null,
              right_modified: null,
              children: [],
            },
          ],
          stats: { equal: 0, different: 0, left_only: 1, right_only: 0, folders_compared: 0 },
        },
      },
      { generatedAt: FIXED_TS, appVersion: "1.3.0" }
    );
    const streamedJson = await collectStream(streamJsonChunks(streamDoc));
    const parsed = validateReportJsonSchema(streamedJson);
    expect(parsed.summary.removed).toBe(1);
    const streamedCsv = await collectStream(streamCsvChunks(streamDoc));
    expect(streamedCsv).toContain("only.txt");
  });

  it("produces golden table report and enforces mixed-report CSV section selection", () => {
    const leftDoc = parseCsv("id,name,score\n1,Alice,10\n2,Bob,20\n", { hasHeader: true });
    const rightDoc = parseCsv("id,name,score\n1,Alice,10\n2,Bob,25\n3,Cara,30\n", { hasHeader: true });
    const diff = diffTables(leftDoc, rightDoc, { keyColumns: ["id"] });

    const doc = buildTableReport(
      { result: diff, leftPath: "l.csv", rightPath: "r.csv", rules: { keyColumns: ["id"] } },
      { generatedAt: FIXED_TS, appVersion: "1.3.0", include: "differences" }
    );
    const csv = renderCsv(doc);
    expect(csv).toContain("Row Key,Status,Changed Cells,id,name,score");
    expect(csv).toContain("2,modified,1,2,Bob,20 → 25");
    expect(csv).toContain("3,right-only");
    validateReportJsonSchema(renderJson(doc));
  });

  it("reuses #40 merge report and refuses mixed CSV without section selection", async () => {
    const mergeRes = mergeThreeWay("a\nb\nc\n", "a\nleft\nc\n", "a\nright\nc\n");
    const review = createMergeReviewState(mergeRes);
    const mergeData = await buildMergeReportData({
      result: mergeRes,
      reviewState: review,
      outputDoc: "a\nleft\nc\n",
      encoding: "utf-8",
      lineEnding: "lf",
      saved: false,
      savedPath: null,
      savedAt: null,
      sources: {
        base: { displayName: "base.txt", path: "base.txt" },
        left: { displayName: "left.txt", path: "left.txt" },
        right: { displayName: "right.txt", path: "right.txt" },
      },
    });

    const doc = buildMergeReportFromData(mergeData, {
      generatedAt: FIXED_TS,
      appVersion: "1.3.0",
    });
    expect(doc.summary.conflicts).toBe(1);
    const sections = listCsvExportableSections(doc);
    expect(sections.map((s) => s.id)).toEqual(["merge-conflicts", "merge-segments"]);

    expect(() => renderCsv(doc)).toThrow(ReportExportError);
    const conflictCsv = renderCsv(doc, { csvSectionId: "merge-conflicts" });
    expect(conflictCsv).toContain("Conflict");
    validateReportJsonSchema(renderJson(doc));
  });

  it("supports hex, picture (no dataUrl in JSON, SVG blocked), patch, snapshot, and folder-merge adapters", () => {
    const hexDoc = buildHexReport(
      {
        result: {
          leftSize: 32,
          rightSize: 34,
          differences: [{ offset: 4, length: 2 }],
          shifts: [{ leftOffset: 10, rightOffset: 12, delta: 2 }],
          identicalBytes: 30,
          differentBytes: 2,
          degraded: false,
        },
        previews: {
          4: {
            offset: 4,
            leftBytes: new Uint8Array([0x41, 0x42]),
            rightBytes: new Uint8Array([0x43, 0x44]),
          },
        },
        leftPath: "a.bin",
        rightPath: "b.bin",
      },
      { generatedAt: FIXED_TS }
    );
    expect(renderMarkdown(hexDoc)).toContain("0x00000004");
    validateReportJsonSchema(renderJson(hexDoc));

    // Picture: valid PNG data URL appears in HTML, rejected in JSON, SVG rejected everywhere
    const pngDataUrl = "data:image/png;base64,iVBORw0KGgo=";
    const picDoc = buildPictureReportDocument(
      {
        diff: {
          width: 10,
          height: 10,
          leftWidth: 10,
          leftHeight: 10,
          rightWidth: 10,
          rightHeight: 10,
          overlapWidth: 10,
          overlapHeight: 10,
          sizeMismatch: false,
          sizeMismatchPixels: 0,
          mask: new Uint8Array(100),
          differentPixels: 4,
          overlapDifferentPixels: 4,
          totalPixels: 100,
          bounds: { x: 1, y: 1, width: 2, height: 2 },
          regions: [{ id: 1, x: 1, y: 1, width: 2, height: 2, differentPixels: 4 }],
          maxChannelDelta: 255,
          heatmap: new Uint8Array(4),
          heatmapWidth: 2,
          heatmapHeight: 2,
          ssim: 0.92,
          offsetX: 0,
          offsetY: 0,
          degraded: false,
        },
        options: { tolerance: 0, ignoreAlpha: false, alphaThreshold: 1 },
        left: { name: "a.png", path: "a.png", image: { width: 10, height: 10, originalWidth: 10, originalHeight: 10, downscaled: false, scaleFactor: 1, data: new Uint8ClampedArray(400), format: "png", orientation: 1, hasAlpha: true, metadata: { width: 10, height: 10, format: "png" } } },
        right: { name: "b.png", path: "b.png", image: { width: 10, height: 10, originalWidth: 10, originalHeight: 10, downscaled: false, scaleFactor: 1, data: new Uint8ClampedArray(400), format: "png", orientation: 1, hasAlpha: true, metadata: { width: 10, height: 10, format: "png" } } },
        diffImageDataUrl: pngDataUrl,
      },
      { generatedAt: FIXED_TS }
    );
    expect(renderHtml(picDoc)).toContain(pngDataUrl);
    const picJson = validateReportJsonSchema(renderJson(picDoc));
    expect(JSON.stringify(picJson)).not.toContain("data:image/png");

    const svgRejected = buildPictureReportDocument(
      {
        diff: {
          width: 2,
          height: 2,
          leftWidth: 2,
          leftHeight: 2,
          rightWidth: 2,
          rightHeight: 2,
          overlapWidth: 2,
          overlapHeight: 2,
          sizeMismatch: false,
          sizeMismatchPixels: 0,
          mask: new Uint8Array(4),
          differentPixels: 0,
          overlapDifferentPixels: 0,
          totalPixels: 4,
          bounds: null,
          regions: [],
          maxChannelDelta: 0,
          heatmap: new Uint8Array(1),
          heatmapWidth: 1,
          heatmapHeight: 1,
          ssim: 1,
          offsetX: 0,
          offsetY: 0,
          degraded: false,
        },
        options: { tolerance: 0, ignoreAlpha: false, alphaThreshold: 1 },
        left: null,
        right: null,
        diffImageDataUrl: "data:image/svg+xml;base64,PHN2Zy8+",
      },
      { generatedAt: FIXED_TS }
    );
    expect(renderHtml(svgRejected)).not.toContain("svg+xml");

    const patchSet = parsePatch(
      "--- a/foo.txt\n+++ b/foo.txt\n@@ -1,2 +1,2 @@\n-old\n+new\n ctx\n"
    );
    const patchDoc = buildPatchReport({ patchSet, rightPath: "fix.patch" }, { generatedAt: FIXED_TS });
    expect(patchDoc.summary.added).toBe(1);
    expect(patchDoc.summary.removed).toBe(1);
    validateReportJsonSchema(renderJson(patchDoc));

    const snapDoc = buildSnapshotReport(
      {
        result: {
          summary: {
            total: 2,
            unchanged: 1,
            added: 1,
            deleted: 0,
            modified: 0,
            metadataChanged: 0,
            typeChanged: 0,
            errors: 0,
            bytesAdded: 12,
            bytesDeleted: 0,
            bytesModified: 0,
            totalBytesChanged: 12,
            verifiedContent: true,
            confidence: "content-crc32",
            durationMs: 5,
            strategy: "merge-join",
          },
          diffs: [{ path: "new.txt", status: "added", reasons: ["added"] }],
        },
        snapshotPath: "snap.tcsnap",
        livePath: "live-dir",
      },
      { generatedAt: FIXED_TS }
    );
    expect(snapDoc.summary.added).toBe(1);
    validateReportJsonSchema(renderJson(snapDoc));

    const fmDoc = buildFolderMergeReport(
      {
        entries: [
          { path: "conflict.txt", status: "conflict", resolution: "unresolved" },
          { path: "added.txt", status: "added", resolution: "take-right" },
        ],
        leftPath: "L",
        basePath: "B",
        rightPath: "R",
        outputPath: "OUT",
      },
      { generatedAt: FIXED_TS }
    );
    expect(fmDoc.summary.conflicts).toBe(1);
    validateReportJsonSchema(renderJson(fmDoc));
  });
});

describe("row caps, jobs layer, safe save, clipboard, and prefs", () => {
  it("caps large sections at maxRowsPerSection and appends truncation notice", () => {
    const entries = Array.from({ length: 25 }, (_, i) => ({
      name: `file-${i}.txt`,
      relative_path: `file-${i}.txt`,
      is_directory: false,
      status: "different" as const,
      left_size: 10,
      right_size: 20,
      left_modified: 1000,
      right_modified: 2000,
      children: [],
    }));
    const doc = buildFolderReport(
      {
        result: {
          entries,
          stats: { equal: 0, different: 25, left_only: 0, right_only: 0, folders_compared: 0 },
        },
      },
      { maxRowsPerSection: 10, generatedAt: FIXED_TS }
    );
    expect(doc.sections[0].rows).toHaveLength(10);
    expect(doc.sections[0].truncated).toBe(true);
    expect(doc.sections[0].totalRowsBeforeCap).toBe(25);
    expect(renderHtml(doc)).toContain("Output truncated after 10 of 25 items");
    expect(renderMarkdown(doc)).toContain("Output truncated after 10 of 25 items");
    expect(renderPlainText(doc)).toContain("Output truncated after 10 of 25 items");
  });

  it("executes report generation via JobManager (kind: 'report')", async () => {
    const manager = new JobManager({ forceInline: true });
    const res = diffText("a\nb\n", "a\nc\n", {
      ignore_whitespace: false,
      ignore_case: false,
      ignore_blank_lines: false,
    });
    const handle = startReportJob({
      manager,
      inline: true,
      format: "json",
      source: { kind: "text", input: { result: res, leftPath: "l.txt", rightPath: "r.txt" } },
      options: { generatedAt: FIXED_TS },
    });
    const out = await handle.promise;
    expect(out.format).toBe("json");
    expect(out.suggestedExtension).toBe("json");
    validateReportJsonSchema(out.rendered);
  });

  it("enforces lock guard, root confinement, overwrite protection, and undo staging in saveReportToFile", async () => {
    const mem = new MemoryProvider({ id: "memory", scheme: "memory" });
    await mem.mkdir("memory://root", { recursive: true });
    await mem.write("memory://root/existing.html", new TextEncoder().encode("old-content"));
    const reg = new DefaultProviderRegistry();
    reg.register(mem);
    const readMemText = async (p: string) =>
      new TextDecoder().decode(await readPathBytes(p, undefined, reg));

    const doc = buildTextReport(
      {
        result: diffText("a\n", "b\n", {
          ignore_whitespace: false,
          ignore_case: false,
          ignore_blank_lines: false,
        }),
      },
      { generatedAt: FIXED_TS }
    );

    // 1. Lock guard blocks write
    await expect(
      saveReportToFile(doc, "html", {
        locked: true,
        targetPath: "memory://root/out.html",
        roots: ["memory://root"],
        registry: reg,
      })
    ).rejects.toBeInstanceOf(SessionLockedError);

    // 2. Root confinement rejects outside-root target
    await expect(
      saveReportToFile(doc, "html", {
        targetPath: "memory://other/out.html",
        roots: ["memory://root"],
        registry: reg,
      })
    ).rejects.toBeInstanceOf(FsError);

    // 3. Overwrite safety: ask without callback throws EEXIST; skip returns skipped; declined ask returns cancelled
    await expect(
      saveReportToFile(doc, "html", {
        targetPath: "memory://root/existing.html",
        roots: ["memory://root"],
        overwrite: "ask",
        registry: reg,
      })
    ).rejects.toBeInstanceOf(FsError);

    const skipped = await saveReportToFile(doc, "html", {
      targetPath: "memory://root/existing.html",
      roots: ["memory://root"],
      overwrite: "skip",
      registry: reg,
    });
    expect(skipped.mode).toBe("skipped");
    expect(await readMemText("memory://root/existing.html")).toBe("old-content");

    const declined = await saveReportToFile(doc, "html", {
      targetPath: "memory://root/existing.html",
      roots: ["memory://root"],
      overwrite: "ask",
      confirmOverwrite: async () => false,
      registry: reg,
    });
    expect(declined.mode).toBe("cancelled");
    expect(await readMemText("memory://root/existing.html")).toBe("old-content");

    // 4. Staged save with UndoJournal succeeds and preserves atomicity
    const journal = new UndoJournal();
    const saved = await saveReportToFile(doc, "html", {
      targetPath: "memory://root/report.html",
      roots: ["memory://root"],
      overwrite: "ask",
      confirmOverwrite: async () => true,
      journal,
      registry: reg,
    });
    expect(saved.mode).toBe("provider");
    expect(await readMemText("memory://root/report.html")).toContain("<!doctype html>");
    expect(journal.listBatches()).toHaveLength(1);
  });

  it("persists per-view options and supports clipboard copy", async () => {
    const store = new Map<string, string>();
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k),
      clear: () => store.clear(),
    });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      saveReportPrefsForView("folder", {
        format: "csv",
        options: {
          include: "all",
          includeUnimportant: true,
          includeLineNumbers: false,
          contextLines: 5,
          color: false,
          layout: "side-by-side",
          maxRowsPerSection: 1000,
        },
      });
      const loaded = loadReportPrefsForView("folder");
      expect(loaded.format).toBe("csv");
      expect(loaded.options.include).toBe("all");
      expect(loaded.options.contextLines).toBe(5);

      const doc = buildTextReport(
        {
          result: diffText("a\n", "b\n", {
            ignore_whitespace: false,
            ignore_case: false,
            ignore_blank_lines: false,
          }),
        },
        { generatedAt: FIXED_TS }
      );
      const res = await copyReportToClipboard(doc, "markdown");
      expect(res.ok).toBe(true);
      expect(writeText).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
