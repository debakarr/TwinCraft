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
  files: Record<string, string>;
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
      function buildTree(paths: Record<string, string>) {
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
              new File([content], fileName, { type: "text/plain" }),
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
 * Read a fixture file from the tests/fixtures directory via Node's fs.
 * This is used in the test files to load fixture content for mocking.
 */
export function loadFixture(_filename: string): string {
  // This function is a placeholder — tests should use fs.readFileSync
  // or import the fixture content directly. Provided for documentation.
  return "";
}
