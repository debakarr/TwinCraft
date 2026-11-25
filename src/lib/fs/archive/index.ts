/**
 * Public barrel export for the archive filesystem provider (`@/lib/fs/archive`, issue #16).
 */
export * from "./types";
export * from "./paths";
export * from "./codec";
export * from "./byteSource";
export { ZipArchiveReader, type ZipCentralDirRecord } from "./zipReader";
export { TarArchiveReader } from "./tarReader";
export { GzipArchiveReader } from "./gzipReader";
export {
  createZipBytes,
  updateZipArchive,
  type CreateZipOptions,
  type UpdateZipOptions,
  type ZipUpdateMutations,
  type ZipWriteEntry,
} from "./zipWriter";
export {
  ArchiveSchemeProvider,
  BoundArchiveProvider,
  createArchiveProvider,
  invalidateArchiveCache,
  openArchiveReader,
  registerArchiveProviders,
} from "./provider";
export {
  ArchiveConflictError,
  compressToZip,
  extractArchiveEntries,
  isArchiveConflictError,
  type CompressSource,
  type CompressToZipOptions,
  type CompressToZipResult,
  type ExtractArchiveOptions,
  type ExtractArchiveResult,
  type ExtractConflictPolicy,
} from "./operations";
