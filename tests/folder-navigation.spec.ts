import { test, expect, type Page } from "@playwright/test";

const MOD = process.platform === "darwin" ? "Meta" : "Control";

interface WritableMockDir {
  name: string;
  files: Record<string, string>;
}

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
    { name: "left-nav", files: left },
    { name: "right-nav", files: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator("text=/Equal:|Different:|Left only:/").first()).toBeVisible({ timeout: 10000 });
}

test.describe("Folder navigation and multi-selection (#36)", () => {
  test("supports Shift+click range, Mod+click toggle, Mod+A, Escape, status bar, gutter, and ARIA roving tabindex", async ({
    page,
  }) => {
    await openWritableFolderCompare(
      page,
      {
        "a.txt": "same",
        "b.txt": "left-b",
        "c.txt": "left-c",
        "d.txt": "left-only-d",
        "zebra.txt": "left-z",
      },
      {
        "a.txt": "same",
        "b.txt": "right-b",
        "c.txt": "right-c",
        "zebra.txt": "right-z",
      }
    );

    const tree = page.getByRole("tree", { name: "Folder comparison tree" });
    await expect(tree).toHaveAttribute("aria-multiselectable", "true");

    // Plain click on a.txt then Shift+click on c.txt -> 3 selected
    await page.locator('[data-row="a.txt"][data-side="left"]').click();
    await page.locator('[data-row="c.txt"][data-side="left"]').click({ modifiers: ["Shift"] });

    await expect(page.locator('[data-row="a.txt"][data-side="left"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[data-row="b.txt"][data-side="left"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.locator('[data-row="c.txt"][data-side="left"]')).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("folder-selection-status")).toContainText("3 selected");
    await expect(page.getByTestId("folder-gutter-multi-summary")).toHaveText("3×");
    await expect(page.getByTestId("folder-selection-live")).toContainText("3 selected");

    // Roving tabindex: only one treeitem has tabIndex="0"
    const tabbableCount = await page.locator('[role="treeitem"][tabindex="0"]').count();
    expect(tabbableCount).toBe(1);

    // Mod+click toggles b.txt off -> 2 selected
    await page.locator('[data-row="b.txt"][data-side="left"]').click({ modifiers: [MOD] });
    await expect(page.locator('[data-row="b.txt"][data-side="left"]')).toHaveAttribute("aria-selected", "false");
    await expect(page.getByTestId("folder-selection-status")).toContainText("2 selected");

    // Right-click on selected row preserves multi-selection
    await page.locator('[data-row="a.txt"][data-side="left"]').click({ button: "right" });
    await expect(page.getByTestId("command-context-menu")).toContainText("Selected: 2 items");
    await page.keyboard.press("Escape");

    // Type-ahead jumps to zebra.txt
    await tree.focus();
    await page.keyboard.press("z");
    await expect(page.locator('[data-row="zebra.txt"][data-side="left"]')).toHaveAttribute("aria-selected", "true");

    // Mod+A selects all 5 visible rows; Escape clears selection
    await page.keyboard.press(`${MOD}+a`);
    await expect(page.getByTestId("folder-selection-status")).toContainText("5 selected");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("folder-selection-status")).toHaveCount(0);

    // F6 cycles focus to gutter and right pane
    await tree.focus();
    await page.keyboard.press("F6");
    await expect(page.getByTestId("folder-status-gutter")).toHaveAttribute("data-focused", "true");
    await page.keyboard.press("F6");
    await expect(page.getByTestId("folder-pane-right")).toHaveAttribute("data-focused", "true");
  });

  test("navigates via breadcrumbs, editable address bar, history, Go to Folder, and Sync navigation", async ({
    page,
  }) => {
    await openWritableFolderCompare(
      page,
      {
        "alpha/beta/gamma/leaf.txt": "left-leaf",
        "only-left-dir/doc.txt": "left-doc",
      },
      {
        "alpha/beta/gamma/leaf.txt": "right-leaf",
      }
    );

    // Open Go to Folder dialog via Mod+Shift+G and jump to alpha/beta/gamma
    await page.getByTestId("folder-scroll-left").focus();
    await page.keyboard.press(`${MOD}+Shift+g`);
    const gotoDialog = page.getByTestId("folder-goto-dialog");
    await expect(gotoDialog).toBeVisible();
    await page.getByTestId("folder-goto-input").fill("alpha/beta/gamma");
    await page.getByTestId("folder-goto-submit").click();
    await expect(gotoDialog).toHaveCount(0);

    // Sync navigation mirrored both left and right into alpha/beta/gamma
    await expect(page.getByTestId("folder-breadcrumb-current-left")).toHaveText("gamma");
    await expect(page.getByTestId("folder-breadcrumb-current-right")).toHaveText("gamma");
    await expect(page.locator('[data-row="leaf.txt"][data-side="left"]')).toBeVisible();

    // Long path collapsed middle segment into ellipsis menu
    await page.getByTestId("folder-breadcrumb-ellipsis-left").click();
    await expect(page.getByTestId("folder-breadcrumb-menu-left")).toContainText("alpha");
    await page.keyboard.press("Escape");

    // Back / Forward per pane
    await page.getByTestId("folder-pathbar-back-left").click();
    await expect(page.getByTestId("folder-breadcrumb-current-left")).toHaveText("left-nav");
    await page.getByTestId("folder-pathbar-forward-left").click();
    await expect(page.getByTestId("folder-breadcrumb-current-left")).toHaveText("gamma");

    // Up button moves to beta
    await page.getByTestId("folder-pathbar-up-left").click();
    await expect(page.getByTestId("folder-breadcrumb-current-left")).toHaveText("beta");

    // Editable address bar: invalid path shows inline error, ~ returns to root, then navigating to left-only dir keeps right unchanged with notice
    await page.getByTestId("folder-pathbar-edit-left").click();
    const addrInput = page.getByTestId("folder-address-input-left");
    await expect(addrInput).toBeVisible();
    await addrInput.fill("does-not-exist");
    await addrInput.press("Enter");
    await expect(page.getByTestId("folder-pathbar-error-left")).toBeVisible();

    await addrInput.fill("~/only-left-dir");
    await addrInput.press("Enter");
    await expect(page.getByTestId("folder-breadcrumb-current-left")).toHaveText("only-left-dir");
    // Right stays at beta because only-left-dir doesn't exist on right
    await expect(page.getByTestId("folder-breadcrumb-current-right")).toHaveText("beta");
    await expect(page.locator('[data-row="doc.txt"][data-side="left"]')).toBeVisible();
  });

  test("executes batch copy with conflict resolution and undo, batch delete, and compare queue", async ({
    page,
  }) => {
    await openWritableFolderCompare(
      page,
      {
        "a.txt": "left-a",
        "b.txt": "left-b",
        "orphan.txt": "left-orphan",
      },
      {
        "a.txt": "right-a",
        "b.txt": "right-b",
      }
    );

    // 1. Orphan file disables Compare in context menu with explicit reason
    await page.locator('[data-row="orphan.txt"][data-side="left"]').click({ button: "right" });
    const menu = page.getByTestId("command-context-menu");
    await expect(menu.getByRole("menuitem", { name: "Compare", exact: true })).toHaveAttribute(
      "aria-disabled",
      "true"
    );
    await page.keyboard.press("Escape");

    // 2. Select range a.txt..b.txt -> Compare Selected opens Compare Queue panel
    await page.locator('[data-row="a.txt"][data-side="left"]').click();
    await page.locator('[data-row="b.txt"][data-side="left"]').click({ modifiers: ["Shift"] });
    await page.locator('button[title="Compare selected"]').click();
    const queue = page.getByTestId("folder-compare-queue");
    await expect(queue).toBeVisible();
    await expect(page.getByTestId("folder-compare-queue-progress")).toContainText("0 of 2 compared");

    // Open first item in queue -> Text Compare, then Back preserves selection
    await page.getByTestId("folder-compare-queue-next").click();
    await expect(page.locator("text=left-a")).toBeVisible({ timeout: 10000 });
    await page.locator('button[title*="Back"]').click();
    await expect(page.getByTestId("folder-selection-status")).toContainText("2 selected", { timeout: 10000 });

    // 3. Batch copy a.txt..b.txt left -> right -> batch confirm -> conflict dialog -> undo
    await page.locator('button[title="Copy selected to right"]').click();
    const batchDialog = page.getByTestId("folder-batch-confirm-dialog");
    await expect(batchDialog).toBeVisible();
    await expect(page.getByTestId("folder-batch-confirm-totals")).toContainText("Files: 2");
    await page.getByTestId("batch-confirm-submit").click();

    const conflictDialog = page.getByTestId("folder-conflict-dialog");
    await expect(conflictDialog).toBeVisible();
    await page.getByTestId("conflict-policy-replace").click();
    await page.getByTestId("conflict-confirm-button").click();
    await expect(conflictDialog).toHaveCount(0);
    await expect(page.getByTestId("folder-ops-summary")).toContainText("2 completed");

    // Undo restores both overwritten files
    await page.getByTestId("folder-undo-button").click();
    await expect(page.locator('[data-row="a.txt"][data-side="left"]')).toHaveAttribute(
      "data-status",
      "different",
      { timeout: 5000 }
    );

    // 4. Multi-delete a.txt and b.txt via Delete key
    await page.locator('[data-row="a.txt"][data-side="left"]').click();
    await page.locator('[data-row="b.txt"][data-side="left"]').click({ modifiers: ["Shift"] });
    await page.getByTestId("folder-scroll-left").focus();
    await page.keyboard.press("Delete");
    const delDialog = page.getByTestId("folder-delete-dialog");
    await expect(delDialog).toBeVisible();
    await expect(page.getByTestId("folder-delete-totals")).toContainText("Files: 2");
    await page.getByTestId("delete-confirm-button").click();
    await expect(delDialog).toHaveCount(0);
    await expect(page.locator('[data-row="a.txt"][data-side="left"]')).toHaveAttribute(
      "data-status",
      "right_only"
    );
    await expect(page.locator('[data-row="b.txt"][data-side="left"]')).toHaveAttribute(
      "data-status",
      "right_only"
    );
  });

  test("drags selection between panes and targets folder row", async ({ page }) => {
    await openWritableFolderCompare(
      page,
      {
        "drag-one.txt": "payload-1",
        "drag-two.txt": "payload-2",
        "target-dir/placeholder.txt": "p",
      },
      {
        "target-dir/placeholder.txt": "p",
      }
    );

    // Select both drag-one.txt and drag-two.txt on left
    await page.locator('[data-row="drag-one.txt"][data-side="left"]').click();
    await page.locator('[data-row="drag-two.txt"][data-side="left"]').click({ modifiers: ["Shift"] });

    // Drag onto target-dir on right pane -> batch summary dialog confirms copy
    const sourceRow = page.locator('[data-row="drag-one.txt"][data-side="left"]');
    const targetFolder = page.locator('[data-row="target-dir"][data-side="right"]');
    await sourceRow.dragTo(targetFolder);
    await expect(page.getByTestId("folder-batch-confirm-dialog")).toBeVisible();
    await page.getByTestId("batch-confirm-submit").click();
    await expect(page.getByTestId("folder-batch-confirm-dialog")).toHaveCount(0);

    // Both files copied into target-dir on right
    await page.locator('[data-row="target-dir"][data-side="left"]').dblclick();
    await expect(page.locator('[data-row="target-dir/drag-one.txt"][data-side="right"]')).toBeVisible({
      timeout: 5000,
    });
    await expect(page.locator('[data-row="target-dir/drag-two.txt"][data-side="right"]')).toBeVisible();
  });
});
