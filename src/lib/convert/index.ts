export {
  ConversionError,
  EXTRACTION_LIMITS,
  checkExtractionAborted,
  clampExtractedText,
  isOle2EncryptedOffice,
  type ConversionErrorCode,
  type ExternalConverter,
  type ExternalConverterRunRequest,
  type ExternalConverterRunResult,
  type ExtractInput,
  type ExtractResult,
  type ExtractedBlock,
  type TextExtractor,
  type TextExtractorImpl,
} from "./types";

export {
  BUILTIN_EXTRACTORS,
  ExtractionCache,
  clearExtractionCache,
  defaultExtractionCache,
  extractDocumentBytes,
  findExtractorForPath,
  getExtractor,
  listExtractors,
  registerExtractor,
  resetExtractors,
  unregisterExtractor,
  type CachedExtractionResult,
  type RunExtractorOptions,
} from "./registry";

export {
  buildConverterArgs,
  isExternalConverterAvailable,
  runExternalConverter,
} from "./external";

export { decodeXmlEntities, parseXmlSafe, xmlLocalName, type XmlEventHandlers } from "./xml";
