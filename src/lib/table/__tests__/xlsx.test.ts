import { describe, expect, it } from "vitest";
import { createZipBytes } from "@/lib/fs/archive/zipWriter";
import { RULES_VERSION } from "@/lib/compare";
import { executeJob } from "@/lib/jobs";
import { resolveFormat } from "@/lib/formats";
import { makeSessionInput, resolveView } from "@/lib/views";
import { diffTables, excelSerialToIsoDate, parseXlsxWorkbook } from "../index";

async function buildSampleXlsx(opts: {
  priceVal?: string;
  formula?: string;
  uncachedFormula?: boolean;
  includeMacro?: boolean;
  includeMerge?: boolean;
} = {}): Promise<Uint8Array> {
  const workbook =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    `<sheet name="Orders" sheetId="1" r:id="rId1"/>` +
    `<sheet name="Meta" sheetId="2" r:id="rId2"/>` +
    `</sheets></workbook>`;

  const rels =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Relationships>` +
    `<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Target="worksheets/sheet2.xml"/>` +
    `</Relationships>`;

  const sharedStrings =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Active</t></si><si><t>Date</t></si><si><t>Widget</t></si></sst>`;

  const styles =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<styleSheet><cellXfs count="2">` +
    `<xf numFmtId="0"/>` +
    `<xf numFmtId="14"/>` +
    `</cellXfs></styleSheet>`;

  const priceVal = opts.priceVal ?? "15";
  const formulaExpr = opts.formula ?? "10+5";
  const priceCell = opts.uncachedFormula
    ? `<c r="B2"><f>${formulaExpr}</f></c>`
    : `<c r="B2"><f>${formulaExpr}</f><v>${priceVal}</v></c>`;

  const mergeXml = opts.includeMerge
    ? `<mergeCells count="1"><mergeCell ref="A3:B3"/></mergeCells>`
    : "";

  const sheet1 =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>4</v></c>${priceCell}<c r="C2" t="b"><v>1</v></c><c r="D2" s="1"><v>45321</v></c></row>` +
    (opts.includeMerge
      ? `<row r="3"><c r="A3" t="inlineStr"><is><t>Total</t></is></c><c r="B3" t="inlineStr"><is><t>Stale</t></is></c></row>`
      : "") +
    `</sheetData>${mergeXml}</worksheet>`;

  const sheet2 =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c><c r="B1" t="inlineStr"><is><t>Value</t></is></c></row>` +
    `<row r="2"><c r="A2" t="inlineStr"><is><t>Author</t></is></c><c r="B2" t="inlineStr"><is><t>TwinCraft</t></is></c></row>` +
    `</sheetData></worksheet>`;

  const entries: Array<{ path: string; data: string }> = [
    { path: "xl/workbook.xml", data: workbook },
    { path: "xl/_rels/workbook.xml.rels", data: rels },
    { path: "xl/sharedStrings.xml", data: sharedStrings },
    { path: "xl/styles.xml", data: styles },
    { path: "xl/worksheets/sheet1.xml", data: sheet1 },
    { path: "xl/worksheets/sheet2.xml", data: sheet2 },
  ];
  if (opts.includeMacro) {
    entries.push({ path: "xl/vbaProject.bin", data: "fake-vba-bytes" });
  }
  return createZipBytes(entries);
}

describe("XLSX structured reader & table-diff worker job", () => {
  it("converts Excel serial dates accurately", () => {
    expect(excelSerialToIsoDate(45321)).toBe("2024-01-30");
    expect(excelSerialToIsoDate(1)).toBe("1900-01-01");
  });

  it("parses multi-sheet XLSX with typed cells, formulas + cached values, merges, and never evaluates formulas", async () => {
    const bytes = await buildSampleXlsx({
      priceVal: "15",
      formula: "SUM(10,5)",
      includeMacro: true,
      includeMerge: true,
    });

    const wb = await parseXlsxWorkbook(bytes, { path: "orders.xlsx" });
    expect(wb.sheets.map((s) => s.name)).toEqual(["Orders", "Meta"]);
    expect(wb.warnings.some((w) => /VBA macros ignored/i.test(w))).toBe(true);

    const orders = wb.sheets[0].table;
    expect(orders.columns.map((c) => c.label)).toEqual(["Item", "Price", "Active", "Date"]);
    expect(orders.rows[0].cells).toEqual(["Widget", "15", "TRUE", "2024-01-30"]);
    expect(orders.rows[0].cellMeta?.[1]?.formula).toBe("=SUM(10,5)");

    // Merged cell A3:B3 keeps top-left value and clears covered cell B3
    expect(orders.merges).toEqual(["A3:B3"]);
    expect(orders.rows[1].cells[0]).toBe("Total");
    expect(orders.rows[1].cells[1]).toBe("");
    expect(orders.rows[1].cellMeta?.[0]?.isMergeOrigin).toBe(true);
    expect(orders.rows[1].cellMeta?.[1]?.mergedWith).toBe("A3:B3");
  });

  it("warns on uncached formulas and rejects encrypted OLE2 XLSX files", async () => {
    const uncached = await buildSampleXlsx({ uncachedFormula: true });
    const wb = await parseXlsxWorkbook(uncached, { path: "uncached.xlsx" });
    expect(wb.sheets[0].table.rows[0].cells[1]).toBe("");
    expect(wb.sheets[0].table.rows[0].cellMeta?.[1]?.formula).toBe("=10+5");
    expect(wb.warnings.some((w) => /never evaluated/i.test(w))).toBe(true);

    const ole2 = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00]);
    await expect(parseXlsxWorkbook(ole2, { path: "locked.xlsx" })).rejects.toMatchObject({
      code: "ENCRYPTED",
    });
  });

  it("executes table-diff worker job for XLSX workbooks and switches sheets", async () => {
    const leftBytes = await buildSampleXlsx({ priceVal: "15" });
    const rightBytes = await buildSampleXlsx({ priceVal: "20" });

    const res = await executeJob(
      {
        id: "t1",
        kind: "table-diff",
        revision: 1,
        rulesVersion: RULES_VERSION,
        payload: {
          leftBuffer: leftBytes.slice().buffer,
          rightBuffer: rightBytes.slice().buffer,
          leftPath: "left.xlsx",
          rightPath: "right.xlsx",
          leftSheet: "Orders",
          rightSheet: "Orders",
        },
      },
      { isCancelled: () => false }
    );

    expect(res.sheetInfo?.leftSheets).toEqual(["Orders", "Meta"]);
    expect(res.sheetInfo?.activeLeftSheet).toBe("Orders");
    expect(res.stats.modified).toBe(1);
    expect(res.rows[0].cells[1]).toBe("modified");

    // Compare second sheet ("Meta") -> equal
    const wbL = await parseXlsxWorkbook(leftBytes, { path: "left.xlsx" });
    const wbR = await parseXlsxWorkbook(rightBytes, { path: "right.xlsx" });
    const metaDiff = diffTables(wbL.sheets[1].table, wbR.sheets[1].table);
    expect(metaDiff.stats.equal).toBe(1);
    expect(metaDiff.stats.modified).toBe(0);
  });

  it("routes .xlsx files to Table Compare via format & view registry", () => {
    const zipMagic = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
    const fmt = resolveFormat({ path: "sales.xlsx", sample: zipMagic });
    expect(fmt.id).toBe("doc.xlsx");
    expect(fmt.view).toBe("table");

    const view = resolveView({
      inputs: {
        left: makeSessionInput("left", "/a/sales.xlsx", "sales.xlsx", "file"),
        right: makeSessionInput("right", "/b/sales.xlsx", "sales.xlsx", "file"),
      },
      formats: { left: fmt, right: fmt },
      sample: zipMagic,
    });
    expect(view).toBe("table");
  });
});
