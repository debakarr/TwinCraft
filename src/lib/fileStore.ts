export type StoredFileEntry =
  | { kind: "file"; file: File }
  | { kind: "dir"; handle: FileSystemDirectoryHandle; files: Map<string, File> };

const store = new Map<string, StoredFileEntry>();
let counter = 0;

export function storeFile(file: File): string {
  const key = `file://${file.name}`;
  store.set(key, { kind: "file", file });
  return key;
}

export function storeDirectory(
  handle: FileSystemDirectoryHandle,
  files: Map<string, File>
): string {
  const key = `dir://${handle.name}`;
  store.set(key, { kind: "dir", handle, files });
  return key;
}

export function getStoredEntry(key: string): StoredFileEntry | undefined {
  return store.get(key);
}

export function getStoredFile(key: string): File | undefined {
  const entry = store.get(key);
  if (entry && entry.kind === "file") return entry.file;
  return undefined;
}

export function getStoredDirFiles(key: string): Map<string, File> | undefined {
  const entry = store.get(key);
  if (entry && entry.kind === "dir") return entry.files;
  return undefined;
}

export function isStoredKey(key: string): boolean {
  return key.startsWith("file://") || key.startsWith("dir://");
}

export function displayName(key: string): string {
  if (key.startsWith("file://")) return key.slice(7);
  if (key.startsWith("dir://")) return key.slice(7);
  return key;
}

export function nextTempKey(): string {
  counter += 1;
  return `temp://${counter}`;
}

export function storeTempFile(file: File): string {
  const key = nextTempKey();
  store.set(key, { kind: "file", file });
  return key;
}
