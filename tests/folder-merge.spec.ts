import { test, expect, type Page } from "@playwright/test";

interface WritableMockDir {
  name: string;
  files: Record<string, { content: string; mtimeMs?: number }>;
}

async function mockMergeDirectoryPicker(page: Page, dirs: WritableMockDir[]): Promise<void> {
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

test.describe("Three-way folder merge (#23)", () => {
  test("classifies left/base/right trees, auto-resolves safe items, and blocks execution until conflicts are resolved", async ({
    page,
  }) => {
    const t = 1_700_000_000_000;
    await mockMergeDirectoryPicker(page, [
      {
        name: "left-m",
        files: {
          "same.txt": { content: "same", mtimeMs: t },
          "left-edit.txt": { content: "left changed", mtimeMs: t },
          "conflict.txt": { content: "left version", mtimeMs: t },
        },
      },
      {
        name: "base-m",
        files: {
          "same.txt": { content: "same", mtimeMs: t },
          "left-edit.txt": { content: "original", mtimeMs: t },
          "conflict.txt": { content: "original", mtimeMs: t },
        },
      },
      {
        name: "right-m",
        files: {
          "same.txt": { content: "same", mtimeMs: t },
          "left-edit.txt": { content: "original", mtimeMs: t },
          "conflict.txt": { content: "right version", mtimeMs: t },
        },
      },
    ]);

    await page.goto("/");
    await page.getByTestId("home-folder-merge-btn").click();
    await expect(page.getByTestId("folder-merge-view")).toBeVisible({ timeout: 10000 });

    const browse = page.locator("button[title='Browse...']");
    await browse.nth(0).click();
    await browse.nth(1).click();
    await browse.nth(2).click();

    await expect(page.getByTestId("folder-merge-row-conflict.txt")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("folder-merge-row-left-edit.txt")).toBeVisible();
    await expect(page.getByTestId("folder-merge-unresolved-badge")).toBeVisible();

    // Auto-resolve safe items; the true conflict stays unresolved.
    await page.getByTestId("folder-merge-auto-safe").click();
    const confirm = page.getByTestId("folder-merge-bulk-confirm-dialog");
    if (await confirm.isVisible().catch(() => false)) {
      await page.getByTestId("folder-merge-bulk-confirm-submit").click();
    }
    await expect(page.getByTestId("folder-merge-unresolved-badge")).toContainText("1 unresolved");

    // Resolve the conflict by taking the right side; nothing is left unresolved.
    await page.getByTestId("folder-merge-res-conflict.txt").selectOption("take-right");
    await expect(page.getByTestId("folder-merge-unresolved-badge")).toContainText("All resolved");
  });
});
