import { describe, expect, it } from "vitest";
import {
  applyTableEditOp,
  compareCells,
  computeCellInlineDiff,
  createTableEditHistory,
  diffTables,
  invertTableEditOp,
  parseCsv,
  parseCsvBlob,
  parseCsvBytes,
  parseCsvStream,
  projectTableRowIndices,
  searchTableCells,
  serializeCsv,
  serializeSelection,
  sniffDelimiter,
  type TableDocument,
} from "../index";
import { saveTableDocument } from "../save";
import { SessionLockedError } from "@/lib/sessions/lock";
import { perfBudget } from "@/test/perfBudget";

const enc = (s: string) => new TextEncoder().encode(s);

describe("CSV/TSV parser (RFC 4180 golden tests)", () => {
  it("parses quoted delimiters, embedded newlines, escaped quotes, empty fields, and Unicode", () => {
    const input = [
      'id,name,notes,extra',
      '1,"Alice, Jr.","Line 1\nLine 2","He said ""hi"" — café 🚀"',
      '2,"Bob","",',
      '3,Charlie,"trailing,comma,",ok',
    ].join("\r\n");

    const doc = parseCsv(input);
    expect(doc.delimiter).toBe(",");
    expect(doc.lineEnding).toBe("\r\n");
    expect(doc.hasHeader).toBe(true);
    expect(doc.columns.map((c) => c.label)).toEqual(["id", "name", "notes", "extra"]);
    expect(doc.rows).toHaveLength(3);
    expect(doc.rows[0].cells).toEqual([
      "1",
      "Alice, Jr.",
      "Line 1\nLine 2",
      'He said "hi" — café 🚀',
    ]);
    expect(doc.rows[0].sourceLine).toBe(2);
    expect(doc.rows[1].cells).toEqual(["2", "Bob", "", ""]);
    expect(doc.rows[1].sourceLine).toBe(4); // embedded newline advanced source line
    expect(doc.rows[2].cells).toEqual(["3", "Charlie", "trailing,comma,", "ok"]);
  });

  it("handles backslash escape mode and CR-only line endings", () => {
    const input = 'a,b\r"hello \\"world\\"","x\\\\y"\r';
    const doc = parseCsv(input, { escape: "backslash" });
    expect(doc.lineEnding).toBe("\r");
    expect(doc.finalNewline).toBe(true);
    expect(doc.rows[0].cells).toEqual(['hello "world"', "x\\y"]);
  });

  it("decodes UTF-8 BOM and UTF-16LE BOM bytes via @/lib/text", () => {
    const utf8Bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc("k,v\nalpha,10\n")]);
    const doc8 = parseCsvBytes(utf8Bom, { path: "data.csv" });
    expect(doc8.bom).toBe(true);
    expect(doc8.encoding).toBe("utf-8");
    expect(doc8.columns[0].label).toBe("k");
    expect(doc8.rows[0].cells).toEqual(["alpha", "10"]);

    const text = "k\tv\n1\t2\n";
    const utf16 = new Uint8Array(2 + text.length * 2);
    utf16[0] = 0xff;
    utf16[1] = 0xfe;
    for (let i = 0; i < text.length; i++) {
      utf16[2 + i * 2] = text.charCodeAt(i) & 0xff;
      utf16[2 + i * 2 + 1] = text.charCodeAt(i) >> 8;
    }
    const doc16 = parseCsvBytes(utf16, { path: "data.tsv" });
    expect(doc16.encoding).toBe("utf-16le");
    expect(doc16.bom).toBe(true);
    expect(doc16.delimiter).toBe("\t");
    expect(doc16.rows[0].cells).toEqual(["1", "2"]);
  });

  it("sniffs comma, semicolon, tab, and pipe delimiters accurately", () => {
    expect(sniffDelimiter("a,b,c\n1,2,3\n4,5,6\n")).toBe(",");
    expect(sniffDelimiter("a;b;c\n1;2;3\n4;5;6\n")).toBe(";");
    expect(sniffDelimiter("a\tb\tc\n1\t2\t3\n4\t5\t6\n")).toBe("\t");
    expect(sniffDelimiter("a|b|c\n1|2|3\n4|5|6\n")).toBe("|");
    // Quoted commas inside semicolon CSV do not fool the sniffer
    expect(sniffDelimiter('id;desc;price\n1;"a, b, c";10\n2;"d, e";20\n')).toBe(";");
  });

  it("records diagnostics on malformed rows and enforces maxRows/maxColumns safety caps", () => {
    const ragged = 'a,b\n1,2,3\n"unclosed,4';
    const doc = parseCsv(ragged);
    expect(doc.diagnostics.length).toBeGreaterThanOrEqual(2);
    expect(doc.diagnostics.some((d) => /expected 2/i.test(d.message))).toBe(true);
    expect(doc.diagnostics.some((d) => /unclosed/i.test(d.message))).toBe(true);
    expect(doc.rows.length).toBe(2);

    const capped = parseCsv("a,b,c\n1,2,3\n4,5,6\n7,8,9\n", { maxRows: 2, maxColumns: 2 });
    expect(capped.truncated).toBe(true);
    expect(capped.rows).toHaveLength(2);
    expect(capped.columns).toHaveLength(2);
  });

  it("streams chunks split mid-quote and mid-CRLF identically to parseCsv", async () => {
    const full = 'id,msg\r\n1,"say ""hello""\r\nworld"\r\n2,"ok"\r\n';
    const expected = parseCsv(full);

    // Split into tiny 3-character chunks so quotes, escaped quotes, and CRLFs cross boundaries.
    async function* tinyChunks() {
      for (let i = 0; i < full.length; i += 3) {
        yield full.slice(i, i + 3);
      }
    }
    const streamedRows: string[][] = [];
    for await (const batch of parseCsvStream(tinyChunks(), { delimiter: "," })) {
      for (const r of batch.records) streamedRows.push(r.cells);
    }
    expect(streamedRows).toEqual([
      expected.columns.map((c) => c.label),
      ...expected.rows.map((r) => r.cells),
    ]);

    const blobDoc = await parseCsvBlob(new Blob([full]), { path: "stream.csv" });
    expect(blobDoc.rows.map((r) => r.cells)).toEqual(expected.rows.map((r) => r.cells));
  });

  it("round-trips parse -> serialize -> parse with identical cells", () => {
    const original = [
      'id,label,notes',
      '1,"Alpha, ""Beta""","line1\nline2"',
      '2,Plain,"with,comma"',
      '3,"","empty"',
    ].join("\r\n") + "\r\n";

    const doc1 = parseCsv(original);
    const serialized = serializeCsv(doc1);
    const doc2 = parseCsv(serialized);

    expect(doc2.columns.map((c) => c.label)).toEqual(doc1.columns.map((c) => c.label));
    expect(doc2.rows.map((r) => r.cells)).toEqual(doc1.rows.map((r) => r.cells));
    expect(doc2.lineEnding).toBe("\r\n");
    expect(doc2.finalNewline).toBe(true);

    // Always-quote option also round-trips cleanly
    const quoted = serializeCsv(doc1, { alwaysQuote: true });
    expect(quoted.startsWith('"id","label","notes"')).toBe(true);
    expect(parseCsv(quoted).rows.map((r) => r.cells)).toEqual(doc1.rows.map((r) => r.cells));
  });

  it("formats clipboard selections as TSV, CSV, and JSON", () => {
    const headers = ["id", "name"];
    const rows = [
      ["1", "Alice, Jr"],
      ["2", "Bob"],
    ];
    expect(serializeSelection(headers, rows, "tsv")).toBe("id\tname\n1\tAlice, Jr\n2\tBob");
    expect(serializeSelection(headers, rows, "csv")).toBe('id,name\n1,"Alice, Jr"\n2,Bob');
    expect(JSON.parse(serializeSelection(headers, rows, "json"))).toEqual([
      { id: "1", name: "Alice, Jr" },
      { id: "2", name: "Bob" },
    ]);
  });
});

describe("Column & row alignment and typed comparison", () => {
  it("aligns reordered columns by name and surfaces left-only/right-only columns", () => {
    const left = parseCsv("id,name,price,legacy\n1,Apple,1.50,old\n2,Banana,0.75,old\n");
    const right = parseCsv("price,id,name,sku\n1.50,1,Apple,APL\n0.80,2,Banana,BAN\n");

    const diff = diffTables(left, right, { alignColumns: "by-name", keyColumns: ["id"] });
    expect(diff.columns.map((c) => c.label)).toEqual(["id", "name", "price", "legacy", "sku"]);
    expect(diff.columns[3].change).toBe("left-only");
    expect(diff.columns[4].change).toBe("right-only");
    // Row 1: id/name/price equal; legacy left-only; sku right-only
    expect(diff.rows[0].cells.slice(0, 3)).toEqual(["equal", "equal", "equal"]);
    // Row 2: price modified (0.75 vs 0.80)
    expect(diff.rows[1].cells[2]).toBe("modified");
    expect(diff.summary.columnsAdded).toEqual(["sku"]);
    expect(diff.summary.columnsRemoved).toEqual(["legacy"]);
  });

  it("aligns rows by key across inserts, deletes, and reorders, and reports duplicate keys", () => {
    const left = parseCsv("id,val\n1,a\n2,b\n3,c\n4,d\n");
    const right = parseCsv("id,val\n1,a\n3,c-mod\n5,e\n4,d\n");

    const diff = diffTables(left, right, {
      keyColumns: ["id"],
      rowAlignment: "patience",
    });

    expect(diff.stats.equal).toBe(2); // id 1, 4
    expect(diff.stats.modified).toBe(1); // id 3
    expect(diff.stats.leftOnly).toBe(1); // id 2
    expect(diff.stats.rightOnly).toBe(1); // id 5
    expect(diff.summary.summaryText).toContain("1 row added");
    expect(diff.summary.summaryText).toContain("1 row removed");

    // Reordered rows align cleanly when sortBeforeAlign is enabled
    const reorderedRight = parseCsv("id,val\n4,d\n2,b\n1,a\n3,c\n");
    const sortedDiff = diffTables(left, reorderedRight, {
      keyColumns: ["id"],
      sortBeforeAlign: true,
    });
    expect(sortedDiff.sortedByKeys).toBe(true);
    expect(sortedDiff.stats.equal).toBe(4);
    expect(sortedDiff.stats.modified).toBe(0);

    // Duplicate keys are disambiguated and reported
    const dupLeft = parseCsv("id,val\n1,a\n1,b\n");
    const dupRight = parseCsv("id,val\n1,a\n1,c\n");
    const dupDiff = diffTables(dupLeft, dupRight, { keyColumns: ["id"] });
    expect(dupDiff.duplicateKeys.left).toEqual([{ key: "1", count: 2 }]);
    expect(dupDiff.duplicateKeys.right).toEqual([{ key: "1", count: 2 }]);
    expect(dupDiff.rows[0].kind).toBe("equal");
    expect(dupDiff.rows[1].kind).toBe("modified");
  });

  it("suggests natural key columns automatically when keyless", () => {
    const left = parseCsv("id,city,score\n101,NYC,10\n102,LA,20\n103,SF,30\n");
    const right = parseCsv("id,city,score\n101,NYC,10\n102,LA,25\n103,SF,30\n");
    const diff = diffTables(left, right);
    expect(diff.suggestedKeyColumns).toEqual(["id"]);
  });

  it("compares numbers (grouping, tolerance, NaN/Inf), dates, booleans, and text rules", () => {
    // Numbers
    expect(compareCells("1,234.50", "1234.5", "number", { allowGrouping: true })).toEqual({
      change: "equal",
      withinTolerance: false,
    });
    expect(compareCells("1,234.50", "1234.5", "number", { allowGrouping: false }).change).toBe(
      "modified"
    );
    expect(compareCells("10.00", "10.005", "number", { tolerance: 0.01 })).toEqual({
      change: "equal",
      withinTolerance: true,
    });
    expect(compareCells("NaN", "NaN", "number").change).toBe("equal");
    expect(compareCells("Infinity", "Infinity", "number").change).toBe("equal");
    expect(compareCells("Infinity", "-Infinity", "number").change).toBe("modified");

    // Dates
    expect(
      compareCells("2026-05-01T12:00:00Z", "2026-05-01T12:00:30Z", "date", { tolerance: 60_000 })
    ).toEqual({
      change: "equal",
      withinTolerance: true,
    });
    expect(
      compareCells("05/01/2026", "2026-05-01", "date", { dateFormats: ["MM/DD/YYYY"] }).change
    ).toBe("equal");
    expect(
      compareCells("01-May-2026", "2026-05-01", "date", { dateFormats: ["DD-MMM-YYYY"] }).change
    ).toBe("equal");

    // Booleans
    expect(compareCells("true", "1", "boolean").change).toBe("equal");
    expect(compareCells("YES", "true", "boolean").change).toBe("equal");
    expect(compareCells("no", "false", "boolean").change).toBe("equal");
    expect(compareCells("true", "false", "boolean").change).toBe("modified");

    // Text options
    expect(compareCells("  Hello ", "hello", "text", { trim: true, caseSensitive: false }).change).toBe(
      "equal"
    );
    expect(
      compareCells("v1.2.3", "v2.0.0", "text", {
        regexNormalize: { pattern: "\\d+", replacement: "#" },
      }).change
    ).toBe("equal");

    // Unimportant & ignore
    expect(compareCells("a", "b", "text", { importance: "unimportant" }).change).toBe(
      "unimportant"
    );
    expect(compareCells("a", "b", "text", { importance: "ignore" }).change).toBe("equal");
  });

  it("highlights only changed substrings in cell-level inline diffs", () => {
    const segs = computeCellInlineDiff("Hello brave world", "Hello new world");
    expect(segs).toHaveLength(1);
    expect(segs[0].left_text).toBe("brave");
    expect(segs[0].right_text).toBe("new");
  });
});

describe("Filters, search, and editing safety", () => {
  it("filters and searches without mutating TableDiffResult or diff stats", () => {
    const left = parseCsv("id,name,price\n1,Apple,10\n2,Banana,25\n3,Cherry,50\n");
    const right = parseCsv("id,name,price\n1,Apple,10\n2,Banana,30\n3,Cherry,50\n");
    const diff = diffTables(left, right);
    const snapshotStats = { ...diff.stats };

    const diffsOnly = projectTableRowIndices(diff, {
      displayMode: "diffs",
      columnFilters: {},
      sort: null,
    });
    expect(diffsOnly).toEqual([1]);

    const rangeFiltered = projectTableRowIndices(diff, {
      displayMode: "all",
      columnFilters: { 2: { operator: "range", value: "20..50" } },
      sort: { colIndex: 2, direction: "desc" },
    });
    expect(rangeFiltered).toEqual([2, 1]);

    const search = searchTableCells(diff, [0, 1, 2], [0, 1, 2], { query: "ban" });
    expect(search.matches).toHaveLength(1);
    expect(search.matches[0]).toMatchObject({ diffRowIndex: 1, colIndex: 1, side: "both" });

    // Original diff & stats remain completely untouched
    expect(diff.stats).toEqual(snapshotStats);
    expect(diff.rows).toHaveLength(3);
  });

  it("applies and inverts cell, row, and column edits cleanly and blocks saves when locked", async () => {
    const doc: TableDocument = parseCsv("id,name\n1,Alice\n2,Bob\n");
    const hist = createTableEditHistory();

    const cellOp = {
      kind: "set-cell" as const,
      side: "left" as const,
      rowIndex: 0,
      colIndex: 1,
      oldValue: "Alice",
      newValue: "Alicia",
    };
    const edited = applyTableEditOp(doc, cellOp);
    expect(edited.rows[0].cells[1]).toBe("Alicia");
    expect(doc.rows[0].cells[1]).toBe("Alice"); // original immutable

    const undone = invertTableEditOp(edited, cellOp);
    expect(undone.rows[0].cells[1]).toBe("Alice");
    expect(hist.undoStack).toEqual([]);

    const withRow = applyTableEditOp(doc, {
      kind: "add-row",
      side: "left",
      rowIndex: 2,
      cells: ["3", "Cara"],
    });
    expect(withRow.rows).toHaveLength(3);

    const withCol = applyTableEditOp(withRow, {
      kind: "add-column",
      side: "left",
      colIndex: 2,
      label: "role",
    });
    expect(withCol.columns.map((c) => c.label)).toEqual(["id", "name", "role"]);

    // Session lock guard prevents saving
    await expect(
      saveTableDocument("mem://f1/data.csv", edited, { locked: true })
    ).rejects.toBeInstanceOf(SessionLockedError);
  });

  it("parses and diffs a 1M-cell (100,000 rows x 10 cols) CSV within budget", () => {
    const rows = 100_000;
    const header = "id,name,region,category,qty,price,tax,total,status,updated_at";
    const leftLines = new Array<string>(rows + 1);
    const rightLines = new Array<string>(rows + 1);
    leftLines[0] = header;
    rightLines[0] = header;
    for (let i = 0; i < rows; i++) {
      const base = `${i + 1},Item_${i},US-East,Hardware,${(i % 20) + 1}`;
      const pL = ((i % 500) + 0.5).toFixed(2);
      const pR = i % 500 === 0 ? ((i % 500) + 1.5).toFixed(2) : pL;
      const tail = `,0.08,10.00,active,2026-01-${String((i % 28) + 1).padStart(2, "0")}`;
      leftLines[i + 1] = `${base},${pL}${tail}`;
      rightLines[i + 1] = `${base},${pR}${tail}`;
    }
    const leftCsv = leftLines.join("\n") + "\n";
    const rightCsv = rightLines.join("\n") + "\n";

    const t0 = performance.now();
    const leftDoc = parseCsv(leftCsv, { delimiter: "," });
    const parseMs = performance.now() - t0;

    const rightDoc = parseCsv(rightCsv, { delimiter: "," });
    const tDiff = performance.now();
    const diff = diffTables(leftDoc, rightDoc, { rowAlignment: "position" });
    const diffMs = performance.now() - tDiff;

    expect(leftDoc.rows).toHaveLength(rows);
    expect(leftDoc.columns).toHaveLength(10);
    expect(diff.stats.modified).toBe(200);
    expect(diff.stats.equal).toBe(rows - 200);
    // Log numbers for benchmark report visibility
    console.info(
      `[bench-table] 1M cells (100k x 10): parse=${parseMs.toFixed(1)}ms, positional diff=${diffMs.toFixed(1)}ms`
    );
    expect(parseMs).toBeLessThan(perfBudget(10_000));
    expect(diffMs).toBeLessThan(perfBudget(10_000));
  });
});
