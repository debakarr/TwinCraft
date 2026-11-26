/**
 * Lazy-loaded ODF (ODT / ODS / ODP) text extractor (issue #17).
 *
 * Reuses `ZipArchiveReader` (`@/lib/fs/archive`) and our XXE-safe XML parser.
 * Checks `META-INF/manifest.xml` for ODF encryption before extracting `content.xml`.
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
  type ExtractInput,
  type ExtractResult,
  type ExtractedBlock,
  type TextExtractorImpl,
} from "../types";
import { parseXmlSafe, xmlLocalName } from "../xml";

const utf8Decoder = new TextDecoder("utf-8", { fatal: false });
const MAX_COL_REPEAT = 256;

function extractOdfContent(
  xml: string,
  path: string
): { lines: string[]; blocks: ExtractedBlock[]; hasImages: boolean } {
  const lines: string[] = [];
  const blocks: ExtractedBlock[] = [];
  let hasImages = false;

  let inParagraph = false;
  let isHeading = false;
  let paraText = "";
  let inTable = false;
  let inRow = false;
  let inCell = false;
  let cellRepeat = 1;
  let cellParagraphs: string[] = [];
  let rowCells: string[] = [];
  let tableRows: string[] = [];

  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, attrs, selfClosing) {
        const local = xmlLocalName(tag);
        if (local === "image" || local === "object") {
          hasImages = true;
        }
        if (local === "table" && !selfClosing) {
          inTable = true;
          tableRows = [];
        } else if (local === "table-row" && inTable && !selfClosing) {
          inRow = true;
          rowCells = [];
        } else if (local === "table-cell" && inRow) {
          const repRaw = Number.parseInt(attrs["table:number-columns-repeated"] ?? "1", 10);
          cellRepeat = Number.isFinite(repRaw) && repRaw > 0 ? Math.min(repRaw, MAX_COL_REPEAT) : 1;
          if (selfClosing) {
            for (let k = 0; k < cellRepeat; k++) rowCells.push("");
          } else {
            inCell = true;
            cellParagraphs = [];
          }
        } else if (local === "p" || local === "h") {
          inParagraph = !selfClosing;
          isHeading = local === "h";
          paraText = "";
          if (selfClosing && !inCell) {
            lines.push("");
          }
        } else if (local === "tab") {
          if (inParagraph) paraText += "\t";
        } else if (local === "line-break") {
          if (inParagraph) paraText += "\n";
        } else if (local === "s") {
          const count = Number.parseInt(attrs["text:c"] ?? "1", 10);
          const n = Number.isFinite(count) && count > 0 ? Math.min(count, 256) : 1;
          if (inParagraph) paraText += " ".repeat(n);
        }
      },
      onText(text) {
        if (inParagraph) {
          paraText += text;
        }
      },
      onCloseTag(tag) {
        const local = xmlLocalName(tag);
        if ((local === "p" || local === "h") && inParagraph) {
          if (inCell) {
            cellParagraphs.push(paraText);
          } else {
            lines.push(paraText);
            blocks.push({ kind: isHeading ? "heading" : "paragraph", text: paraText });
          }
          inParagraph = false;
          isHeading = false;
          paraText = "";
        } else if (local === "table-cell" && inCell) {
          const cellText = cellParagraphs.join(" ").trim();
          // Avoid materializing trailing empty repeated cells (common in ODS sheets)
          const repeat = cellText === "" ? Math.min(cellRepeat, 1) : cellRepeat;
          for (let k = 0; k < repeat; k++) {
            rowCells.push(cellText);
          }
          inCell = false;
          cellParagraphs = [];
          cellRepeat = 1;
        } else if (local === "table-row" && inRow) {
          while (rowCells.length > 0 && rowCells[rowCells.length - 1] === "") {
            rowCells.pop();
          }
          if (rowCells.length > 0) {
            const rowLine = rowCells.join("\t");
            tableRows.push(rowLine);
            lines.push(rowLine);
          }
          inRow = false;
          rowCells = [];
        } else if (local === "table" && inTable) {
          if (tableRows.length > 0) {
            blocks.push({
              kind: "table",
              text: tableRows.join("\n"),
              meta: { rows: tableRows.length },
            });
          }
          inTable = false;
          tableRows = [];
        }
      },
    },
    path
  );

  return { lines, blocks, hasImages };
}

export const odtExtractorImpl: TextExtractorImpl = {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    checkExtractionAborted(input.signal, input.path);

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

    try {
      const entries = await reader.list(input.signal);
      if (entries.some((e) => e.encrypted)) {
        throw new ConversionError(
          "ENCRYPTED",
          "Password-protected ODF document cannot be extracted.",
          { path: input.path }
        );
      }

      const entrySet = new Set(entries.map((e) => e.path));

      // Check META-INF/manifest.xml for ODF encryption-data
      if (entrySet.has("META-INF/manifest.xml")) {
        const manStream = await reader.read("META-INF/manifest.xml", { signal: input.signal });
        const manBytes = await readStreamBytes(manStream, {
          maxBytes: 1024 * 1024,
          signal: input.signal,
        });
        const manXml = utf8Decoder.decode(manBytes);
        if (manXml.includes("encryption-data")) {
          throw new ConversionError(
            "ENCRYPTED",
            "Password-protected ODF document cannot be extracted.",
            { path: input.path }
          );
        }
      }

      if (!entrySet.has("content.xml")) {
        throw new ConversionError(
          "CORRUPT",
          "Invalid ODF document: missing content.xml.",
          { path: input.path }
        );
      }

      const stream = await reader.read("content.xml", { signal: input.signal });
      const bytes = await readStreamBytes(stream, {
        maxBytes: EXTRACTION_LIMITS.maxEntryBytes,
        signal: input.signal,
      });
      checkExtractionAborted(input.signal, input.path);

      const xml = utf8Decoder.decode(bytes);
      const parsed = extractOdfContent(xml, input.path);
      const warnings: string[] = [];
      if (parsed.hasImages) {
        warnings.push("Embedded images or objects ignored.");
      }

      const text = clampExtractedText(parsed.lines.join("\n"), warnings);
      return {
        text,
        warnings,
        metadata: {
          format: "odf",
          blocks: parsed.blocks.length,
        },
        blocks: parsed.blocks,
      };
    } catch (err) {
      if (err instanceof ConversionError) throw err;
      if (err instanceof ArchiveError) {
        if (err.archiveCode === "ENCRYPTED") {
          throw new ConversionError(
            "ENCRYPTED",
            "Password-protected ODF document cannot be extracted.",
            { path: input.path, cause: err }
          );
        }
        if (err.archiveCode === "ZIP_BOMB") {
          throw new ConversionError("SIZE_LIMIT", err.message, { path: input.path, cause: err });
        }
        throw new ConversionError("CORRUPT", `Malformed ODF archive: ${err.message}`, {
          path: input.path,
          cause: err,
        });
      }
      throw new ConversionError(
        "CORRUPT",
        `Failed to extract ODF: ${err instanceof Error ? err.message : String(err)}`,
        { path: input.path, cause: err }
      );
    } finally {
      await reader.close();
    }
  },
};

export default odtExtractorImpl;
