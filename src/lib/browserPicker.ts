import {
  getStoredEntry,
  replaceStoredDirFiles,
  replaceStoredFile,
} from "./fileStore";
import {
  browserFsProvider,
  desktopFsProvider,
  inputSnapshotProvider,
  invalidateArchiveCache,
  isArchivePath,
  unwrapArchiveBackingPath,
  type FsPath,
} from "./fs";

export async function browserPickFile(title: string): Promise<FsPath | null> {
  if ("showOpenFilePicker" in window) {
    try {
      const [handle] = await (
        window as unknown as {
          showOpenFilePicker: (opts: object) => Promise<FileSystemFileHandle[]>;
        }
      ).showOpenFilePicker({ title, multiple: false });
      const file = await handle.getFile();
      return browserFsProvider.registerFile(handle, { file });
    } catch {
      return null;
    }
  }
  return inputPickFile();
}

export async function browserPickFolder(title: string): Promise<FsPath | null> {
  if ("showDirectoryPicker" in window) {
    try {
      const handle = await (
        window as unknown as {
          showDirectoryPicker: (opts: object) => Promise<FileSystemDirectoryHandle>;
        }
        // Ask for readwrite up front so copy/sync/delete work without a
        // second prompt. Some browsers still only grant read here (and
        // grants never survive a reload), so BrowserFsProvider re-requests write
        // access at write time via ensureWriteAccess.
      ).showDirectoryPicker({ title, mode: "readwrite" });
      return browserFsProvider.registerDirectory(handle);
    } catch {
      return null;
    }
  }
  return inputPickFolder();
}

async function collectDirFiles(
  handle: FileSystemDirectoryHandle,
  prefix: string,
  files: Map<string, File>
): Promise<void> {
  for await (const [name, childHandle] of handle.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (childHandle.kind === "file") {
      const file = await (childHandle as FileSystemFileHandle).getFile();
      files.set(path, file);
    } else if (childHandle.kind === "directory") {
      await collectDirFiles(childHandle as FileSystemDirectoryHandle, path, files);
    }
  }
}

function inputPickFile(): Promise<FsPath | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.style.position = "fixed";
    input.style.top = "-9999px";
    input.onchange = () => {
      const file = input.files?.[0];
      resolve(file ? inputSnapshotProvider.registerFile(file) : null);
      input.remove();
    };
    // Without this the promise never settles when the dialog is dismissed.
    input.addEventListener("cancel", () => {
      resolve(null);
      input.remove();
    });
    document.body.appendChild(input);
    input.click();
  });
}

function inputPickFolder(): Promise<FsPath | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    (input as unknown as { webkitdirectory: boolean }).webkitdirectory = true;
    input.style.position = "fixed";
    input.style.top = "-9999px";
    input.onchange = () => {
      const fileList = input.files;
      if (fileList && fileList.length > 0) {
        const files = new Map<string, File>();
        let dirName = "";
        for (let i = 0; i < fileList.length; i++) {
          const f = fileList[i];
          const rel = (f as unknown as { webkitRelativePath: string }).webkitRelativePath;
          const parts = rel.split("/");
          dirName = parts[0];
          parts.shift();
          files.set(parts.join("/"), f);
        }
        resolve(inputSnapshotProvider.registerDirectory(dirName || "folder", files));
      } else {
        resolve(null);
      }
      input.remove();
    };
    input.addEventListener("cancel", () => {
      resolve(null);
      input.remove();
    });
    document.body.appendChild(input);
    input.click();
  });
}

interface ReadPermissionHandle {
  queryPermission?: (d: { mode: "read" }) => Promise<string>;
  requestPermission?: (d: { mode: "read" }) => Promise<string>;
}

async function ensureReadAccess(handle: FileSystemHandle): Promise<boolean> {
  const h = handle as unknown as ReadPermissionHandle;
  if (typeof h.queryPermission !== "function") return true;
  try {
    if ((await h.queryPermission({ mode: "read" })) === "granted") return true;
    // Needs a user gesture — the Refresh click that triggers this counts.
    return (await h.requestPermission?.({ mode: "read" })) === "granted";
  } catch {
    return false;
  }
}

/**
 * Re-read a picked file/folder from disk through its provider handle, so
 * Refresh reflects edits made outside the app. Read-only `<input>` snapshots
 * are left unchanged.
 *
 * Resolves true when the backing provider was refreshed.
 */
export async function reloadFromDisk(key: FsPath): Promise<boolean> {
  if (isArchivePath(key)) {
    const backing = unwrapArchiveBackingPath(key);
    invalidateArchiveCache(backing);
    return reloadFromDisk(backing);
  }
  if (key.startsWith("browser://")) {
    return browserFsProvider.reload(key);
  }
  if (key.startsWith("desktop://")) {
    return desktopFsProvider.isAlive(key);
  }
  if (key.startsWith("input://")) {
    return false;
  }
  // Legacy mem:// shim fallback.
  const entry = getStoredEntry(key);
  if (!entry?.handle || !(await ensureReadAccess(entry.handle))) return false;
  try {
    if (entry.kind === "file") {
      replaceStoredFile(key, await entry.handle.getFile());
    } else {
      const files = new Map<string, File>();
      await collectDirFiles(entry.handle, "", files);
      replaceStoredDirFiles(key, files);
    }
    return true;
  } catch {
    // Moved/deleted on disk, or a mock handle: keep the last snapshot.
    return false;
  }
}
