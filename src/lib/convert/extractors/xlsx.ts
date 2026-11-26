/**
 * Lazy-loaded XLSX / XLSM text extractor (issue #17).
 *
 * Reuses `ZipArchiveReader` (`@/lib/fs/archive`) and our XXE-safe XML parser.
 * Extracts sheets in workbook order as tab-separated lines. Never executes
 * formulas or macros.
 */
import { readStreamBytes } from "@/lib/fs/streams";
import {
  ArchiveError,
  ZipArchiveReader,
  createBufferByteSource,
} from "@/lib/fs/archive";
import {
  ConversionError,
  EXTRACTION_LIMITS,
  checkExtractionAborted,
  clampExtractedText,
  isOle2EncryptedOffice,
  type ExtractInput,
  type ExtractResult,
  type ExtractedBlock,
  type TextExtractorImpl,
} from "../types";
import { parseXmlSafe, xmlLocalName } from "../xml";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const MAX_COL_INDEX = 1024;

function colRefToIndex(ref: string): number {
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
  return col > 0 ? Math.min(col - 1, MAX_COL_INDEX) : -1;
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

function parseWorksheet(
  xml: string,
  sharedStrings: readonly string[],
  path: string
): { rows: string[]; hasUncachedFormula: boolean } {
  const rows: string[] = [];
  let hasUncachedFormula = false;

  let inRow = false;
  let rowCells: string[] = [];
  let nextCol = 0;

  let inCell = false;
  let cellType = "";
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
        if (local === "row" && !selfClosing) {
          inRow = true;
          rowCells = [];
          nextCol = 0;
        } else if (local === "c" && inRow) {
          inCell = !selfClosing;
          cellType = attrs.t ?? "";
          const refIdx = attrs.r ? colRefToIndex(attrs.r) : -1;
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
          // Never execute formulas; record formula text for display alongside cached value.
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
          let resolved = cellValue;
          if (cellType === "s") {
            const idx = Number.parseInt(cellValue.trim(), 10);
            resolved = Number.isFinite(idx) && idx >= 0 && idx < sharedStrings.length ? sharedStrings[idx] : "";
          } else if (cellType === "b") {
            resolved = cellValue.trim() === "1" ? "TRUE" : "FALSE";
          }
          if (cellHasFormula) {
            const trimmedFormula = cellFormula.trim();
            if (resolved === "") {
              hasUncachedFormula = true;
            }
            if (trimmedFormula) {
              const expr = trimmedFormula.startsWith("=") ? trimmedFormula : `=${trimmedFormula}`;
              resolved = resolved !== "" ? `${expr} (${resolved})` : expr;
            }
          }
          while (rowCells.length < cellCol) rowCells.push("");
          rowCells[cellCol] = resolved.replace(/[\r\n\t]+/g, " ");
          inCell = false;
        } else if (local === "row" && inRow) {
          // Trim trailing empty cells
          while (rowCells.length > 0 && rowCells[rowCells.length - 1] === "") {
            rowCells.pop();
          }
          if (rowCells.length > 0) {
            rows.push(rowCells.join("\t"));
          }
          inRow = false;
          rowCells = [];
        }
      },
    },
    path
  );

  return { rows, hasUncachedFormula };
}

export const xlsxExtractorImpl: TextExtractorImpl = {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    checkExtractionAborted(input.signal, input.path);

    if (isOle2EncryptedOffice(input.bytes)) {
      throw new ConversionError(
        "ENCRYPTED",
        "Password-protected or encrypted XLSX workbook cannot be extracted.",
        { path: input.path }
      );
    }

    const source = createBufferByteSource(input.bytes, `memory://${input.path}`);
    const reader = new ZipArchiveReader(source, {
      limits: {
        maxEntries: EXTRACTION_LIMITS.maxArchiveEntries,
        maxEntryUncompressedBytes: EXTRACTION_LIMITS.maxEntryBytes,
        maxTotalUncompressedBytes: EXTRACTION_LIMITS.maxInputBytes,
        maxCompressionRatio: EXTRACTION_LIMITS.maxCompressionRatio,
      },
      signal: input.signal,
    });

    const readXmlEntry = async (entryPath: string): Promise<string | null> => {
      try {
        const stream = await reader.read(entryPath, { signal: input.signal });
        const bytes = await readStreamBytes(stream, {
          maxBytes: EXTRACTION_LIMITS.maxEntryBytes,
          signal: input.signal,
        });
        return utf8Decoder.decode(bytes);
      } catch {
        return null;
      }
    };

    try {
      const entries = await reader.list(input.signal);
      if (entries.some((e) => e.encrypted)) {
        throw new ConversionError(
          "ENCRYPTED",
          "Password-protected XLSX archive cannot be extracted.",
          { path: input.path }
        );
      }

      const entrySet = new Set(entries.map((e) => e.path));
      const warnings: string[] = [];

      if (entrySet.has("xl/vbaProject.bin")) {
        warnings.push("VBA macros ignored (never executed).");
      }

      const sharedXml = entrySet.has("xl/sharedStrings.xml")
        ? await readXmlEntry("xl/sharedStrings.xml")
        : null;
      const sharedStrings = sharedXml ? parseSharedStrings(sharedXml, input.path) : [];

      const workbookXml = entrySet.has("xl/workbook.xml")
        ? await readXmlEntry("xl/workbook.xml")
        : null;
      const relsXml = entrySet.has("xl/_rels/workbook.xml.rels")
        ? await readXmlEntry("xl/_rels/workbook.xml.rels")
        : null;

      const sheetRefs = workbookXml ? parseWorkbook(workbookXml, input.path) : [];
      const relMap = relsXml ? parseWorkbookRels(relsXml, input.path) : new Map<string, string>();

      const sheetTargets: Array<{ name: string; target: string }> = [];
      for (let i = 0; i < sheetRefs.length; i++) {
        const ref = sheetRefs[i];
        const mapped = relMap.get(ref.relId) ?? `xl/worksheets/sheet${i + 1}.xml`;
        if (entrySet.has(mapped)) {
          sheetTargets.push({ name: ref.name, target: mapped });
        }
      }

      if (sheetTargets.length === 0) {
        const fallbackSheets = entries
          .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.path))
          .sort((a, b) => a.path.localeCompare(b.path));
        for (let i = 0; i < fallbackSheets.length; i++) {
          sheetTargets.push({ name: `Sheet${i + 1}`, target: fallbackSheets[i].path });
        }
      }

      if (sheetTargets.length === 0) {
        throw new ConversionError("CORRUPT", "Invalid XLSX workbook: no worksheets found.", {
          path: input.path,
        });
      }

      const sections: string[] = [];
      const blocks: ExtractedBlock[] = [];
      let anyUncachedFormula = false;

      for (const sheet of sheetTargets) {
        checkExtractionAborted(input.signal, input.path);
        const xml = await readXmlEntry(sheet.target);
        if (!xml) continue;
        const parsed = parseWorksheet(xml, sharedStrings, input.path);
        if (parsed.hasUncachedFormula) anyUncachedFormula = true;
        const body = parsed.rows.join("\n");
        const sectionText = `=== Sheet: ${sheet.name} ===\n${body}`;
        sections.push(sectionText);
        blocks.push({
          kind: "sheet",
          text: body,
          meta: { name: sheet.name, rows: parsed.rows.length },
        });
      }

      if (anyUncachedFormula) {
        warnings.push("Formulas are never evaluated; cells without cached values appear empty.");
      }

      const text = clampExtractedText(sections.join("\n\n"), warnings);
      return {
        text,
        warnings,
        metadata: {
          format: "xlsx",
          sheets: sheetTargets.map((s) => s.name),
          sheetCount: sheetTargets.length,
        },
        blocks,
      };
    } catch (err) {
      if (err instanceof ConversionError) throw err;
      if (err instanceof ArchiveError) {
        if (err.archiveCode === "ENCRYPTED") {
          throw new ConversionError(
            "ENCRYPTED",
            "Password-protected XLSX workbook cannot be extracted.",
            { path: input.path, cause: err }
          );
        }
        if (err.archiveCode === "ZIP_BOMB") {
          throw new ConversionError("SIZE_LIMIT", err.message, { path: input.path, cause: err });
        }
        throw new ConversionError("CORRUPT", `Malformed XLSX archive: ${err.message}`, {
          path: input.path,
          cause: err,
        });
      }
      throw new ConversionError(
        "CORRUPT",
        `Failed to extract XLSX: ${err instanceof Error ? err.message : String(err)}`,
        { path: input.path, cause: err }
      );
    } finally {
      await reader.close();
    }
  },
};

export default xlsxExtractorImpl;
