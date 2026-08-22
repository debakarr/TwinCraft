export type StoredEntry =
  | {
      kind: "file";
      name: string;
      file: File;
      handle?: FileSystemFileHandle;
    }
  | {
      kind: "dir";
      name: string;
      files: Map<string, File>;
      handle?: FileSystemDirectoryHandle;
    };

const store = new Map<string, StoredEntry>();
let counter = 0;

export function storeFile(file: File, handle?: FileSystemFileHandle): string {
  counter += 1;
  const key = `mem://f${counter}/${file.name}`;
  store.set(key, { kind: "file", name: file.name, file, handle });
  return key;
}

export function storeDirectory(
  name: string,
  files: Map<string, File>,
  handle?: FileSystemDirectoryHandle
): string {
  counter += 1;
  const key = `mem://d${counter}/${name}`;
  store.set(key, { kind: "dir", name, files, handle });
  return key;
}

export function getStoredEntry(key: string): StoredEntry | undefined {
  return store.get(key);
}

export function isStoredKey(key: string): boolean {
  return typeof key === "string" && key.startsWith("mem://");
}

export function getStoredFile(key: string): File | undefined {
  const e = store.get(key);
  return e?.kind === "file" ? e.file : undefined;
}

export function getDirFile(dirKey: string, relPath: string): File | undefined {
  const e = store.get(dirKey);
  if (!e || e.kind !== "dir") return undefined;
  const direct = e.files.get(relPath);
  if (direct) return direct;
  const lower = relPath.toLowerCase();
  for (const [k, f] of e.files) if (k.toLowerCase() === lower) return f;
  return undefined;
}

export function displayName(key: string): string {
  if (key.startsWith("mem://")) {
    const idx = key.indexOf("/", 6);
    return idx >= 0 ? key.slice(idx + 1) : key;
  }
  return key;
}
