import { afterEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs/promises";
import { createZipBytes } from "@/lib/fs/archive/zipWriter";
import { MemoryProvider, fsRegistry } from "@/lib/fs";
import { compareFolders, defaultFolderOptions } from "@/lib/folderOps";
import { executeJob, startExtractTextJob } from "@/lib/jobs";
import { RULES_VERSION } from "@/lib/compare";
import {
  ConversionError,
  ExtractionCache,
  clearExtractionCache,
  extractDocumentBytes,
  registerExtractor,
  resetExtractors,
  type TextExtractor,
} from "../index";
import { runExternalConverterProcess } from "../../../../electron/converterIpc.mjs";

const enc = (s: string) => new TextEncoder().encode(s);

function buildMinimalPdf(contentStream: string, extra = ""): Uint8Array {
  const parts = [
    "%PDF-1.4\n",
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
    extra,
    "%%EOF\n",
  ];
  return enc(parts.join(""));
}

async function buildDocx(bodyXml: string, extraEntries: Array<{ path: string; data: string }> = []): Promise<Uint8Array> {
  const docXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
    bodyXml +
    `</w:body></w:document>`;
  return createZipBytes([
    { path: "word/document.xml", data: docXml },
    ...extraEntries,
  ]);
}

async function buildXlsx(): Promise<Uint8Array> {
  const workbook =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    `<sheet name="Summary" sheetId="1" r:id="rId1"/>` +
    `<sheet name="Details" sheetId="2" r:id="rId2"/>` +
    `</sheets></workbook>`;
  const rels =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Relationships>` +
    `<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Target="worksheets/sheet2.xml"/>` +
    `</Relationships>`;
  const sharedStrings =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Widget</t></si></sst>`;
  const sheet1 =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><f>10+5</f><v>15</v></c></row>` +
    `</sheetData></worksheet>`;
  const sheet2 =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Note</t></is></c><c r="C1"><f>SUM(A1:A2)</f></c></row>` +
    `</sheetData></worksheet>`;

  return createZipBytes([
    { path: "xl/workbook.xml", data: workbook },
    { path: "xl/_rels/workbook.xml.rels", data: rels },
    { path: "xl/sharedStrings.xml", data: sharedStrings },
    { path: "xl/worksheets/sheet1.xml", data: sheet1 },
    { path: "xl/worksheets/sheet2.xml", data: sheet2 },
  ]);
}

async function buildOdt(bodyXml: string, encrypted = false): Promise<Uint8Array> {
  const contentXml =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" ` +
    `xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0" ` +
    `xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0">` +
    `<office:body><office:text>${bodyXml}</office:text></office:body></office:document-content>`;
  const manifestXml = encrypted
    ? `<manifest:manifest><manifest:file-entry manifest:full-path="content.xml"><manifest:encryption-data/></manifest:file-entry></manifest:manifest>`
    : `<manifest:manifest><manifest:file-entry manifest:full-path="content.xml"/></manifest:manifest>`;
  return createZipBytes([
    { path: "content.xml", data: contentXml },
    { path: "META-INF/manifest.xml", data: manifestXml },
  ]);
}

afterEach(() => {
  resetExtractors();
  clearExtractionCache();
});

describe("built-in document text extractors", () => {
  it("extracts PDF text, reports image-only PDFs, and refuses encrypted PDFs", async () => {
    const pdf = buildMinimalPdf("BT /F1 12 Tf 72 720 Td (Hello PDF World) Tj 0 -16 Td [(Line ) -200 (Two)] TJ ET");
    const res = await extractDocumentBytes(pdf, "sample.pdf");
    expect(res.extractorId).toBe("pdf");
    expect(res.text).toContain("Hello PDF World");
    expect(res.text).toContain("Line");
    expect(res.text).toContain("Two");
    expect(res.blocks?.length).toBeGreaterThan(0);

    // Image-only PDF reports "no extractable text"
    const imagePdf = buildMinimalPdf("", "5 0 obj\n<< /Type /XObject /Subtype /Image /Length 4 >>\nstream\n1234\nendstream\nendobj\n");
    const imgRes = await extractDocumentBytes(imagePdf, "scan.pdf");
    expect(imgRes.text).toBe("");
    expect(imgRes.warnings.some((w) => /no extractable text/i.test(w))).toBe(true);

    // Encrypted PDF is refused with ConversionError("ENCRYPTED")
    const encPdf = buildMinimalPdf("BT (secret) Tj ET", "trailer << /Encrypt 9 0 R >>\n");
    await expect(extractDocumentBytes(encPdf, "locked.pdf")).rejects.toMatchObject({
      name: "ConversionError",
      code: "ENCRYPTED",
    });
  });

  it("extracts DOCX paragraphs, tables, warnings, and rejects encrypted OLE2 DOCX", async () => {
    const docx = await buildDocx(
      `<w:p><w:r><w:t>Heading One</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Hello &amp; welcome</w:t></w:r><w:drawing/></w:p>` +
        `<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Col A</w:t></w:r></w:p></w:tc>` +
        `<w:tc><w:p><w:r><w:t>Col B</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
      [{ path: "word/vbaProject.bin", data: "macro-bytes" }]
    );
    const res = await extractDocumentBytes(docx, "report.docx");
    expect(res.text).toBe("Heading One\nHello & welcome\nCol A\tCol B");
    expect(res.warnings.some((w) => /images/i.test(w))).toBe(true);
    expect(res.warnings.some((w) => /macro/i.test(w))).toBe(true);
    expect(res.blocks?.some((b) => b.kind === "table")).toBe(true);

    // OLE2 encrypted Office file
    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    await expect(extractDocumentBytes(ole2, "secret.docx")).rejects.toMatchObject({
      code: "ENCRYPTED",
    });
  });

  it("extracts XLSX multi-sheet workbook with shared strings, formulas + cached values, and warns on uncached formulas", async () => {
    const xlsx = await buildXlsx();
    const res = await extractDocumentBytes(xlsx, "budget.xlsx");
    expect(res.text).toContain("=== Sheet: Summary ===");
    expect(res.text).toContain("Item\tPrice");
    expect(res.text).toContain("Widget\t=10+5 (15)");
    expect(res.text).toContain("=== Sheet: Details ===");
    expect(res.text).toContain("Note\t\t=SUM(A1:A2)");
    expect(res.warnings.some((w) => /formula/i.test(w))).toBe(true);
    expect(res.blocks?.length).toBe(2);
  });

  it("extracts ODT paragraphs and tables and rejects encrypted ODF manifests", async () => {
    const odt = await buildOdt(
      `<text:h>Title</text:h><text:p>Alpha<text:s text:c="2"/>Beta</text:p>` +
        `<table:table><table:table-row><table:table-cell><text:p>C1</text:p></table:table-cell>` +
        `<table:table-cell><text:p>C2</text:p></table:table-cell></table:table-row></table:table>`
    );
    const res = await extractDocumentBytes(odt, "notes.odt");
    expect(res.text).toBe("Title\nAlpha  Beta\nC1\tC2");

    const encryptedOdt = await buildOdt(`<text:p>Secret</text:p>`, true);
    await expect(extractDocumentBytes(encryptedOdt, "secret.odt")).rejects.toMatchObject({
      code: "ENCRYPTED",
    });
  });

  it("extracts RTF with hex escapes, Unicode escapes, and skipped destinations", async () => {
    const rtf =
      `{\\rtf1\\ansi\\ansicpg1252{\\fonttbl{\\f0 Arial;}}{\\pict 00ff11aa}` +
      `Caf\\'e9 \\u8364?100\\par Second\\tab line}`;
    const res = await extractDocumentBytes(enc(rtf), "memo.rtf");
    expect(res.text).toBe("Café €100\nSecond\tline");
    expect(res.warnings.some((w) => /images|objects/i.test(w))).toBe(true);
  });

  it("extracts HTML without executing scripts or loading remote resources", async () => {
    const html =
      `<!DOCTYPE html><html><head><title>Ignored</title><style>body{color:red}</style></head>` +
      `<body><h1>Title</h1><script>globalThis.__xss = true; alert(1);</script>` +
      `<p>Hello &amp; <b>world</b></p><img src="https://evil.example/pixel.png"/>` +
      `<table><tr><td>A</td><td>B</td></tr></table></body></html>`;
    const res = await extractDocumentBytes(enc(html), "page.html");
    expect((globalThis as Record<string, unknown>).__xss).toBeUndefined();
    expect(res.text).toContain("Title");
    expect(res.text).toContain("Hello & world");
    expect(res.text).toContain("A\tB");
    expect(res.text).not.toContain("alert");
    expect(res.text).not.toContain("color:red");
    expect(res.warnings.some((w) => /script/i.test(w))).toBe(true);
    expect(res.warnings.some((w) => /remote/i.test(w))).toBe(true);
  });

  it("fails safely on XXE, malformed documents, and zip bombs", async () => {
    // XXE inside DOCX XML
    const xxeDocx = await createZipBytes([
      {
        path: "word/document.xml",
        data: `<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><w:document><w:body><w:p><w:r><w:t>&xxe;</w:t></w:r></w:p></w:body></w:document>`,
      },
    ]);
    await expect(extractDocumentBytes(xxeDocx, "xxe.docx")).rejects.toMatchObject({
      code: "CORRUPT",
    });

    // Zip bomb: 12 MB of zeros compresses to ~12 KB (> 100:1 ratio)
    const zeros = new Uint8Array(12 * 1024 * 1024);
    const bombDocx = await createZipBytes([{ path: "word/document.xml", data: zeros }]);
    await expect(extractDocumentBytes(bombDocx, "bomb.docx")).rejects.toMatchObject({
      code: "SIZE_LIMIT",
    });

    // Malformed RTF and PDF
    await expect(extractDocumentBytes(enc("not rtf"), "bad.rtf")).rejects.toThrow(ConversionError);
    await expect(extractDocumentBytes(enc("not a pdf"), "bad.pdf")).rejects.toThrow(ConversionError);
  });

  it("caches extractions by (path, size, mtimeMs, extractorId) and runs through worker job executor", async () => {
    const spy = vi.fn(async () => ({ text: "extracted body", warnings: [] }));
    const custom: TextExtractor = {
      id: "spy-doc",
      label: "SpyDoc",
      masks: ["*.spydoc"],
      load: async () => ({ extract: spy }),
    };
    registerExtractor(custom);
    const cache = new ExtractionCache();
    const payload = enc("abc");

    const r1 = await extractDocumentBytes(payload, "file.spydoc", {
      extractorId: "spy-doc",
      size: 3,
      mtimeMs: 1000,
      cache,
    });
    const r2 = await extractDocumentBytes(payload, "file.spydoc", {
      extractorId: "spy-doc",
      size: 3,
      mtimeMs: 1000,
      cache,
    });
    expect(r1.text).toBe("extracted body");
    expect(r2.text).toBe("extracted body");
    expect(spy).toHaveBeenCalledTimes(1);

    // Different mtime invalidates cache
    await extractDocumentBytes(payload, "file.spydoc", {
      extractorId: "spy-doc",
      size: 3,
      mtimeMs: 2000,
      cache,
    });
    expect(spy).toHaveBeenCalledTimes(2);

    // Worker job executor path
    const docx = await buildDocx(`<w:p><w:r><w:t>Worker extracted</w:t></w:r></w:p>`);
    const buf = docx.buffer.slice(docx.byteOffset, docx.byteOffset + docx.byteLength) as ArrayBuffer;
    const jobRes = await executeJob(
      {
        id: "j1",
        kind: "extract-text",
        revision: 1,
        rulesVersion: RULES_VERSION,
        payload: { buffer: buf, path: "worker.docx", extractorId: "docx" },
      },
      { isCancelled: () => false }
    );
    expect(jobRes.text).toBe("Worker extracted");
  });

  it("uses extracted text in Folder Compare rules mode with caching and binary fallback on error", async () => {
    const mem = new MemoryProvider({ id: "memconv", scheme: "memconv" });
    fsRegistry.register(mem);

    // Two DOCX files with different ZIP mtimes (different bytes) but identical extracted text
    const docxA = await createZipBytes([
      {
        path: "word/document.xml",
        data: `<w:document><w:body><w:p><w:r><w:t>Same prose</w:t></w:r></w:p></w:body></w:document>`,
        mtimeMs: 1_700_000_000_000,
      },
    ]);
    const docxB = await createZipBytes([
      {
        path: "word/document.xml",
        data: `<w:document><w:body><w:p><w:r><w:t>Same prose</w:t></w:r></w:p></w:body></w:document>`,
        mtimeMs: 1_700_000_100_000,
      },
    ]);
    const docxDiff = await buildDocx(`<w:p><w:r><w:t>Changed prose</w:t></w:r></w:p>`);

    await mem.mkdir("memconv://left", { recursive: true });
    await mem.mkdir("memconv://right", { recursive: true });
    await mem.write("memconv://left/same.docx", docxA);
    mem.setMeta("memconv://left/same.docx", { mtimeMs: 1000 });
    await mem.write("memconv://right/same.docx", docxB);
    mem.setMeta("memconv://right/same.docx", { mtimeMs: 2000 });
    await mem.write("memconv://left/diff.docx", docxA);
    mem.setMeta("memconv://left/diff.docx", { mtimeMs: 1000 });
    await mem.write("memconv://right/diff.docx", docxDiff);
    mem.setMeta("memconv://right/diff.docx", { mtimeMs: 2000 });
    await mem.write("memconv://left/broken.docx", enc("not-a-zip-a"));
    mem.setMeta("memconv://left/broken.docx", { mtimeMs: 1000 });
    await mem.write("memconv://right/broken.docx", enc("not-a-zip-b"));
    mem.setMeta("memconv://right/broken.docx", { mtimeMs: 2000 });

    const res = await compareFolders("memconv://left", "memconv://right", {
      ...defaultFolderOptions,
      content: "rules",
    });

    const byName = new Map(res.entries.map((e) => [e.name, e]));
    expect(byName.get("same.docx")?.status).toBe("equal");
    expect(byName.get("diff.docx")?.status).toBe("different");
    expect(byName.get("broken.docx")?.status).toBe("different");
    expect(byName.get("broken.docx")?.conversion_fallback).toMatch(/fell back to binary/i);

    // Also test startExtractTextJob via provider
    const ext = await startExtractTextJob({ path: "memconv://left/same.docx", inline: true }).promise;
    expect(ext.text).toBe("Same prose");
  });
});

describe("Electron external converter runner (shell: false, timeout, cleanup)", () => {
  it("succeeds, substitutes %s/%t/%o safely without shell, and cleans up temp dir", async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "twincraft-ext-test-"));
    try {
      const res = await runExternalConverterProcess({
        converter: {
          id: "node-upper",
          command: process.execPath,
          args: [
            "-e",
            "const fs=require('fs');const s=fs.readFileSync(process.argv[1],'utf8');fs.writeFileSync(process.argv[2],s.toUpperCase());",
            "%s",
            "%o",
          ],
          timeoutMs: 5000,
        },
        inputBytes: enc("hello external"),
        inputName: "report $(whoami).bin",
        tempBaseDir: tempBase,
      });
      expect(res.ok).toBe(true);
      expect(res.text).toBe("HELLO EXTERNAL");
      expect(res.exitCode).toBe(0);
      // Verify temp directory was cleaned up
      const leftovers = await fs.readdir(tempBase);
      expect(leftovers).toEqual([]);
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("reports non-zero exit code with stderr and cleans up temp dir", async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "twincraft-ext-err-"));
    try {
      const res = await runExternalConverterProcess({
        converter: {
          id: "fail-cmd",
          command: process.execPath,
          args: ["-e", "console.error('boom failure'); process.exit(2);"],
          timeoutMs: 5000,
        },
        inputBytes: enc("data"),
        inputName: "a.bin",
        tempBaseDir: tempBase,
      });
      expect(res.ok).toBe(false);
      expect(res.exitCode).toBe(2);
      expect(res.stderr).toContain("boom failure");
      expect(await fs.readdir(tempBase)).toEqual([]);
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("kills on timeout and cleans up temp dir", async () => {
    const tempBase = await fs.mkdtemp(path.join(os.tmpdir(), "twincraft-ext-to-"));
    try {
      const res = await runExternalConverterProcess({
        converter: {
          id: "slow-cmd",
          command: process.execPath,
          args: ["-e", "setTimeout(() => {}, 10000);"],
          timeoutMs: 150,
        },
        inputBytes: enc("data"),
        inputName: "a.bin",
        tempBaseDir: tempBase,
      });
      expect(res.ok).toBe(false);
      expect(res.timedOut).toBe(true);
      expect(res.error).toMatch(/timed out/i);
      expect(await fs.readdir(tempBase)).toEqual([]);
    } finally {
      await fs.rm(tempBase, { recursive: true, force: true });
    }
  });

  it("fails when exit code is 0 but output file is missing or empty", async () => {
    const resMissing = await runExternalConverterProcess({
      converter: {
        id: "noop-cmd",
        command: process.execPath,
        args: ["-e", "process.exit(0);"],
        timeoutMs: 5000,
      },
      inputBytes: enc("data"),
      inputName: "a.bin",
    });
    expect(resMissing.ok).toBe(false);
    expect(resMissing.error).toMatch(/did not produce an output/i);

    const resEmpty = await runExternalConverterProcess({
      converter: {
        id: "empty-cmd",
        command: process.execPath,
        args: ["-e", "require('fs').writeFileSync(process.argv[1], '');", "%o"],
        timeoutMs: 5000,
      },
      inputBytes: enc("data"),
      inputName: "a.bin",
    });
    expect(resEmpty.ok).toBe(false);
    expect(resEmpty.error).toMatch(/empty output/i);
  });
});
