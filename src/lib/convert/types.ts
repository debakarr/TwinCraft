/**
 * Types, limits, and errors for pluggable document text extraction (issue #17).
 *
 * Worker-safe: zero DOM, React, or Node-only imports.
 */

export type ConversionErrorCode =
  | "ENCRYPTED"
  | "CORRUPT"
  | "SIZE_LIMIT"
  | "TIMEOUT"
  | "UNSUPPORTED"
  | "CANCELLED"
  | "EXTERNAL_FAILED";

export class ConversionError extends Error {
  readonly code: ConversionErrorCode;
  readonly path?: string;

  constructor(code: ConversionErrorCode, message: string, opts?: { path?: string; cause?: unknown }) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "ConversionError";
    this.code = code;
    this.path = opts?.path;
  }
}

export interface ExtractedBlock {
  kind: "paragraph" | "heading" | "table" | "row" | "sheet" | "page" | "line";
  text: string;
  meta?: Record<string, unknown>;
}

export interface ExtractInput {
  bytes: Uint8Array;
  path: string;
  signal?: AbortSignal;
}

export interface ExtractResult {
  text: string;
  warnings: string[];
  metadata?: Record<string, unknown>;
  /** Optional structural blocks so future views can diff paragraphs/cells/pages without re-parsing. */
  blocks?: ExtractedBlock[];
}

export interface TextExtractorImpl {
  extract(input: ExtractInput): Promise<ExtractResult>;
}

export interface TextExtractor {
  id: string;
  label: string;
  masks: string[];
  /** Lazy load so the base bundle stays small. */
  load(): Promise<TextExtractorImpl>;
}

export interface ExternalConverter {
  id: string;
  command: string;
  /** Supports `%s` (source input file), `%t` (temp directory), `%o` (expected output file). */
  args: string[];
  timeoutMs: number;
  inputEncoding?: string;
  outputEncoding?: string;
}

export interface ExternalConverterRunRequest {
  converter: ExternalConverter;
  /** Input file bytes (written to a temporary file inside OS temp dir). */
  inputBytes: Uint8Array;
  /** Original filename used only for safe extension preservation. */
  inputName: string;
}

export interface ExternalConverterRunResult {
  ok: boolean;
  text?: string;
  exitCode?: number | null;
  stderr?: string;
  timedOut?: boolean;
  error?: string;
}

export const EXTRACTION_LIMITS = {
  /** Maximum compressed/raw document size accepted by built-in extractors (200 MiB). */
  maxInputBytes: 200 * 1024 * 1024,
  /** Maximum uncompressed XML entry size read from OOXML/ODF containers (64 MiB). */
  maxEntryBytes: 64 * 1024 * 1024,
  /** Maximum extracted plain text length in characters (20M chars). */
  maxOutputChars: 20_000_000,
  /** Default time budget per extraction job (30 seconds). */
  defaultTimeoutMs: 30_000,
  /** Maximum entries allowed inside an OOXML/ODF container. */
  maxArchiveEntries: 10_000,
  /** Maximum decompression ratio before refusing as zip bomb. */
  maxCompressionRatio: 100,
} as const;

/** OLE2 Compound File Binary magic (`D0 CF 11 E0 A1 B1 1A E1`), used by encrypted OOXML files. */
export function isOle2EncryptedOffice(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0xd0 &&
    bytes[1] === 0xcf &&
    bytes[2] === 0x11 &&
    bytes[3] === 0xe0 &&
    bytes[4] === 0xa1 &&
    bytes[5] === 0xb1 &&
    bytes[6] === 0x1a &&
    bytes[7] === 0xe1
  );
}

export function checkExtractionAborted(signal?: AbortSignal, path?: string): void {
  if (signal?.aborted) {
    throw new ConversionError("CANCELLED", "Document text extraction was cancelled.", { path });
  }
}

export function clampExtractedText(
  text: string,
  warnings: string[]
): string {
  if (text.length <= EXTRACTION_LIMITS.maxOutputChars) return text;
  warnings.push(
    `Extracted text exceeded ${EXTRACTION_LIMITS.maxOutputChars.toLocaleString()} character limit and was truncated.`
  );
  return text.slice(0, EXTRACTION_LIMITS.maxOutputChars);
}
