/**
 * Worker-safe OOXML XLSX / XLSM structured table reader.
 *
 * Reuses `ZipArchiveReader` (`@/lib/fs/archive`) and XXE-safe `parseXmlSafe`
 * (`@/lib/convert/xml`). Preserves cell types (number, string, boolean, date),
 * formulas alongside cached values (NEVER evaluates formulas or macros),
 * merged cell ranges, and enforces strict safety bounds for untrusted files.
 */
import {
  ArchiveError,
  ZipArchiveReader,
  createBufferByteSource,
  readStreamBytes,
} from "@/lib/fs";
import {
  ConversionError,
  EXTRACTION_LIMITS,
  checkExtractionAborted,
  isOle2EncryptedOffice,
  type ExtractedBlock,
} from "@/lib/convert/types";
import { parseXmlSafe, xmlLocalName } from "@/lib/convert/xml";
import { buildColumns, detectHasHeader, parseCsv, type RawCsvRecord } from "./csv";
import {
  TABLE_SAFETY_LIMITS,
  type TableCellMeta,
  type TableDocument,
  type TableRow,
  type WorkbookDocument,
  type WorkbookSheet,
} from "./types";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/** Built-in OOXML number format IDs representing dates/times. */
const BUILTIN_DATE_FMT_IDS = new Set([14, 15, 16, 17, 18, 19, 20, 21, 22, 45, 46, 47]);

function colLettersToIndex(ref: string): number {
  let col = 0;
  for (let i = 0; i < ref.length; i++) {
    const c = ref.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      col = col * 26 + (c - 64);
    } else if (c >= 97 && c <= 122) {
      col = col * 26 + (c - 96);
    } else {
      break;
    }
  }
  return col > 0 ? col - 1 : -1;
}

function parseCellAddress(ref: string): { row: number; col: number } | null {
  const m = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!m) return null;
  const col = colLettersToIndex(m[1]);
  const row = Number.parseInt(m[2], 10);
  if (col < 0 || !Number.isFinite(row) || row < 1) return null;
  return { row, col };
}

/**
 * Convert an Excel serial date number (1900 date system with Lotus 1-2-3 leap-year quirk)
 * into an ISO 8601 date or datetime string.
 */
export function excelSerialToIsoDate(serial: number): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null;
  // Excel epoch: 1899-12-30 UTC (accounts for the 1900-02-29 bug for serial >= 60).
  const adjusted = serial < 60 ? serial + 1 : serial;
  const utcMs = Date.UTC(1899, 11, 30) + Math.round(adjusted * 86_400_000);
  const d = new Date(utcMs);
  if (Number.isNaN(d.getTime())) return null;
  const yyyy = String(d.getUTCFullYear()).padStart(4, "0");
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hasTime = Math.abs(serial - Math.floor(serial)) > 1e-6;
  if (!hasTime) return `${yyyy}-${mm}-${dd}`;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  const ss = String(d.getUTCSeconds()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}Z`;
}

function formatCodeLooksLikeDate(code: string): boolean {
  // Strip quoted literals and bracketed locale/color tokens.
  const cleaned = code.replace(/"[^"]*"/g, "").replace(/\[[^\]]*\]/g, "");
  return /[yYdDmMhHsS]/.test(cleaned) && !/[#0?]/.test(cleaned);
}

/** Parse `xl/styles.xml` and return the set of cellXf style indices (`s="N"`) that format dates. */
function parseDateStyleIndices(xml: string, path: string): Set<number> {
  const customDateFmtIds = new Set<number>();
  const dateStyleIndices = new Set<number>();
  let inCellXfs = false;
  let xfIndex = 0;

  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, attrs, selfClosing) {
        const local = xmlLocalName(tag);
        if (local === "numFmt" && attrs.numFmtId && attrs.formatCode) {
          const id = Number.parseInt(attrs.numFmtId, 10);
          if (Number.isFinite(id) && formatCodeLooksLikeDate(attrs.formatCode)) {
            customDateFmtIds.add(id);
          }
        } else if (local === "cellXfs" && !selfClosing) {
          inCellXfs = true;
          xfIndex = 0;
        } else if (local === "xf" && inCellXfs) {
          const fmtId = Number.parseInt(attrs.numFmtId ?? "", 10);
          if (
            Number.isFinite(fmtId) &&
            (BUILTIN_DATE_FMT_IDS.has(fmtId) || customDateFmtIds.has(fmtId))
          ) {
            dateStyleIndices.add(xfIndex);
          }
          xfIndex++;
        }
      },
      onCloseTag(tag) {
        if (xmlLocalName(tag) === "cellXfs") {
          inCellXfs = false;
        }
      },
    },
    path
  );

  return dateStyleIndices;
}

function parseSharedStrings(xml: string, path: string): string[] {
  const strings: string[] = [];
  let inSi = false;
  let inT = false;
  let buf = "";

  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, _attrs, selfClosing) {
        const local = xmlLocalName(tag);
        if (local === "si") {
          inSi = true;
          buf = "";
        } else if (local === "t" && inSi && !selfClosing) {
          inT = true;
        }
      },
      onText(text) {
        if (inSi && inT) buf += text;
      },
      onCloseTag(tag) {
        const local = xmlLocalName(tag);
        if (local === "t") {
          inT = false;
        } else if (local === "si") {
          strings.push(buf);
          inSi = false;
          buf = "";
        }
      },
    },
    path
  );

  return strings;
}

interface WorkbookSheetRef {
  name: string;
  relId: string;
}

function parseWorkbook(xml: string, path: string): WorkbookSheetRef[] {
  const sheets: WorkbookSheetRef[] = [];
  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, attrs) {
        if (xmlLocalName(tag) === "sheet") {
          const name = attrs.name ?? `Sheet${sheets.length + 1}`;
          const relId = attrs["r:id"] ?? attrs.id ?? "";
          sheets.push({ name, relId });
        }
      },
    },
    path
  );
  return sheets;
}

function parseWorkbookRels(xml: string, path: string): Map<string, string> {
  const map = new Map<string, string>();
  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, attrs) {
        if (xmlLocalName(tag) === "Relationship" && attrs.Id && attrs.Target) {
          const target = attrs.Target.replace(/^\/+/, "");
          map.set(attrs.Id, target.startsWith("xl/") ? target : `xl/${target}`);
        }
      },
    },
    path
  );
  return map;
}

interface ParsedWorksheet {
  rows: Array<{
    sourceLine: number;
    cells: string[];
    cellMeta?: Record<number, TableCellMeta>;
  }>;
  merges: string[];
  hasUncachedFormula: boolean;
  truncated: boolean;
  truncatedReason?: string;
}

function parseWorksheetStructured(
  xml: string,
  sharedStrings: readonly string[],
  dateStyleIndices: ReadonlySet<number>,
  path: string,
  opts: { maxRows: number; maxColumns: number }
): ParsedWorksheet {
  const rows: ParsedWorksheet["rows"] = [];
  const merges: string[] = [];
  let hasUncachedFormula = false;
  let truncated = false;
  let truncatedReason: string | undefined;

  let inRow = false;
  let currentRowNum = 0;
  let rowCells: string[] = [];
  let rowMeta: Record<number, TableCellMeta> | undefined;
  let nextCol = 0;

  let inCell = false;
  let cellType = "";
  let cellStyleIdx = -1;
  let cellCol = 0;
  let inValue = false;
  let inInlineT = false;
  let inFormula = false;
  let cellHasFormula = false;
  let cellFormula = "";
  let cellValue = "";

  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, attrs, selfClosing) {
        const local = xmlLocalName(tag);
        if (local === "mergeCell" && attrs.ref) {
          merges.push(attrs.ref);
          return;
        }
        if (local === "row" && !selfClosing) {
          if (rows.length >= opts.maxRows) {
            truncated = true;
            truncatedReason = `Sheet exceeded row safety limit (${opts.maxRows.toLocaleString()}).`;
            inRow = false;
            return;
          }
          inRow = true;
          const rAttr = attrs.r ? Number.parseInt(attrs.r, 10) : NaN;
          currentRowNum = Number.isFinite(rAttr) && rAttr > 0 ? rAttr : rows.length + 1;
          rowCells = [];
          rowMeta = undefined;
          nextCol = 0;
        } else if (local === "c" && inRow) {
          inCell = !selfClosing;
          cellType = attrs.t ?? "";
          cellStyleIdx = attrs.s !== undefined ? Number.parseInt(attrs.s, 10) : -1;
          const refIdx = attrs.r ? colLettersToIndex(attrs.r) : -1;
          cellCol = refIdx >= 0 ? refIdx : nextCol;
          nextCol = cellCol + 1;
          cellValue = "";
          cellFormula = "";
          cellHasFormula = false;
        } else if (local === "v" && inCell && !selfClosing) {
          inValue = true;
        } else if (local === "t" && inCell && !selfClosing) {
          inInlineT = true;
        } else if (local === "f" && inCell) {
          cellHasFormula = true;
          inFormula = !selfClosing;
        }
      },
      onText(text) {
        if (inValue || inInlineT) {
          cellValue += text;
        } else if (inFormula) {
          // NEVER evaluate formulas — record formula text only.
          cellFormula += text;
        }
      },
      onCloseTag(tag) {
        const local = xmlLocalName(tag);
        if (local === "v") {
          inValue = false;
        } else if (local === "t") {
          inInlineT = false;
        } else if (local === "f") {
          inFormula = false;
        } else if (local === "c" && inCell) {
          if (cellCol >= opts.maxColumns) {
            truncated = true;
            truncatedReason = `Sheet exceeded column safety limit (${opts.maxColumns}).`;
            inCell = false;
            return;
          }

          let resolved = cellValue;
          let rawType: TableCellMeta["rawType"] = "n";

          if (cellType === "s") {
            rawType = "s";
            const idx = Number.parseInt(cellValue.trim(), 10);
            resolved =
              Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length
                ? sharedStrings[idx]
                : "";
          } else if (cellType === "inlineStr" || cellType === "str") {
            rawType = "str";
          } else if (cellType === "b") {
            rawType = "b";
            resolved = cellValue.trim() === "1" ? "TRUE" : "FALSE";
          } else if (cellType === "e") {
            rawType = "e";
          } else if (cellType === "d") {
            rawType = "d";
          } else if (cellValue.trim() !== "" && dateStyleIndices.has(cellStyleIdx)) {
            const num = Number(cellValue.trim());
            const iso = excelSerialToIsoDate(num);
            if (iso) {
              resolved = iso;
              rawType = "d";
            }
          }

          const meta: TableCellMeta = { rawType };
          let hasMeta = false;
          if (cellHasFormula) {
            const trimmedFormula = cellFormula.trim();
            if (resolved === "") {
              hasUncachedFormula = true;
            }
            if (trimmedFormula) {
              meta.formula = trimmedFormula.startsWith("=") ? trimmedFormula : `=${trimmedFormula}`;
              hasMeta = true;
            }
          }

          while (rowCells.length < cellCol) rowCells.push("");
          rowCells[cellCol] = resolved;
          if (hasMeta) {
            rowMeta ??= {};
            rowMeta[cellCol] = meta;
          }
          inCell = false;
        } else if (local === "row" && inRow) {
          while (rowCells.length > 0 && rowCells[rowCells.length - 1] === "") {
            rowCells.pop();
          }
          if (rowCells.length > 0 || rowMeta) {
            rows.push({
              sourceLine: currentRowNum,
              cells: rowCells,
              ...(rowMeta ? { cellMeta: rowMeta } : {}),
            });
          }
          inRow = false;
          rowCells = [];
          rowMeta = undefined;
        }
      },
    },
    path
  );

  // Annotate merged ranges: top-left retains value, other covered cells stay blank with merge annotation.
  if (merges.length > 0 && rows.length > 0) {
    const rowByNum = new Map<number, ParsedWorksheet["rows"][number]>();
    for (const r of rows) rowByNum.set(r.sourceLine, r);

    for (const range of merges) {
      const [startRef, endRef] = range.split(":");
      if (!startRef || !endRef) continue;
      const start = parseCellAddress(startRef);
      const end = parseCellAddress(endRef);
      if (!start || !end) continue;

      const maxR = Math.min(end.row, start.row + 1000);
      const maxC = Math.min(end.col, start.col + 256, opts.maxColumns - 1);
      for (let rNum = start.row; rNum <= maxR; rNum++) {
        const targetRow = rowByNum.get(rNum);
        if (!targetRow) continue;
        for (let c = start.col; c <= maxC; c++) {
          const isOrigin = rNum === start.row && c === start.col;
          targetRow.cellMeta ??= {};
          targetRow.cellMeta[c] = {
            ...targetRow.cellMeta[c],
            mergedWith: range,
            ...(isOrigin ? { isMergeOrigin: true } : {}),
          };
          if (!isOrigin && c < targetRow.cells.length) {
            targetRow.cells[c] = "";
          }
        }
      }
    }
  }

  return { rows, merges, hasUncachedFormula, truncated, truncatedReason };
}

export interface ParseXlsxOptions {
  path?: string;
  hasHeader?: boolean | "auto";
  maxRows?: number;
  maxColumns?: number;
  signal?: AbortSignal;
}

/**
 * Parse an XLSX / XLSM workbook from raw bytes into a multi-sheet `WorkbookDocument`.
 * Never evaluates formulas or macros; enforces archive and row/column safety bounds.
 */
export async function parseXlsxWorkbook(
  bytes: Uint8Array,
  options?: ParseXlsxOptions
): Promise<WorkbookDocument> {
  const path = options?.path ?? "workbook.xlsx";
  const maxRows = Math.min(
    options?.maxRows ?? TABLE_SAFETY_LIMITS.maxXlsxRowsPerSheet,
    TABLE_SAFETY_LIMITS.maxXlsxRowsPerSheet
  );
  const maxColumns = Math.min(
    options?.maxColumns ?? TABLE_SAFETY_LIMITS.maxColumns,
    TABLE_SAFETY_LIMITS.maxColumns
  );

  checkExtractionAborted(options?.signal, path);

  if (isOle2EncryptedOffice(bytes)) {
    throw new ConversionError(
      "ENCRYPTED",
      "Password-protected or encrypted XLSX workbook cannot be opened.",
      { path }
    );
  }

  const source = createBufferByteSource(bytes, `memory://${path}`);
  const reader = new ZipArchiveReader(source, {
    limits: {
      maxEntries: EXTRACTION_LIMITS.maxArchiveEntries,
      maxEntryUncompressedBytes: EXTRACTION_LIMITS.maxEntryBytes,
      maxTotalUncompressedBytes: EXTRACTION_LIMITS.maxInputBytes,
      maxCompressionRatio: EXTRACTION_LIMITS.maxCompressionRatio,
    },
    signal: options?.signal,
  });

  const readXmlEntry = async (entryPath: string): Promise<string | null> => {
    try {
      const stream = await reader.read(entryPath, { signal: options?.signal });
      const data = await readStreamBytes(stream, {
        maxBytes: EXTRACTION_LIMITS.maxEntryBytes,
        signal: options?.signal,
      });
      return utf8Decoder.decode(data);
    } catch {
      return null;
    }
  };

  try {
    const entries = await reader.list(options?.signal);
    if (entries.some((e) => e.encrypted)) {
      throw new ConversionError(
        "ENCRYPTED",
        "Password-protected XLSX archive cannot be opened.",
        { path }
      );
    }

    const entrySet = new Set(entries.map((e) => e.path));
    const warnings: string[] = [];
    let anyTruncated = false;

    if (entrySet.has("xl/vbaProject.bin")) {
      warnings.push("VBA macros ignored (never executed).");
    }

    const [sharedXml, stylesXml, workbookXml, relsXml] = await Promise.all([
      entrySet.has("xl/sharedStrings.xml") ? readXmlEntry("xl/sharedStrings.xml") : Promise.resolve(null),
      entrySet.has("xl/styles.xml") ? readXmlEntry("xl/styles.xml") : Promise.resolve(null),
      entrySet.has("xl/workbook.xml") ? readXmlEntry("xl/workbook.xml") : Promise.resolve(null),
      entrySet.has("xl/_rels/workbook.xml.rels")
        ? readXmlEntry("xl/_rels/workbook.xml.rels")
        : Promise.resolve(null),
    ]);

    const sharedStrings = sharedXml ? parseSharedStrings(sharedXml, path) : [];
    const dateStyleIndices = stylesXml ? parseDateStyleIndices(stylesXml, path) : new Set<number>();
    const sheetRefs = workbookXml ? parseWorkbook(workbookXml, path) : [];
    const relMap = relsXml ? parseWorkbookRels(relsXml, path) : new Map<string, string>();

    const sheetTargets: Array<{ name: string; target: string }> = [];
    for (let i = 0; i < sheetRefs.length; i++) {
      const ref = sheetRefs[i];
      const mapped = relMap.get(ref.relId) ?? `xl/worksheets/sheet${i + 1}.xml`;
      if (entrySet.has(mapped)) {
        sheetTargets.push({ name: ref.name, target: mapped });
      }
    }

    if (sheetTargets.length === 0) {
      const fallback = entries
        .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.path))
        .sort((a, b) => a.path.localeCompare(b.path));
      for (let i = 0; i < fallback.length; i++) {
        sheetTargets.push({ name: `Sheet${i + 1}`, target: fallback[i].path });
      }
    }

    if (sheetTargets.length === 0) {
      throw new ConversionError("CORRUPT", "Invalid XLSX workbook: no worksheets found.", { path });
    }

    if (sheetTargets.length > TABLE_SAFETY_LIMITS.maxXlsxSheets) {
      anyTruncated = true;
      warnings.push(
        `Workbook has ${sheetTargets.length} sheets; capped at ${TABLE_SAFETY_LIMITS.maxXlsxSheets} sheets.`
      );
      sheetTargets.length = TABLE_SAFETY_LIMITS.maxXlsxSheets;
    }

    const sheets: WorkbookSheet[] = [];
    let anyUncachedFormula = false;

    for (const target of sheetTargets) {
      checkExtractionAborted(options?.signal, path);
      const xml = await readXmlEntry(target.target);
      if (!xml) continue;

      const parsed = parseWorksheetStructured(xml, sharedStrings, dateStyleIndices, path, {
        maxRows: maxRows + 1,
        maxColumns,
      });
      if (parsed.hasUncachedFormula) anyUncachedFormula = true;
      if (parsed.truncated) anyTruncated = true;

      const rawRecords: RawCsvRecord[] = parsed.rows.map((r) => ({
        cells: r.cells,
        sourceLine: r.sourceLine,
      }));
      const hasHeader =
        options?.hasHeader === undefined || options.hasHeader === "auto"
          ? detectHasHeader(rawRecords)
          : options.hasHeader;

      const headerCells = hasHeader && parsed.rows.length > 0 ? parsed.rows[0].cells : null;
      let dataRowsRaw = hasHeader ? parsed.rows.slice(1) : parsed.rows;
      let sheetTruncated = parsed.truncated;
      let sheetTruncatedReason = parsed.truncatedReason;
      if (dataRowsRaw.length > maxRows) {
        dataRowsRaw = dataRowsRaw.slice(0, maxRows);
        sheetTruncated = true;
        sheetTruncatedReason = `Sheet "${target.name}" exceeded row safety limit (${maxRows.toLocaleString()}).`;
        anyTruncated = true;
      }

      let maxColCount = headerCells ? headerCells.length : 0;
      const rows: TableRow[] = new Array(dataRowsRaw.length);
      for (let i = 0; i < dataRowsRaw.length; i++) {
        const r = dataRowsRaw[i];
        if (r.cells.length > maxColCount) maxColCount = r.cells.length;
        rows[i] = {
          key: String(i),
          cells: r.cells,
          sourceLine: r.sourceLine,
          ...(r.cellMeta ? { cellMeta: r.cellMeta } : {}),
        };
      }

      const columns = buildColumns(headerCells, maxColCount, rows);
      const sheetWarnings: string[] = [];
      if (sheetTruncated && sheetTruncatedReason) sheetWarnings.push(sheetTruncatedReason);
      if (parsed.hasUncachedFormula) {
        sheetWarnings.push("Formulas are never evaluated; cells without cached values appear empty.");
      }

      const document: TableDocument = {
        columns,
        rows,
        delimiter: "\t",
        quote: '"',
        escape: "double",
        hasHeader,
        encoding: "utf-8",
        bom: false,
        lineEnding: "\n",
        finalNewline: true,
        truncated: sheetTruncated,
        truncatedReason: sheetTruncatedReason,
        diagnostics: [],
        warnings: sheetWarnings,
        sourceFormat: "xlsx",
        sheetName: target.name,
        ...(parsed.merges.length > 0 ? { merges: parsed.merges } : {}),
      };

      sheets.push({ name: target.name, table: document });
    }

    if (anyUncachedFormula) {
      warnings.push("Formulas are never evaluated; cells without cached values appear empty.");
    }

    return { sheets, warnings, truncated: anyTruncated };
  } catch (err) {
    if (err instanceof ConversionError) throw err;
    if (err instanceof ArchiveError) {
      if (err.archiveCode === "ENCRYPTED") {
        throw new ConversionError(
          "ENCRYPTED",
          "Password-protected XLSX workbook cannot be opened.",
          { path, cause: err }
        );
      }
      if (err.archiveCode === "ZIP_BOMB") {
        throw new ConversionError("SIZE_LIMIT", err.message, { path, cause: err });
      }
      throw new ConversionError("CORRUPT", `Malformed XLSX archive: ${err.message}`, {
        path,
        cause: err,
      });
    }
    throw new ConversionError(
      "CORRUPT",
      `Failed to read XLSX workbook: ${err instanceof Error ? err.message : String(err)}`,
      { path, cause: err }
    );
  } finally {
    await reader.close();
  }
}

/**
 * Fallback helper: convert `ExtractResult.blocks` (`kind === "sheet"`) into a
 * `WorkbookDocument` when only extracted TSV sheet blocks are available.
 */
export function workbookFromExtractedBlocks(
  blocks: readonly ExtractedBlock[],
  warnings: readonly string[] = []
): WorkbookDocument {
  const sheets: WorkbookSheet[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.kind !== "sheet") continue;
    const name = typeof b.meta?.name === "string" ? b.meta.name : `Sheet${sheets.length + 1}`;
    const doc = parseCsv(b.text, {
      delimiter: "\t",
      sourceFormat: "tsv",
    });
    doc.sourceFormat = "xlsx";
    doc.sheetName = name;
    sheets.push({ name, table: doc });
  }
  return {
    sheets,
    warnings: [...warnings],
    truncated: false,
  };
}

/** Quick magic/extension check for XLSX/XLSM files. */
export function isXlsxPathOrBytes(path?: string, bytes?: Uint8Array): boolean {
  if (path && /\.(?:xlsx|xlsm)$/i.test(path)) return true;
  if (
    bytes &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    bytes[2] === 0x03 &&
    bytes[3] === 0x04 &&
    path &&
    /\.xl/i.test(path)
  ) {
    return true;
  }
  return false;
}
