import type { Page } from "@playwright/test";

/**
 * A mock file to be returned by the mocked showOpenFilePicker.
 */
export interface MockFile {
  name: string;
  content: string;
  type?: string;
}

/**
 * A mock directory to be returned by the mocked showDirectoryPicker.
 * `files` maps relative paths (e.g. "subdir/file.txt") to file content.
 */
export interface MockDir {
  name: string;
  files: Record<string, string | number[]>;
}

/**
 * Mock `window.showOpenFilePicker` with a queue of mock files.
 * Each call to the picker shifts the next file from the queue.
 * Must be called BEFORE page.goto() so the mock is installed before the app loads.
 *
 * @example
 * await mockFilePicker(page, [
 *   { name: "left.txt", content: "hello" },
 *   { name: "right.txt", content: "world" },
 * ]);
 */
export async function mockFilePicker(page: Page, files: MockFile[]): Promise<void> {
  await page.addInitScript((mockFiles) => {
    const queue = [...mockFiles];
    // Override the native showOpenFilePicker with our mock
    window.showOpenFilePicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("File picker queue exhausted");
      const file = new File([next.content], next.name, {
        type: next.type ?? "text/plain",
      });
      return [
        {
          kind: "file",
          name: next.name,
          getFile: async () => file,
          createWritable: async () => {
            throw new Error("createWritable not implemented in mock");
          },
        },
      ];
    };
  }, files);
}

/**
 * Mock `window.showDirectoryPicker` with a queue of mock directories.
 * Each call shifts the next directory from the queue.
 * Must be called BEFORE page.goto().
 *
 * Supports nested directories via "/" separated paths in the files map.
 */
export async function mockDirectoryPicker(
  page: Page,
  dirs: MockDir[]
): Promise<void> {
  await page.addInitScript((mockDirs) => {
    const queue = [...mockDirs];
    window.showDirectoryPicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("Directory picker queue exhausted");

      // Build a tree from flat "path/to/file" -> content entries
      function buildTree(paths: Record<string, string | number[]>) {
        const rootEntries: Array<[string, MockEntry]> = [];
        const dirMap = new Map<string, Array<[string, MockEntry]>>();

        for (const [fullPath, content] of Object.entries(paths)) {
          const parts = fullPath.split("/");
          const fileName = parts.pop()!;
          // Create file entry at the leaf
          const fileEntry: MockEntry = {
            kind: "file",
            name: fileName,
            getFile: async () =>
              Array.isArray(content)
                ? new File([new Uint8Array(content)], fileName, { type: "application/octet-stream" })
                : new File([content], fileName, { type: "text/plain" }),
          };

          if (parts.length === 0) {
            rootEntries.push([fileName, fileEntry]);
          } else {
            // Create directory chain
            let currentPath = "";
            let currentChildren = rootEntries;
            for (let i = 0; i < parts.length; i++) {
              const dirName = parts[i];
              const dirPath = currentPath
                ? `${currentPath}/${dirName}`
                : dirName;
              if (!dirMap.has(dirPath)) {
                const dirChildren: Array<[string, MockEntry]> = [];
                const dirEntry: MockEntry = {
                  kind: "directory",
                  name: dirName,
                  entries: async function* () {
                    for (const entry of dirChildren) yield entry;
                  },
                };
                dirMap.set(dirPath, dirChildren);
                currentChildren.push([dirName, dirEntry]);
              }
              currentChildren = dirMap.get(dirPath)!;
              currentPath = dirPath;
            }
            currentChildren.push([fileName, fileEntry]);
          }
        }
        return rootEntries;
      }

      const rootEntries = buildTree(next.files);

      return {
        kind: "directory",
        name: next.name,
        entries: async function* () {
          for (const entry of rootEntries) yield entry;
        },
      };
    };
  }, dirs);
}

// Internal type for the mock entries (not exported, used only in addInitScript)
interface MockEntry {
  kind: "file" | "directory";
  name: string;
  getFile?: () => Promise<File>;
  entries?: () => AsyncIterableIterator<[string, MockEntry]>;
}

/**
 * Mock `window.showSaveFilePicker`. Headless Chromium rejects the real one
 * with AbortError — the same thing a user's Cancel produces — so tests
 * must choose the behaviour explicitly:
 *
 * - "save": resolve with a handle whose writes are captured (see `getSaved`)
 * - "cancel": reject with AbortError, like dismissing the dialog
 * - "unsupported": remove the API (Firefox/Safari), forcing the download fallback
 *
 * Must be called BEFORE page.goto().
 */
export async function mockSaveFilePicker(
  page: Page,
  mode: "save" | "cancel" | "unsupported"
): Promise<void> {
  await page.addInitScript((m) => {
    const w = window as unknown as Record<string, unknown>;
    w.__saved = [];
    if (m === "unsupported") {
      delete w.showSaveFilePicker;
      return;
    }
    w.showSaveFilePicker = async (opts: { suggestedName?: string }) => {
      if (m === "cancel") throw new DOMException("The user aborted a request.", "AbortError");
      const name = opts?.suggestedName ?? "untitled.txt";
      let content = "";
      return {
        kind: "file",
        name,
        getFile: async () => new File([content], name, { type: "text/plain" }),
        createWritable: async () => ({
          write: async (data: string | Blob) => {
            content = typeof data === "string" ? data : await data.text();
          },
          close: async () => {
            (w.__saved as Array<{ name: string; content: string }>).push({ name, content });
          },
          abort: async () => {},
        }),
      };
    };
  }, mode);
}

/** Files written through the "save" mock of `mockSaveFilePicker`, in order. */
export async function getSaved(page: Page): Promise<Array<{ name: string; content: string }>> {
  return page.evaluate(() => (window as unknown as { __saved: Array<{ name: string; content: string }> }).__saved);
}
