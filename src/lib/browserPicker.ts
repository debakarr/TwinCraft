import { storeFile, storeDirectory } from "./fileStore";

export async function browserPickFile(title: string): Promise<string | null> {
  if ("showOpenFilePicker" in window) {
    try {
      const [handle] = await (window as unknown as { showOpenFilePicker: (opts: object) => Promise<FileSystemFileHandle[]> }).showOpenFilePicker({
        title,
        multiple: false,
      });
      const file = await handle.getFile();
      return storeFile(file);
    } catch {
      return null;
    }
  }
  return inputPickFile(false);
}

export async function browserPickFolder(title: string): Promise<string | null> {
  if ("showDirectoryPicker" in window) {
    try {
      const handle = await (window as unknown as { showDirectoryPicker: (opts: object) => Promise<FileSystemDirectoryHandle> }).showDirectoryPicker({
        title,
        mode: "read",
      });
      const files = await collectDirFiles(handle);
      return storeDirectory(handle, files);
    } catch {
      return null;
    }
  }
  return inputPickFolder();
}

export async function browserPickSaveFile(
  title: string,
  defaultName: string
): Promise<string | null> {
  if ("showSaveFilePicker" in window) {
    try {
      const handle = await (window as unknown as { showSaveFilePicker: (opts: object) => Promise<FileSystemFileHandle> }).showSaveFilePicker({
        title,
        suggestedName: defaultName,
      });
      return `save://${handle.name}`;
    } catch {
      return null;
    }
  }
  return `save://${defaultName}`;
}

async function collectDirFiles(
  handle: FileSystemDirectoryHandle,
  prefix = ""
): Promise<Map<string, File>> {
  const files = new Map<string, File>();
  for await (const [name, childHandle] of handle.entries()) {
    const path = prefix ? `${prefix}/${name}` : name;
    if (childHandle.kind === "file") {
      const file = await (childHandle as FileSystemFileHandle).getFile();
      files.set(path, file);
    } else if (childHandle.kind === "directory") {
      const subFiles = await collectDirFiles(
        childHandle as FileSystemDirectoryHandle,
        path
      );
      for (const [k, v] of subFiles) files.set(k, v);
    }
  }
  return files;
}

function inputPickFile(multiple: boolean): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = multiple;
    input.style.position = "fixed";
    input.style.top = "-9999px";
    input.onchange = () => {
      const file = input.files?.[0];
      if (file) {
        resolve(storeFile(file));
      } else {
        resolve(null);
      }
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}

function inputPickFolder(): Promise<string | null> {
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
        for (let i = 0; i < fileList.length; i++) {
          const f = fileList[i];
          const rel = (f as unknown as { webkitRelativePath: string }).webkitRelativePath;
          const parts = rel.split("/");
          parts.shift();
          files.set(parts.join("/"), f);
        }
        const dirName = (fileList[0] as unknown as { webkitRelativePath: string })
          .webkitRelativePath
          .split("/")[0];
        const fakeHandle = { name: dirName } as FileSystemDirectoryHandle;
        resolve(storeDirectory(fakeHandle, files));
      } else {
        resolve(null);
      }
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}
