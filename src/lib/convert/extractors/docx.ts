/**
 * Lazy-loaded DOCX / DOCM text extractor (issue #17).
 *
 * Reuses `ZipArchiveReader` (`@/lib/fs/archive`) with zip-bomb limits and
 * our XXE-safe XML parser. Preserves paragraph and table boundaries and
 * carries block metadata for future structural diffs.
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

function extractWordXml(
  xml: string,
  path: string
): { lines: string[]; blocks: ExtractedBlock[]; hasImages: boolean } {
  const lines: string[] = [];
  const blocks: ExtractedBlock[] = [];
  let hasImages = false;

  let inText = false;
  let inTable = false;
  let inRow = false;
  let inCell = false;
  let inParagraph = false;
  let paraText = "";
  let cellParagraphs: string[] = [];
  let rowCells: string[] = [];
  let tableRows: string[] = [];

  parseXmlSafe(
    xml,
    {
      onOpenTag(tag, _attrs, selfClosing) {
        const local = xmlLocalName(tag);
        if (local === "drawing" || local === "pict" || local === "blip") {
          hasImages = true;
        }
        if (local === "tbl" && !selfClosing) {
          inTable = true;
          tableRows = [];
        } else if (local === "tr" && inTable && !selfClosing) {
          inRow = true;
          rowCells = [];
        } else if (local === "tc" && inRow && !selfClosing) {
          inCell = true;
          cellParagraphs = [];
        } else if (local === "p") {
          inParagraph = true;
          paraText = "";
        } else if (local === "t") {
          inText = !selfClosing;
        } else if (local === "tab") {
          if (inParagraph) paraText += "\t";
        } else if (local === "br" || local === "cr") {
          if (inParagraph) paraText += "\n";
        }
      },
      onText(text) {
        if (inText && inParagraph) {
          paraText += text;
        }
      },
      onCloseTag(tag) {
        const local = xmlLocalName(tag);
        if (local === "t") {
          inText = false;
        } else if (local === "p") {
          if (inCell) {
            cellParagraphs.push(paraText);
          } else {
            lines.push(paraText);
            blocks.push({ kind: "paragraph", text: paraText });
          }
          inParagraph = false;
          paraText = "";
        } else if (local === "tc" && inCell) {
          rowCells.push(cellParagraphs.join(" ").trim());
          inCell = false;
          cellParagraphs = [];
        } else if (local === "tr" && inRow) {
          const rowLine = rowCells.join("\t");
          tableRows.push(rowLine);
          lines.push(rowLine);
          inRow = false;
          rowCells = [];
        } else if (local === "tbl" && inTable) {
          blocks.push({ kind: "table", text: tableRows.join("\n"), meta: { rows: tableRows.length } });
          inTable = false;
          tableRows = [];
        }
      },
    },
    path
  );

  return { lines, blocks, hasImages };
}

export const docxExtractorImpl: TextExtractorImpl = {
  async extract(input: ExtractInput): Promise<ExtractResult> {
    checkExtractionAborted(input.signal, input.path);

    if (isOle2EncryptedOffice(input.bytes)) {
      throw new ConversionError(
        "ENCRYPTED",
        "Password-protected or encrypted DOCX document cannot be extracted.",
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

    try {
      const entries = await reader.list(input.signal);
      const entryNames = new Set(entries.map((e) => e.path));

      if (entries.some((e) => e.encrypted)) {
        throw new ConversionError(
          "ENCRYPTED",
          "Password-protected DOCX archive cannot be extracted.",
          { path: input.path }
        );
      }

      if (!entryNames.has("word/document.xml")) {
        throw new ConversionError(
          "CORRUPT",
          "Invalid DOCX document: missing word/document.xml.",
          { path: input.path }
        );
      }

      const warnings: string[] = [];
      if (entryNames.has("word/vbaProject.bin")) {
        warnings.push("VBA macros ignored (never executed).");
      }

      const docStream = await reader.read("word/document.xml", { signal: input.signal });
      const docBytes = await readStreamBytes(docStream, {
        maxBytes: EXTRACTION_LIMITS.maxEntryBytes,
        signal: input.signal,
      });
      checkExtractionAborted(input.signal, input.path);

      const xml = utf8Decoder.decode(docBytes);
      const parsed = extractWordXml(xml, input.path);

      if (parsed.hasImages) {
        warnings.push("Embedded images ignored.");
      }

      const text = clampExtractedText(parsed.lines.join("\n"), warnings);
      return {
        text,
        warnings,
        metadata: {
          format: "docx",
          paragraphs: parsed.blocks.filter((b) => b.kind === "paragraph").length,
          tables: parsed.blocks.filter((b) => b.kind === "table").length,
        },
        blocks: parsed.blocks,
      };
    } catch (err) {
      if (err instanceof ConversionError) throw err;
      if (err instanceof ArchiveError) {
        if (err.archiveCode === "ENCRYPTED") {
          throw new ConversionError(
            "ENCRYPTED",
            "Password-protected DOCX document cannot be extracted.",
            { path: input.path, cause: err }
          );
        }
        if (err.archiveCode === "ZIP_BOMB") {
          throw new ConversionError("SIZE_LIMIT", err.message, { path: input.path, cause: err });
        }
        throw new ConversionError("CORRUPT", `Malformed DOCX archive: ${err.message}`, {
          path: input.path,
          cause: err,
        });
      }
      throw new ConversionError(
        "CORRUPT",
        `Failed to extract DOCX: ${err instanceof Error ? err.message : String(err)}`,
        { path: input.path, cause: err }
      );
    } finally {
      await reader.close();
    }
  },
};

export default docxExtractorImpl;
