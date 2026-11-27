import { test, expect, type Page } from "@playwright/test";

interface WritableMockDir {
  name: string;
  files: Record<string, { content: string; mtimeMs?: number }>;
}

async function mockSyncDirectoryPicker(page: Page, dirs: WritableMockDir[]): Promise<void> {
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
      for (const [fullPath, info] of Object.entries(next.files)) {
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
          data: enc(info.content),
          lastModified: info.mtimeMs ?? 1_700_000_000_000,
        });
      }
      return makeDirHandle(root, next.name);
    };
  }, dirs);
}

test.describe("Sync workspace with per-item operations and preview (#22)", () => {
  test("previews actions, navigates & overrides conflicts, dry-runs, executes with delete confirm, and undoes", async ({
    page,
  }) => {
    await mockSyncDirectoryPicker(page, [
      {
        name: "left-sync",
        files: {
          "same.txt": { content: "identical", mtimeMs: 1_700_000_000_000 },
          "conflict.txt": { content: "left-conflict", mtimeMs: 1_700_000_000_000 },
          "only-left.txt": { content: "from-left", mtimeMs: 1_700_000_000_000 },
        },
      },
      {
        name: "right-sync",
        files: {
          "same.txt": { content: "identical", mtimeMs: 1_700_000_000_000 },
          "conflict.txt": { content: "right-conflict", mtimeMs: 1_700_000_000_000 },
          "only-right.txt": { content: "from-right", mtimeMs: 1_700_000_000_000 },
        },
      },
    ]);

    await page.goto("/");
    // Open dedicated Folder Sync workspace from Home
    await page.getByTestId("home-folder-sync-btn").click();
    await expect(page.locator('[data-view-kind="sync"]')).toBeVisible({ timeout: 10000 });

    // Pick Left and Right folders
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();

    // Preview populates with Update Right default preset:
    // - same.txt -> leave
    // - conflict.txt -> leave + conflict
    // - only-left.txt -> copy-lr
    // - only-right.txt -> leave
    await expect(page.getByTestId("sync-counts-header")).toContainText("Copy 1", { timeout: 10000 });
    await expect(page.getByTestId("sync-counts-header")).toContainText("Conflicts 1");
    await expect(page.getByTestId("sync-row-conflict.txt")).toHaveAttribute(
      "data-sync-conflict",
      "true"
    );

    // Navigate conflict with Next conflict button
    await page.locator("button[title='Next conflict']").click();
    await expect(page.getByTestId("sync-row-conflict.txt")).toHaveAttribute("aria-selected", "true");

    // Override conflict.txt to copy-lr -> conflict resolved, copy count becomes 2
    await page.getByTestId("sync-action-select-conflict.txt").selectOption("copy-lr");
    await expect(page.getByTestId("sync-override-badge-conflict.txt")).toBeVisible();
    await expect(page.getByTestId("sync-counts-header")).toContainText("Copy 2");
    await expect(page.getByTestId("sync-counts-header")).toContainText("Conflicts 0");

    // Reset conflict.txt to preset and verify conflict returns
    await page.getByTestId("sync-reset-item-conflict.txt").click();
    await expect(page.getByTestId("sync-counts-header")).toContainText("Conflicts 1");

    // Re-override only-right.txt to delete-right
    await page.getByTestId("sync-action-select-only-right.txt").selectOption("delete-right");
    await expect(page.getByTestId("sync-counts-header")).toContainText("Delete 1");

    // Run Dry Run -> opens summary without mutating files
    await page.getByTestId("sync-dry-run-btn").click();
    await expect(page.getByTestId("sync-report-panel")).toContainText("Dry Run Summary", {
      timeout: 10000,
    });
    await expect(page.getByTestId("sync-row-only-right.txt")).toBeVisible();

    // Switch to Mirror Right preset and execute with confirmation modal listing delete path
    await page.getByTestId("sync-preset-select").selectOption("mirror-right");
    await expect(page.getByTestId("sync-counts-header")).toContainText("Copy 2");
    await expect(page.getByTestId("sync-counts-header")).toContainText("Delete 1");

    await page.getByTestId("sync-run-btn").click();
    const confirmDialog = page.getByTestId("sync-confirm-dialog");
    await expect(confirmDialog).toBeVisible();
    await expect(page.getByTestId("sync-confirm-delete-list")).toContainText("only-right.txt");
    await page.getByTestId("sync-confirm-submit").click();

    await expect(confirmDialog).toHaveCount(0);
    await expect(page.getByTestId("sync-report-panel")).toContainText("Sync Summary", {
      timeout: 10000,
    });
    await expect(page.getByTestId("sync-report-panel")).toContainText("Copied 2");
    await expect(page.getByTestId("sync-report-panel")).toContainText("Deleted 1");

    // After sync, tree reflects equal files and no only-right.txt
    await expect(page.getByTestId("sync-row-only-right.txt")).toHaveCount(0);

    // Undo Sync restores only-right.txt cleanly!
    await page.getByTestId("sync-undo-btn").click();
    await expect(page.getByTestId("sync-row-only-right.txt")).toBeVisible({ timeout: 10000 });
  });

  test("launches Sync workspace from Folder Compare toolbar with folders prefilled", async ({
    page,
  }) => {
    await mockSyncDirectoryPicker(page, [
      { name: "fc-left", files: { "a.txt": { content: "1" } } },
      { name: "fc-right", files: { "b.txt": { content: "2" } } },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    await page.getByTestId("folder-open-sync-btn").click();
    await expect(page.locator('[data-view-kind="sync"]')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("sync-row-a.txt")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("sync-row-b.txt")).toBeVisible();
  });
});
