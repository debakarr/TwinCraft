import { test, expect, type Page } from "@playwright/test";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { mockDirectoryPicker } from "./helpers";

/** Build a valid gzipped `.dvgsnap` binary buffer synchronously for Playwright E2E fixtures. */
function makeSnapshotBytes(args: {
  root: string;
  includeCrc32: boolean;
  entries: Array<{
    path: string;
    kind: "file" | "dir" | "symlink";
    size?: number;
    mtimeMs?: number;
    crc32?: number;
  }>;
}): number[] {
  const header =
    JSON.stringify({
      format: "diverge-snapshot",
      version: 1,
      root: args.root,
      createdAt: "2026-05-01T12:00:00.000Z",
      provider: "browser",
      options: {
        includeCrc32: args.includeCrc32,
        followSymlinks: false,
        includeEmptyDirs: true,
      },
      tool: "diverge",
    }) + "\n";

  const entryLines = args.entries.map((e) => JSON.stringify(e) + "\n").join("");
  const sha = createHash("sha256").update(entryLines, "utf8").digest("hex");
  const footer =
    JSON.stringify({
      end: true,
      entries: args.entries.length,
      sha256: sha,
    }) + "\n";

  return [...gzipSync(Buffer.from(header + entryLines + footer, "utf8"))];
}

function crc32Of(str: string): number {
  const bytes = Buffer.from(str, "utf8");
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** Mock `window.showOpenFilePicker` with binary file payloads (e.g. `.dvgsnap` gzip bytes). */
async function mockBinaryFilePicker(
  page: Page,
  files: Array<{ name: string; bytes: number[] }>
): Promise<void> {
  await page.addInitScript((mockFiles) => {
    const queue = [...mockFiles];
    window.showOpenFilePicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("Binary file picker queue exhausted");
      const file = new File([new Uint8Array(next.bytes)], next.name, {
        type: "application/gzip",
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

/** Mock `window.showSaveFilePicker` preserving binary Blob bytes intact (unlike text-only helper). */
async function mockBinarySaveFilePicker(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as Record<string, unknown>;
    w.__savedBinary = [];
    w.showSaveFilePicker = async (opts: { suggestedName?: string }) => {
      const name = opts?.suggestedName ?? "snapshot.dvgsnap";
      let savedBytes = new Uint8Array(0);
      return {
        kind: "file",
        name,
        getFile: async () => new File([savedBytes], name, { type: "application/gzip" }),
        createWritable: async () => ({
          write: async (data: string | Blob | Uint8Array) => {
            if (typeof data === "string") {
              savedBytes = new TextEncoder().encode(data);
            } else if (data instanceof Blob) {
              savedBytes = new Uint8Array(await data.arrayBuffer());
            } else {
              savedBytes = new Uint8Array(data);
            }
          },
          close: async () => {
            (w.__savedBinary as Array<{ name: string; size: number }>).push({
              name,
              size: savedBytes.byteLength,
            });
          },
          abort: async () => {},
        }),
      };
    };
  });
}

test.describe("Folder snapshots UI workflows (#24)", () => {
  test("captures a snapshot from Home with CRC-32 and opens it against the live folder with Snapshot badge & Capture time column", async ({
    page,
  }) => {
    await mockDirectoryPicker(page, [
      {
        name: "project-a",
        files: {
          "README.md": "# Project A\n",
          "src/index.ts": "export const value = 1;\n",
        },
      },
    ]);
    await mockBinarySaveFilePicker(page);

    await page.goto("/");
    await page.getByTestId("home-new-snapshot-btn").click();

    const dialog = page.getByTestId("capture-snapshot-dialog");
    await expect(dialog).toBeVisible();

    // Pick root folder
    await dialog.locator("button[title='Browse...']").click();
    await expect(page.getByTestId("snapshot-filename-input")).toHaveValue(/project-a-.*\.dvgsnap/);

    // Enable CRC-32 & add optional label
    await page.getByTestId("snapshot-opt-crc32").check();
    await page.getByTestId("snapshot-label-input").fill("Pre-deploy baseline");

    // Capture snapshot
    await page.getByTestId("snapshot-start-capture-btn").click();
    const summary = page.getByTestId("snapshot-capture-summary");
    await expect(summary).toBeVisible({ timeout: 10000 });
    await expect(summary).toContainText("Entries: 3");

    // Open in Folder Compare directly from completion summary
    await page.getByTestId("snapshot-open-compare-btn").click();
    await expect(dialog).toBeHidden();

    // Folder Compare displays Snapshot badge, Capture time column, and disables writes
    await expect(page.getByTestId("folder-snapshot-badge")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("folder-capture-time-col-left")).toContainText("Capture time");
    await expect(page.locator("text=/Equal:\\s*2/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("button[title^='Mirror: make right identical to left']")).toBeDisabled();
  });

  test("verifies drift with CRC-32, opens Snapshot vs Live in Folder Compare, and shows 'Content not stored in snapshot' in Text Compare", async ({
    page,
  }) => {
    const fixedTime = 1_710_000_000_000;
    const snapBytes = makeSnapshotBytes({
      root: "live-app",
      includeCrc32: true,
      entries: [
        {
          path: "deleted.txt",
          kind: "file",
          size: 7,
          mtimeMs: fixedTime,
          crc32: crc32Of("removed"),
        },
        {
          path: "same.txt",
          kind: "file",
          size: 9,
          mtimeMs: fixedTime,
          crc32: crc32Of("identical"),
        },
        {
          path: "silent.txt",
          kind: "file",
          size: 4,
          mtimeMs: fixedTime,
          crc32: crc32Of("AAAA"),
        },
      ],
    });

    await mockBinaryFilePicker(page, [{ name: "baseline.dvgsnap", bytes: snapBytes }]);
    // Mock live folder with identical mtime + size on silent.txt but different content ("BBBB"),
    // deleted.txt missing, and added.txt added!
    await page.addInitScript((mtime) => {
      const files: Record<string, string> = {
        "same.txt": "identical",
        "silent.txt": "BBBB",
        "added.txt": "new file",
      };
      window.showDirectoryPicker = async () => ({
        kind: "directory",
        name: "live-app",
        entries: async function* () {
          for (const [name, content] of Object.entries(files)) {
            yield [
              name,
              {
                kind: "file",
                name,
                getFile: async () =>
                  new File([content], name, { type: "text/plain", lastModified: mtime }),
              },
            ];
          }
        },
      });
    }, fixedTime);

    await page.goto("/");
    await page.getByTestId("home-compare-snapshot-btn").click();
    const dialog = page.getByTestId("compare-snapshot-dialog");
    await expect(dialog).toBeVisible();

    // Pick snapshot file & live folder
    await dialog.locator("button[title='Browse...']").first().click();
    await expect(page.getByTestId("snapshot-header-preview")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("snapshot-header-preview")).toContainText("Includes CRC-32");

    await dialog.locator("button[title='Browse...']").nth(1).click();
    await page.getByTestId("snapshot-trust-checkbox").check();

    // Verify Snapshot reports drift and Content (CRC-32) confidence
    await page.getByTestId("snapshot-verify-btn").click();
    const result = page.getByTestId("snapshot-verify-result");
    await expect(result).toBeVisible({ timeout: 10000 });
    await expect(result).toContainText("Drift detected");
    await expect(page.getByTestId("snapshot-verify-confidence")).toContainText("Content (CRC-32)");
    await expect(result).toContainText("Added: 1");
    await expect(result).toContainText("Deleted: 1");
    await expect(result).toContainText("Modified: 1");
    await expect(page.getByTestId("snapshot-verify-diff-list")).toContainText("silent.txt");

    // Open in Folder Compare
    await page.getByTestId("snapshot-open-folder-compare-btn").click();
    await expect(page.getByTestId("folder-snapshot-badge")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Different:\\s*1/")).toBeVisible();
    await expect(page.locator("text=/Left only:\\s*1/")).toBeVisible();
    await expect(page.locator("text=/Right only:\\s*1/")).toBeVisible();

    // Double-click silent.txt -> Text Compare shows "Content not stored in snapshot" cleanly
    await page.locator('[data-row="silent.txt"][data-side="left"]').dblclick();
    await expect(page.locator("text=/Content not stored in snapshot/i").first()).toBeVisible({
      timeout: 10000,
    });
  });

  test("rejects malformed/corrupt snapshots safely with a clear error message", async ({ page }) => {
    const invalidBytes = [...Buffer.from("not-a-gzip-snapshot", "utf8")];
    await mockBinaryFilePicker(page, [{ name: "broken.dvgsnap", bytes: invalidBytes }]);

    await page.goto("/");
    await page.getByTestId("home-compare-snapshot-btn").click();
    const dialog = page.getByTestId("compare-snapshot-dialog");
    await expect(dialog).toBeVisible();

    await dialog.locator("button[title='Browse...']").first().click();
    await expect(page.getByTestId("snapshot-compare-error")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("snapshot-compare-error")).toContainText(/GZIP/i);
    await expect(page.getByTestId("snapshot-open-folder-compare-btn")).toBeDisabled();
  });
});
