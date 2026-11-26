/**
 * RFC 4180 CSV/TSV streaming parser, delimiter sniffer, header detector,
 * column type inference, and format-preserving serializer.
 *
 * Pure worker-safe module: zero React, DOM, or Node-only imports.
 */
import { decodeText, type LineEnding } from "@/lib/text";
import {
  DEFAULT_CSV_PARSE_OPTIONS,
  TABLE_SAFETY_LIMITS,
  type CsvEscapeMode,
  type CsvParseOptions,
  type ParseDiagnostic,
  type TableColumn,
  type TableColumnType,
  type TableCopyFormat,
  type TableDocument,
  type TableDocumentMeta,
  type TableRow,
} from "./types";

const SNIFF_CANDIDATES = [",", "\t", ";", "|"] as const;
const SNIFF_RECORD_LIMIT = 20;
const TYPE_SAMPLE_LIMIT = 200;

export interface RawCsvRecord {
  cells: string[];
  sourceLine: number;
}

export interface CsvStreamBatch {
  records: RawCsvRecord[];
  diagnostics: ParseDiagnostic[];
  truncated: boolean;
  truncatedReason?: string;
}

interface ParserState {
  delimiter: string;
  quote: string;
  escape: CsvEscapeMode;
  trimFields: boolean;
  skipEmptyLines: boolean;
  maxRows: number;
  maxColumns: number;
  inQuotes: boolean;
  fieldStart: boolean;
  justClosedQuote: boolean;
  field: string;
  row: string[];
  rowStartLine: number;
  currentLine: number;
  prevWasCr: boolean;
  emittedRows: number;
  rowLimitHit: boolean;
  truncated: boolean;
  truncatedReason?: string;
  diagnostics: ParseDiagnostic[];
  colTruncatedLogged: boolean;
}

function createParserState(opts: {
  delimiter: string;
  quote: string;
  escape: CsvEscapeMode;
  trimFields: boolean;
  skipEmptyLines: boolean;
  maxRows: number;
  maxColumns: number;
}): ParserState {
  return {
    delimiter: opts.delimiter,
    quote: opts.quote,
    escape: opts.escape,
    trimFields: opts.trimFields,
    skipEmptyLines: opts.skipEmptyLines,
    maxRows: opts.maxRows,
    maxColumns: opts.maxColumns,
    inQuotes: false,
    fieldStart: true,
    justClosedQuote: false,
    field: "",
    row: [],
    rowStartLine: 1,
    currentLine: 1,
    prevWasCr: false,
    emittedRows: 0,
    rowLimitHit: false,
    truncated: false,
    diagnostics: [],
    colTruncatedLogged: false,
  };
}

function pushDiag(state: ParserState, line: number, message: string, severity: "warning" | "error" = "warning"): void {
  if (state.diagnostics.length < TABLE_SAFETY_LIMITS.maxDiagnostics) {
    state.diagnostics.push({ line, message, severity });
  }
}

function finalizeField(state: ParserState, wasQuoted: boolean): void {
  const val = !wasQuoted && state.trimFields ? state.field.trim() : state.field;
  if (state.row.length < state.maxColumns) {
    state.row.push(val);
  } else if (!state.colTruncatedLogged) {
    state.colTruncatedLogged = true;
    state.truncated = true;
    state.truncatedReason = `Row ${state.rowStartLine} exceeded column safety limit (${state.maxColumns}).`;
    pushDiag(state, state.rowStartLine, state.truncatedReason, "warning");
  }
  state.field = "";
  state.fieldStart = true;
  state.justClosedQuote = false;
}

function finalizeRow(state: ParserState, out: RawCsvRecord[], wasQuotedField: boolean): boolean {
  finalizeField(state, wasQuotedField);
  const isEmpty = state.row.length === 1 && state.row[0] === "" && !wasQuotedField;
  if (isEmpty && state.skipEmptyLines) {
    state.row = [];
    state.rowStartLine = state.currentLine;
    return true;
  }
  if (state.emittedRows >= state.maxRows) {
    state.rowLimitHit = true;
    state.truncated = true;
    state.truncatedReason = `Reached safety limit of ${state.maxRows.toLocaleString()} rows.`;
    state.row = [];
    return false;
  }
  out.push({ cells: state.row, sourceLine: state.rowStartLine });
  state.emittedRows++;
  state.row = [];
  state.rowStartLine = state.currentLine;
  return true;
}

/**
 * Feed a chunk of text into the incremental RFC 4180 state machine.
 * Returns any completed records in this chunk.
 */
function feedChunk(state: ParserState, chunk: string, isFinal: boolean): RawCsvRecord[] {
  const out: RawCsvRecord[] = [];
  const delim = state.delimiter;
  const quote = state.quote;
  const delimCode = delim.charCodeAt(0);
  const quoteCode = quote.length > 0 ? quote.charCodeAt(0) : -1;
  const useBackslash = state.escape === "backslash";
  const len = chunk.length;

  // Carry-over state for escape/quote lookahead across chunk boundaries is handled
  // via `justClosedQuote` and `prevWasCr`.
  let i = 0;

  while (i < len && !state.rowLimitHit) {
    const ch = chunk.charCodeAt(i);

    // Swallow LF immediately following CR (CRLF split across chunks or within chunk).
    if (state.prevWasCr) {
      state.prevWasCr = false;
      if (ch === 0x0a) {
        i++;
        continue;
      }
    }

    if (state.inQuotes) {
      if (useBackslash && ch === 0x5c /* \ */) {
        if (i + 1 < len) {
          const next = chunk[i + 1];
          if (next === quote || next === "\\" || next === delim) {
            state.field += next;
            i += 2;
            continue;
          }
          if (next === "n") {
            state.field += "\n";
            i += 2;
            continue;
          }
          if (next === "r") {
            state.field += "\r";
            i += 2;
            continue;
          }
          if (next === "t") {
            state.field += "\t";
            i += 2;
            continue;
          }
        }
        state.field += "\\";
        i++;
        continue;
      }

      if (ch === quoteCode) {
        if (!useBackslash && i + 1 < len && chunk.charCodeAt(i + 1) === quoteCode) {
          if (state.field.length < TABLE_SAFETY_LIMITS.maxFieldCharsHard) {
            state.field += quote;
          }
          i += 2;
          continue;
        }
        // Closing quote (or first quote of doubled quote split across chunk boundary)
        state.inQuotes = false;
        state.justClosedQuote = true;
        i++;
        continue;
      }

      if (ch === 0x0d) {
        state.currentLine++;
        state.prevWasCr = true;
        if (state.field.length < TABLE_SAFETY_LIMITS.maxFieldCharsHard) {
          state.field += "\n";
        }
        i++;
        continue;
      }
      if (ch === 0x0a) {
        state.currentLine++;
        if (state.field.length < TABLE_SAFETY_LIMITS.maxFieldCharsHard) {
          state.field += "\n";
        }
        i++;
        continue;
      }

      // Fast scan ahead inside quoted string until quote, backslash, CR, or LF.
      const start = i;
      i++;
      while (i < len) {
        const c = chunk.charCodeAt(i);
        if (c === quoteCode || c === 0x0a || c === 0x0d || (useBackslash && c === 0x5c)) {
          break;
        }
        i++;
      }
      if (state.field.length < TABLE_SAFETY_LIMITS.maxFieldCharsHard) {
        state.field += chunk.slice(start, i);
      }
      continue;
    }

    // Not in quotes:
    if (state.justClosedQuote) {
      if (!useBackslash && ch === quoteCode) {
        // Escaped quote split across chunk boundary (`""`).
        state.inQuotes = true;
        state.justClosedQuote = false;
        if (state.field.length < TABLE_SAFETY_LIMITS.maxFieldCharsHard) {
          state.field += quote;
        }
        i++;
        continue;
      }
      if (ch === delimCode) {
        finalizeField(state, true);
        i++;
        continue;
      }
      if (ch === 0x0d || ch === 0x0a) {
        state.currentLine++;
        if (ch === 0x0d) state.prevWasCr = true;
        if (!finalizeRow(state, out, true)) break;
        i++;
        continue;
      }
      if (ch === 0x20 || ch === 0x09) {
        // Tolerate trailing spaces after closing quote before delimiter/EOL.
        i++;
        continue;
      }
      // Malformed character after closing quote — record diagnostic and keep going.
      pushDiag(
        state,
        state.rowStartLine,
        `Unexpected character "${chunk[i]}" after closing quote.`,
        "warning"
      );
      state.justClosedQuote = false;
      state.field += chunk[i];
      i++;
      continue;
    }

    if (state.fieldStart && ch === quoteCode) {
      state.inQuotes = true;
      state.fieldStart = false;
      i++;
      continue;
    }

    if (ch === delimCode) {
      finalizeField(state, false);
      i++;
      continue;
    }

    if (ch === 0x0d || ch === 0x0a) {
      state.currentLine++;
      if (ch === 0x0d) state.prevWasCr = true;
      if (!finalizeRow(state, out, false)) break;
      i++;
      continue;
    }

    if (ch === quoteCode && !state.fieldStart) {
      // Stray quote inside unquoted field — record diagnostic and include literally.
      pushDiag(
        state,
        state.rowStartLine,
        `Unexpected quote character inside unquoted field.`,
        "warning"
      );
      state.field += quote;
      i++;
      continue;
    }

    // Fast scan ahead for unquoted field characters.
    const start = i;
    state.fieldStart = false;
    i++;
    while (i < len) {
      const c = chunk.charCodeAt(i);
      if (c === delimCode || c === 0x0a || c === 0x0d || c === quoteCode) {
        break;
      }
      i++;
    }
    if (state.field.length < TABLE_SAFETY_LIMITS.maxFieldCharsHard) {
      state.field += chunk.slice(start, i);
    }
  }

  if (isFinal && !state.rowLimitHit) {
    if (state.inQuotes) {
      pushDiag(state, state.rowStartLine, "Unclosed quoted field at end of file.", "error");
    }
    const hasPending =
      state.row.length > 0 || state.field.length > 0 || state.justClosedQuote || state.inQuotes;
    if (hasPending) {
      finalizeRow(state, out, state.justClosedQuote || state.inQuotes);
    }
  }

  return out;
}

/**
 * Score candidate delimiters (`,`, `\t`, `;`, `|`) by field-count consistency
 * across the first ~20 non-empty RFC 4180 records. Tie-breaks by `,`, then `\t`.
 */
export function sniffDelimiter(
  sampleText: string,
  opts?: { quote?: string; escape?: CsvEscapeMode }
): string {
  const quote = opts?.quote ?? '"';
  const escape = opts?.escape ?? "double";
  const prefix = sampleText.length > 65_536 ? sampleText.slice(0, 65_536) : sampleText;
  if (prefix.trim().length === 0) return ",";

  let bestDelim = ",";
  let bestScore = -1;

  for (const cand of SNIFF_CANDIDATES) {
    const state = createParserState({
      delimiter: cand,
      quote,
      escape,
      trimFields: false,
      skipEmptyLines: true,
      maxRows: SNIFF_RECORD_LIMIT,
      maxColumns: 256,
    });
    const records = feedChunk(state, prefix, true);
    if (records.length === 0) continue;

    // Exclude last record if sample was truncated mid-line.
    const usable =
      sampleText.length > 65_536 && records.length > 2
        ? records.slice(0, records.length - 1)
        : records;

    const counts = usable.map((r) => r.cells.length);
    const maxCols = Math.max(...counts);
    if (maxCols <= 1) continue;

    // Mode frequency of column counts > 1
    const freq = new Map<number, number>();
    for (const c of counts) {
      if (c > 1) freq.set(c, (freq.get(c) ?? 0) + 1);
    }
    let modeCols = 0;
    let modeHits = 0;
    for (const [cols, hits] of freq) {
      if (hits > modeHits || (hits === modeHits && cols > modeCols)) {
        modeCols = cols;
        modeHits = hits;
      }
    }
    if (modeCols <= 1) continue;

    const consistency = modeHits / usable.length;
    const diagPenalty = state.diagnostics.length * 0.15;
    // Consistency dominates; column count provides gentle signal; candidate order tie-breaks.
    const score = consistency * 100 + Math.min(20, modeCols) * 0.5 - diagPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestDelim = cand;
    }
  }

  return bestDelim;
}

const STRICT_NUM_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const ISO_DATE_RE =
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const BOOL_SET = new Set(["true", "false", "yes", "no", "0", "1"]);
const STRICT_BOOL_SET = new Set(["true", "false", "yes", "no"]);

function classifyValue(raw: string): TableColumnType {
  const s = raw.trim();
  if (s.length === 0) return "text";
  const lower = s.toLowerCase();
  if (STRICT_BOOL_SET.has(lower)) return "boolean";
  if (STRICT_NUM_RE.test(s) && Number.isFinite(Number(s))) return "number";
  if (ISO_DATE_RE.test(s) && !Number.isNaN(Date.parse(s))) return "date";
  return "text";
}

/**
 * Infer a column's data type from the first N non-empty values.
 */
export function inferColumnType(rows: readonly TableRow[], colIdx: number): TableColumnType {
  let seen = 0;
  let numCount = 0;
  let dateCount = 0;
  let boolCount = 0;
  let binaryZeroOne = 0;

  for (let i = 0; i < rows.length && seen < TYPE_SAMPLE_LIMIT; i++) {
    const raw = rows[i].cells[colIdx];
    if (raw === undefined) continue;
    const s = raw.trim();
    if (s.length === 0) continue;
    seen++;

    const lower = s.toLowerCase();
    if (STRICT_BOOL_SET.has(lower)) {
      boolCount++;
      continue;
    }
    if (s === "0" || s === "1") {
      binaryZeroOne++;
      numCount++;
      continue;
    }
    if (STRICT_NUM_RE.test(s) && Number.isFinite(Number(s))) {
      numCount++;
      continue;
    }
    if (ISO_DATE_RE.test(s) && !Number.isNaN(Date.parse(s))) {
      dateCount++;
      continue;
    }
    // Any plain non-typed text immediately forces "text" when no strict match.
    return "text";
  }

  if (seen === 0) return "text";
  if (boolCount > 0 && boolCount + binaryZeroOne === seen) return "boolean";
  if (numCount === seen) return "number";
  if (dateCount === seen) return "date";
  return "text";
}

/**
 * Heuristic header detection: returns true when row 0 looks like text headers
 * rather than typed data rows.
 */
export function detectHasHeader(records: readonly RawCsvRecord[]): boolean {
  if (records.length === 0) return false;
  const first = records[0].cells;
  if (first.length === 0) return false;

  // If every cell in row 0 is numeric/date/boolean, row 0 is almost certainly data.
  let firstNonEmpty = 0;
  let firstTyped = 0;
  const seenHeaders = new Set<string>();
  let duplicates = 0;

  for (const cell of first) {
    const trimmed = cell.trim();
    if (!trimmed) continue;
    firstNonEmpty++;
    const lower = trimmed.toLowerCase();
    if (seenHeaders.has(lower)) duplicates++;
    else seenHeaders.add(lower);
    if (classifyValue(trimmed) !== "text" || BOOL_SET.has(lower)) {
      firstTyped++;
    }
  }

  if (firstNonEmpty === 0) return false;
  if (firstTyped > 0 && firstTyped >= Math.ceil(firstNonEmpty / 2)) return false;
  if (records.length === 1) return duplicates === 0;

  // If row 0 is all text and subsequent rows have typed values (numbers/dates/booleans), strong header signal.
  const sampleEnd = Math.min(records.length, 21);
  let bodyTypedCols = 0;
  for (let c = 0; c < first.length; c++) {
    let typed = 0;
    let nonEmpty = 0;
    for (let r = 1; r < sampleEnd; r++) {
      const v = records[r].cells[c]?.trim() ?? "";
      if (!v) continue;
      nonEmpty++;
      if (classifyValue(v) !== "text") typed++;
    }
    if (nonEmpty > 0 && typed === nonEmpty) bodyTypedCols++;
  }
  if (bodyTypedCols > 0) return true;

  // All-text tables: treat row 0 as header when cells are unique and reasonably short.
  const allReasonableLen = first.every((c) => c.trim().length <= 80 && !c.includes("\n"));
  return duplicates === 0 && allReasonableLen;
}

/**
 * Normalize duplicate/empty header labels into unique stable column keys.
 */
export function buildColumns(
  headerCells: readonly string[] | null,
  colCount: number,
  rows: readonly TableRow[]
): TableColumn[] {
  const columns: TableColumn[] = [];
  const usedKeys = new Map<string, number>();

  for (let i = 0; i < colCount; i++) {
    const rawLabel = headerCells ? (headerCells[i] ?? "").trim() : "";
    const baseLabel = rawLabel || `col${i + 1}`;
    const norm = baseLabel.toLowerCase();
    const seen = usedKeys.get(norm) ?? 0;
    usedKeys.set(norm, seen + 1);
    const key = seen === 0 ? baseLabel : `${baseLabel}_${seen + 1}`;
    columns.push({
      key,
      label: baseLabel,
      index: i,
      type: inferColumnType(rows, i),
      inferred: true,
    });
  }

  return columns;
}

/**
 * Streaming async generator that parses CSV/TSV chunks incrementally without
 * buffering the entire raw text in memory.
 */
export async function* parseCsvStream(
  chunks: AsyncIterable<string> | Iterable<string>,
  options?: Partial<CsvParseOptions>
): AsyncGenerator<CsvStreamBatch, void, void> {
  const opts: CsvParseOptions = { ...DEFAULT_CSV_PARSE_OPTIONS, ...options };
  let state: ParserState | null = null;

  for await (const chunk of chunks) {
    if (!state) {
      const delimiter =
        opts.delimiter && opts.delimiter.length > 0
          ? opts.delimiter
          : sniffDelimiter(chunk, { quote: opts.quote, escape: opts.escape });
      state = createParserState({
        delimiter,
        quote: opts.quote,
        escape: opts.escape,
        trimFields: opts.trimFields,
        skipEmptyLines: opts.skipEmptyLines,
        maxRows: opts.maxRows ?? TABLE_SAFETY_LIMITS.maxRows,
        maxColumns: opts.maxColumns ?? TABLE_SAFETY_LIMITS.maxColumns,
      });
    }
    const prevDiagLen = state.diagnostics.length;
    const records = feedChunk(state, chunk, false);
    if (records.length > 0 || state.diagnostics.length > prevDiagLen || state.truncated) {
      yield {
        records,
        diagnostics: state.diagnostics.slice(prevDiagLen),
        truncated: state.truncated,
        truncatedReason: state.truncatedReason,
      };
    }
    if (state.rowLimitHit) return;
  }

  if (state) {
    const prevDiagLen = state.diagnostics.length;
    const records = feedChunk(state, "", true);
    if (records.length > 0 || state.diagnostics.length > prevDiagLen || state.truncated) {
      yield {
        records,
        diagnostics: state.diagnostics.slice(prevDiagLen),
        truncated: state.truncated,
        truncatedReason: state.truncatedReason,
      };
    }
  }
}

/**
 * Parse a decoded CSV/TSV string into a `TableDocument`.
 */
export function parseCsv(
  text: string,
  options?: Partial<CsvParseOptions> & {
    encoding?: string;
    bom?: boolean;
    lineEnding?: LineEnding;
    finalNewline?: boolean;
    sourceFormat?: "csv" | "tsv";
  }
): TableDocument {
  const opts: CsvParseOptions = { ...DEFAULT_CSV_PARSE_OPTIONS, ...options };
  const maxRows = opts.maxRows ?? TABLE_SAFETY_LIMITS.maxRows;
  const maxColumns = opts.maxColumns ?? TABLE_SAFETY_LIMITS.maxColumns;

  // Detect dominant line ending if not provided by caller.
  let lineEnding: LineEnding = options?.lineEnding ?? "\n";
  if (!options?.lineEnding) {
    const crlfIdx = text.indexOf("\r\n");
    if (crlfIdx >= 0) {
      lineEnding = "\r\n";
    } else if (text.indexOf("\n") === -1 && text.indexOf("\r") >= 0) {
      lineEnding = "\r";
    }
  }
  const finalNewline =
    options?.finalNewline ?? (text.length > 0 && (text.endsWith("\n") || text.endsWith("\r")));

  // Strip stray leading UTF-8 BOM character if present in raw string input.
  const cleanText = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const bom = options?.bom ?? text.startsWith("\uFEFF");

  const delimiter =
    opts.delimiter && opts.delimiter.length > 0
      ? opts.delimiter
      : sniffDelimiter(cleanText, { quote: opts.quote, escape: opts.escape });

  // Allow 1 extra record for header row so `maxRows` caps data rows cleanly.
  const state = createParserState({
    delimiter,
    quote: opts.quote,
    escape: opts.escape,
    trimFields: opts.trimFields,
    skipEmptyLines: opts.skipEmptyLines,
    maxRows: maxRows + 1,
    maxColumns,
  });

  const records = feedChunk(state, cleanText, true);
  const hasHeader =
    opts.hasHeader === "auto" ? detectHasHeader(records) : Boolean(opts.hasHeader);

  let headerCells: string[] | null = null;
  let dataStart = 0;
  if (hasHeader && records.length > 0) {
    headerCells = records[0].cells;
    dataStart = 1;
  }

  let dataRecords = records.slice(dataStart);
  let truncated = state.truncated;
  let truncatedReason = state.truncatedReason;
  if (dataRecords.length > maxRows) {
    dataRecords = dataRecords.slice(0, maxRows);
    truncated = true;
    truncatedReason = `Reached safety limit of ${maxRows.toLocaleString()} rows.`;
  }

  let maxColCount = headerCells ? headerCells.length : 0;
  const expectedCols = headerCells ? headerCells.length : dataRecords[0]?.cells.length ?? 0;
  const rows: TableRow[] = new Array(dataRecords.length);

  for (let i = 0; i < dataRecords.length; i++) {
    const rec = dataRecords[i];
    if (rec.cells.length > maxColCount) maxColCount = rec.cells.length;
    if (expectedCols > 0 && rec.cells.length !== expectedCols) {
      pushDiag(
        state,
        rec.sourceLine,
        `Row has ${rec.cells.length} field${rec.cells.length === 1 ? "" : "s"} (expected ${expectedCols}).`,
        "warning"
      );
    }
    rows[i] = {
      key: String(i),
      cells: rec.cells,
      sourceLine: rec.sourceLine,
    };
  }

  const columns = buildColumns(headerCells, maxColCount, rows);
  const sourceFormat = options?.sourceFormat ?? (delimiter === "\t" ? "tsv" : "csv");
  const warnings: string[] = [];
  if (truncated && truncatedReason) {
    warnings.push(truncatedReason);
  }

  return {
    columns,
    rows,
    delimiter,
    quote: opts.quote,
    escape: opts.escape,
    hasHeader,
    encoding: options?.encoding ?? "utf-8",
    bom,
    lineEnding,
    finalNewline,
    truncated,
    truncatedReason,
    diagnostics: state.diagnostics,
    warnings,
    sourceFormat,
  };
}

/**
 * Decode raw file bytes via `@/lib/text` and parse as CSV/TSV.
 */
export function parseCsvBytes(
  bytes: Uint8Array,
  options?: Partial<CsvParseOptions> & { path?: string }
): TableDocument {
  const decoded = decodeText(bytes, options?.encoding, {
    forceHint: options?.forceEncoding,
  });
  const lowerPath = (options?.path ?? "").toLowerCase();
  const inferredDelimiter =
    options?.delimiter ?? (lowerPath.endsWith(".tsv") ? "\t" : undefined);

  return parseCsv(decoded.text, {
    ...options,
    delimiter: inferredDelimiter,
    encoding: decoded.encoding,
    bom: decoded.bom,
    lineEnding: decoded.lineEnding,
    finalNewline: decoded.finalNewline,
    sourceFormat: lowerPath.endsWith(".tsv") ? "tsv" : "csv",
  });
}

/**
 * Stream-parse a `Blob` (e.g. a 50+ MB CSV file) in bounded 256 KiB chunks so
 * the full raw text string is never allocated at once.
 */
export async function parseCsvBlob(
  blob: Blob,
  options?: Partial<CsvParseOptions> & {
    path?: string;
    checkCancelled?: () => void;
    onProgress?: (done: number, total: number, phase: string) => void;
  }
): Promise<TableDocument> {
  const CHUNK_BYTES = 256 * 1024;
  // For files <= 4 MiB, decodeText handles BOM + legacy encodings directly in one pass.
  if (blob.size <= 4 * 1024 * 1024) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    options?.checkCancelled?.();
    return parseCsvBytes(bytes, options);
  }

  const headSlice = new Uint8Array(await blob.slice(0, Math.min(blob.size, 32_768)).arrayBuffer());
  const headDoc = decodeText(headSlice, options?.encoding, {
    forceHint: options?.forceEncoding,
  });
  const lowerPath = (options?.path ?? "").toLowerCase();
  const explicitDelim =
    options?.delimiter ?? (lowerPath.endsWith(".tsv") ? "\t" : undefined);
  const delimiter =
    explicitDelim && explicitDelim.length > 0
      ? explicitDelim
      : sniffDelimiter(headDoc.text, {
          quote: options?.quote ?? DEFAULT_CSV_PARSE_OPTIONS.quote,
          escape: options?.escape ?? DEFAULT_CSV_PARSE_OPTIONS.escape,
        });

  const opts: CsvParseOptions = { ...DEFAULT_CSV_PARSE_OPTIONS, ...options, delimiter };
  const maxRows = opts.maxRows ?? TABLE_SAFETY_LIMITS.maxRows;
  const maxColumns = opts.maxColumns ?? TABLE_SAFETY_LIMITS.maxColumns;
  const decoder = new TextDecoder(headDoc.encoding === "utf-8" ? "utf-8" : headDoc.encoding, {
    fatal: false,
  });

  const records: RawCsvRecord[] = [];
  const diagnostics: ParseDiagnostic[] = [];
  let truncated = false;
  let truncatedReason: string | undefined;
  let byteOffset = headDoc.bom && headDoc.encoding === "utf-8" ? 3 : 0;

  async function* chunkGenerator(): AsyncGenerator<string, void, void> {
    while (byteOffset < blob.size) {
      options?.checkCancelled?.();
      const end = Math.min(blob.size, byteOffset + CHUNK_BYTES);
      const buf = new Uint8Array(await blob.slice(byteOffset, end).arrayBuffer());
      byteOffset = end;
      options?.onProgress?.(byteOffset, blob.size, "parsing");
      yield decoder.decode(buf, { stream: end < blob.size });
    }
    const tail = decoder.decode();
    if (tail.length > 0) yield tail;
  }

  for await (const batch of parseCsvStream(chunkGenerator(), {
    ...opts,
    maxRows: maxRows + 1,
    maxColumns,
  })) {
    options?.checkCancelled?.();
    for (const r of batch.records) records.push(r);
    for (const d of batch.diagnostics) {
      if (diagnostics.length < TABLE_SAFETY_LIMITS.maxDiagnostics) diagnostics.push(d);
    }
    if (batch.truncated) {
      truncated = true;
      truncatedReason = batch.truncatedReason;
      break;
    }
  }

  const hasHeader =
    opts.hasHeader === "auto" ? detectHasHeader(records) : Boolean(opts.hasHeader);
  const headerCells = hasHeader && records.length > 0 ? records[0].cells : null;
  let dataRecords = hasHeader ? records.slice(1) : records;
  if (dataRecords.length > maxRows) {
    dataRecords = dataRecords.slice(0, maxRows);
    truncated = true;
    truncatedReason = `Reached safety limit of ${maxRows.toLocaleString()} rows.`;
  }

  let maxColCount = headerCells ? headerCells.length : 0;
  const rows: TableRow[] = new Array(dataRecords.length);
  for (let i = 0; i < dataRecords.length; i++) {
    const rec = dataRecords[i];
    if (rec.cells.length > maxColCount) maxColCount = rec.cells.length;
    rows[i] = { key: String(i), cells: rec.cells, sourceLine: rec.sourceLine };
  }

  const columns = buildColumns(headerCells, maxColCount, rows);
  const warnings: string[] = [];
  if (truncated && truncatedReason) warnings.push(truncatedReason);

  return {
    columns,
    rows,
    delimiter,
    quote: opts.quote,
    escape: opts.escape,
    hasHeader,
    encoding: headDoc.encoding,
    bom: headDoc.bom,
    lineEnding: headDoc.lineEnding,
    finalNewline: headDoc.finalNewline,
    truncated,
    truncatedReason,
    diagnostics,
    warnings,
    sourceFormat: lowerPath.endsWith(".tsv") || delimiter === "\t" ? "tsv" : "csv",
  };
}

export function extractDocumentMeta(doc: TableDocument): TableDocumentMeta {
  return {
    columns: doc.columns,
    rowCount: doc.rows.length,
    delimiter: doc.delimiter,
    quote: doc.quote,
    escape: doc.escape,
    hasHeader: doc.hasHeader,
    encoding: doc.encoding,
    bom: doc.bom,
    lineEnding: doc.lineEnding,
    finalNewline: doc.finalNewline,
    truncated: doc.truncated,
    truncatedReason: doc.truncatedReason,
    diagnostics: doc.diagnostics,
    warnings: doc.warnings,
    sourceFormat: doc.sourceFormat,
    sheetName: doc.sheetName,
    merges: doc.merges,
  };
}

export interface CsvSerializeOptions {
  delimiter?: string;
  quote?: string;
  escape?: CsvEscapeMode;
  lineEnding?: LineEnding;
  alwaysQuote?: boolean;
  includeHeader?: boolean;
  finalNewline?: boolean;
}

export function escapeCsvField(
  value: string,
  delimiter: string,
  quote: string,
  escape: CsvEscapeMode,
  alwaysQuote: boolean
): string {
  const needsQuote =
    alwaysQuote ||
    value.includes(delimiter) ||
    (quote.length > 0 && value.includes(quote)) ||
    value.includes("\n") ||
    value.includes("\r");

  if (!needsQuote) return value;
  if (escape === "backslash") {
    const escaped = value
      .replace(/\\/g, "\\\\")
      .replaceAll(quote, `\\${quote}`)
      .replace(/\r/g, "\\r")
      .replace(/\n/g, "\\n");
    return `${quote}${escaped}${quote}`;
  }
  const escaped = quote.length > 0 ? value.replaceAll(quote, `${quote}${quote}`) : value;
  return `${quote}${escaped}${quote}`;
}

/**
 * Serialize a `TableDocument` back to RFC 4180 CSV/TSV text, preserving
 * delimiter, quoting, line endings, and final newline.
 */
export function serializeCsv(doc: TableDocument, options?: CsvSerializeOptions): string {
  const delimiter = options?.delimiter ?? doc.delimiter ?? ",";
  const quote = options?.quote ?? doc.quote ?? '"';
  const escape = options?.escape ?? doc.escape ?? "double";
  const lineEnding = options?.lineEnding ?? doc.lineEnding ?? "\n";
  const alwaysQuote = options?.alwaysQuote ?? false;
  const includeHeader = options?.includeHeader ?? doc.hasHeader;
  const finalNewline = options?.finalNewline ?? doc.finalNewline;

  const lines: string[] = [];
  const colCount = doc.columns.length;

  if (includeHeader && colCount > 0) {
    lines.push(
      doc.columns
        .map((c) => escapeCsvField(c.label, delimiter, quote, escape, alwaysQuote))
        .join(delimiter)
    );
  }

  for (let i = 0; i < doc.rows.length; i++) {
    const row = doc.rows[i];
    const width = Math.max(colCount, row.cells.length);
    const outCells = new Array<string>(width);
    for (let c = 0; c < width; c++) {
      outCells[c] = escapeCsvField(row.cells[c] ?? "", delimiter, quote, escape, alwaysQuote);
    }
    lines.push(outCells.join(delimiter));
  }

  if (lines.length === 0) return "";
  return lines.join(lineEnding) + (finalNewline ? lineEnding : "");
}

/**
 * Format a selected rectangular grid slice for clipboard copy as TSV, CSV, or JSON.
 */
export function serializeSelection(
  headers: readonly string[],
  rows: readonly (readonly string[])[],
  format: TableCopyFormat
): string {
  if (format === "json") {
    const objects = rows.map((r) => {
      const obj: Record<string, string> = {};
      for (let i = 0; i < headers.length; i++) {
        obj[headers[i] || `col${i + 1}`] = r[i] ?? "";
      }
      return obj;
    });
    return JSON.stringify(objects, null, 2);
  }
  const delim = format === "tsv" ? "\t" : ",";
  const out: string[] = [];
  if (headers.length > 0) {
    out.push(headers.map((h) => escapeCsvField(h, delim, '"', "double", false)).join(delim));
  }
  for (const r of rows) {
    out.push(r.map((cell) => escapeCsvField(cell, delim, '"', "double", false)).join(delim));
  }
  return out.join("\n");
}
