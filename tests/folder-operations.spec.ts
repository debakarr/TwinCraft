import { test, expect, type Page } from "@playwright/test";

interface WritableMockDir {
  name: string;
  files: Record<string, string>;
}

/**
 * Install a fully writable in-memory `window.showDirectoryPicker` mock so
 * folder mutations (rename, mkdir, copy, delete-to-trash, undo) persist across
 * provider calls within the page.
 */
async function mockWritableDirectoryPicker(page: Page, dirs: WritableMockDir[]): Promise<void> {
  await page.addInitScript((mockDirs) => {
    type Node =
      | { kind: "file"; data: Uint8Array; lastModified: number }
      | { kind: "directory"; children: Map<string, Node> };

    const enc = (s: string) => new TextEncoder().encode(s);

    function makeFileHandle(node: Extract<Node, { kind: "file" }>, name: string) {
      return {
        kind: "file" as const,
        name,
        async queryPermission() {
          return "granted";
        },
        async requestPermission() {
          return "granted";
        },
        async getFile() {
          const copy = new Uint8Array(node.data.byteLength);
          copy.set(node.data);
          const f = new File([copy], name, { type: "text/plain" });
          Object.defineProperty(f, "lastModified", { value: node.lastModified });
          return f;
        },
        async createWritable() {
          const chunks: Uint8Array[] = [];
          let aborted = false;
          return {
            async write(chunk: Uint8Array | Blob | string) {
              if (chunk instanceof Uint8Array) chunks.push(chunk.slice());
              else if (typeof chunk === "string") chunks.push(enc(chunk));
              else chunks.push(new Uint8Array(await chunk.arrayBuffer()));
            },
            async close() {
              if (aborted) return;
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const merged = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                merged.set(c, off);
                off += c.byteLength;
              }
              node.data = merged;
              node.lastModified = Date.now();
            },
            async abort() {
              aborted = true;
            },
          };
        },
      };
    }

    function makeDirHandle(node: Extract<Node, { kind: "directory" }>, name: string) {
      return {
        kind: "directory" as const,
        name,
        async queryPermission() {
          return "granted";
        },
        async requestPermission() {
          return "granted";
        },
        async *entries() {
          for (const [childName, child] of node.children) {
            if (child.kind === "directory") {
              yield [childName, makeDirHandle(child, childName)];
            } else {
              yield [childName, makeFileHandle(child, childName)];
            }
          }
        },
        async getDirectoryHandle(childName: string, opts?: { create?: boolean }) {
          let existing = node.children.get(childName);
          if (!existing && opts?.create) {
            existing = { kind: "directory", children: new Map() };
            node.children.set(childName, existing);
          }
          if (!existing) throw new DOMException(childName, "NotFoundError");
          if (existing.kind !== "directory") throw new DOMException("Not dir", "TypeMismatchError");
          return makeDirHandle(existing, childName);
        },
        async getFileHandle(childName: string, opts?: { create?: boolean }) {
          let existing = node.children.get(childName);
          if (!existing && opts?.create) {
            existing = { kind: "file", data: new Uint8Array(0), lastModified: Date.now() };
            node.children.set(childName, existing);
          }
          if (!existing) throw new DOMException(childName, "NotFoundError");
          if (existing.kind !== "file") throw new DOMException("Is dir", "TypeMismatchError");
          return makeFileHandle(existing, childName);
        },
        async removeEntry(childName: string, opts?: { recursive?: boolean }) {
          const existing = node.children.get(childName);
          if (!existing) throw new DOMException(childName, "NotFoundError");
          if (existing.kind === "directory" && existing.children.size > 0 && !opts?.recursive) {
            throw new DOMException("Not empty", "InvalidModificationError");
          }
          node.children.delete(childName);
        },
      };
    }

    const queue = [...mockDirs];
    (window as unknown as Record<string, unknown>).showDirectoryPicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("Directory picker queue exhausted");
      const root: Extract<Node, { kind: "directory" }> = {
        kind: "directory",
        children: new Map(),
      };
      for (const [fullPath, content] of Object.entries(next.files)) {
        const parts = fullPath.split("/");
        const fileName = parts.pop()!;
        let cur = root;
        for (const p of parts) {
          let nextDir = cur.children.get(p);
          if (!nextDir || nextDir.kind !== "directory") {
            nextDir = { kind: "directory", children: new Map() };
            cur.children.set(p, nextDir);
          }
          cur = nextDir;
        }
        cur.children.set(fileName, {
          kind: "file",
          data: enc(content),
          lastModified: 1_700_000_000_000,
        });
      }
      return makeDirHandle(root, next.name);
    };
  }, dirs);
}

async function openWritableFolderCompare(
  page: Page,
  left: Record<string, string>,
  right: Record<string, string>
) {
  await mockWritableDirectoryPicker(page, [
    { name: "left-ops", files: left },
    { name: "right-ops", files: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });
}

test.describe("Folder operations & undo journal (#20)", () => {
  test("renames via F2 inline, deletes to trash with counts, and undoes cleanly", async ({ page }) => {
    await openWritableFolderCompare(
      page,
      { "alpha.txt": "left-alpha", "shared.txt": "same" },
      { "shared.txt": "same" }
    );

    // Select alpha.txt and press F2 to rename inline
    const alphaRow = page.locator('[data-row="alpha.txt"][data-side="left"]');
    await alphaRow.click();
    await page.locator('[data-testid="folder-scroll-left"]').focus();
    await page.keyboard.press("F2");

    const renameInput = page.getByTestId("folder-inline-rename-input");
    await expect(renameInput).toBeVisible();
    await renameInput.fill("renamed.txt");
    await renameInput.press("Enter");

    // In-place tree update shows renamed.txt without a full rescan
    await expect(page.locator('[data-row="renamed.txt"][data-side="left"]')).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-row="alpha.txt"][data-side="left"]')).toHaveCount(0);

    // Undo button shows 1 undoable batch
    await expect(page.getByTestId("folder-undo-count")).toHaveText("1");

    // Delete renamed.txt via Delete key -> opens safe delete dialog with counts/bytes
    await page.locator('[data-row="renamed.txt"][data-side="left"]').click();
    await page.locator('[data-testid="folder-scroll-left"]').focus();
    await page.keyboard.press("Delete");

    const delDialog = page.getByTestId("folder-delete-dialog");
    await expect(delDialog).toBeVisible();
    await expect(page.getByTestId("folder-delete-totals")).toContainText("Files: 1");
    await expect(page.getByTestId("delete-mode-trash")).toBeChecked();
    await page.getByTestId("delete-confirm-button").click();

    await expect(delDialog).toHaveCount(0);
    await expect(page.locator('[data-row="renamed.txt"][data-side="left"]')).toHaveCount(0);
    await expect(page.getByTestId("folder-undo-count")).toHaveText("2");

    // Click Undo -> restores renamed.txt from reversible trash!
    await page.getByTestId("folder-undo-button").click();
    await expect(page.locator('[data-row="renamed.txt"][data-side="left"]')).toBeVisible({ timeout: 5000 });

    // Undo again -> renames back to alpha.txt!
    await page.getByTestId("folder-undo-button").click();
    await expect(page.locator('[data-row="alpha.txt"][data-side="left"]')).toBeVisible({ timeout: 5000 });
  });

  test("creates a new folder inline, handles copy overwrite conflict dialog, and supports Mark Ignored", async ({
    page,
  }) => {
    await openWritableFolderCompare(
      page,
      { "conflict.txt": "left-version-newer", "keep.txt": "same" },
      { "conflict.txt": "right-old", "keep.txt": "same" }
    );

    // 1. Create a new folder inline via toolbar button
    await page.locator('button[title="New folder"]').click();
    const mkdirInput = page.getByTestId("folder-inline-mkdir-input");
    await expect(mkdirInput).toBeVisible();
    await mkdirInput.fill("fresh-dir");
    await mkdirInput.press("Enter");
    await expect(page.locator('[data-row="fresh-dir"][data-side="left"]')).toBeVisible({ timeout: 5000 });

    // 2. Copy conflict.txt left -> right triggers the batch conflict dialog (never silent overwrite)
    await page.locator('[data-row="conflict.txt"][data-side="left"]').click();
    await page.locator('button[title="Copy selected to right"]').click();
    const conflictDialog = page.getByTestId("folder-conflict-dialog");
    await expect(conflictDialog).toBeVisible();
    await expect(page.getByTestId("conflict-row-conflict.txt")).toBeVisible();

    // Choose Replace all & Continue
    await page.getByTestId("conflict-policy-replace").click();
    await page.getByTestId("conflict-confirm-button").click();
    await expect(conflictDialog).toHaveCount(0);
    await expect(page.getByTestId("folder-ops-summary")).toContainText("1 completed");

    // 3. Mark Ignored (session) hides keep.txt by default and reveals it with "ignored (session)" badge
    await page.locator('[data-row="keep.txt"][data-side="left"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Mark Ignored (Session)" }).click();
    await expect(page.locator('[data-row="keep.txt"][data-side="left"]')).toHaveCount(0);

    const showIgnoredBtn = page.getByTestId("folder-show-ignored-toggle");
    await expect(showIgnoredBtn).toBeVisible();
    await showIgnoredBtn.click();
    await expect(page.locator('[data-row="keep.txt"][data-side="left"]')).toBeVisible();
    await expect(page.getByTestId("folder-session-ignored-badge-keep.txt").first()).toContainText("ignored (session)");

    // 4. Open Log & History bottom panel and verify History tab lists our recorded batches
    await page.getByTestId("folder-log-button").click();
    await page.getByRole("tab", { name: /History/ }).click();
    await expect(page.getByTestId("folder-undo-history-panel")).toBeVisible();
    await expect(page.getByTestId("folder-undo-history-panel")).toContainText("New folder");
  });

  test("requires typed DELETE confirmation for permanent folder delete", async ({ page }) => {
    await openWritableFolderCompare(
      page,
      { "nested/inside.txt": "data" },
      {}
    );

    await page.locator('[data-row="nested"][data-side="left"]').click();
    await page.locator('[data-testid="folder-scroll-left"]').focus();
    await page.keyboard.press("Delete");

    await expect(page.getByTestId("folder-delete-dialog")).toBeVisible();
    await expect(page.getByTestId("folder-delete-totals")).toContainText("Folders: 1");

    // Switch to permanent delete -> confirm button disabled until DELETE is typed
    await page.getByTestId("delete-mode-permanent").click();
    const confirmBtn = page.getByTestId("delete-confirm-button");
    await expect(confirmBtn).toBeDisabled();

    await page.getByTestId("delete-typed-confirm").fill("DELETE");
    await expect(confirmBtn).toBeEnabled();
    await confirmBtn.click();

    await expect(page.locator('[data-row="nested"][data-side="left"]')).toHaveCount(0);
  });
});
