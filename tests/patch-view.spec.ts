import { test, expect, type Page } from "@playwright/test";
import { getSaved, mockSaveFilePicker } from "./helpers";

interface WritableMockDirSpec {
  name: string;
  files: Record<string, string>;
}

/**
 * Install a writable `showDirectoryPicker` mock whose backing map lives on
 * `window.__mockDirs[name]` so tests can assert exact post-apply file contents
 * and simulate external target modifications.
 */
async function installWritableDirectoryPicker(page: Page, dirs: WritableMockDirSpec[]): Promise<void> {
  await page.addInitScript((specs: WritableMockDirSpec[]) => {
    const queue = [...specs];
    const stores: Record<string, Record<string, { text: string; mtime: number }>> = {};
    (window as unknown as Record<string, unknown>).__mockDirs = stores;

    function makeFileHandle(
      store: Record<string, { text: string; mtime: number }>,
      fullRel: string,
      name: string
    ) {
      return {
        kind: "file" as const,
        name,
        async getFile() {
          const entry = store[fullRel];
          if (!entry) throw new DOMException("Not found", "NotFoundError");
          return new File([entry.text], name, { type: "text/plain", lastModified: entry.mtime });
        },
        async createWritable() {
          const chunks: Uint8Array[] = [];
          const enc = new TextEncoder();
          const dec = new TextDecoder();
          return {
            async write(data: unknown) {
              if (typeof data === "string") {
                chunks.push(enc.encode(data));
              } else if (data instanceof Uint8Array) {
                chunks.push(data.slice());
              } else if (data instanceof ArrayBuffer) {
                chunks.push(new Uint8Array(data.slice(0)));
              } else if (data instanceof Blob) {
                chunks.push(new Uint8Array(await data.arrayBuffer()));
              }
            },
            async close() {
              const total = chunks.reduce((s, c) => s + c.byteLength, 0);
              const merged = new Uint8Array(total);
              let off = 0;
              for (const c of chunks) {
                merged.set(c, off);
                off += c.byteLength;
              }
              store[fullRel] = { text: dec.decode(merged), mtime: Date.now() };
            },
            async abort() {
              chunks.length = 0;
            },
          };
        },
      };
    }

    function makeDirHandle(
      store: Record<string, { text: string; mtime: number }>,
      dirName: string,
      prefix: string
    ) {
      const childPrefix = prefix ? `${prefix}/` : "";
      const emptyDirs = new Set<string>();

      const listDirect = () => {
        const files = new Map<string, string>();
        const subdirs = new Set<string>();
        for (const k of Object.keys(store)) {
          if (childPrefix && !k.startsWith(childPrefix)) continue;
          const tail = k.slice(childPrefix.length);
          const slash = tail.indexOf("/");
          if (slash === -1) files.set(tail, k);
          else subdirs.add(tail.slice(0, slash));
        }
        for (const d of emptyDirs) subdirs.add(d);
        return { files, subdirs };
      };

      const handle = {
        kind: "directory" as const,
        name: dirName,
        async *entries() {
          const { files, subdirs } = listDirect();
          for (const d of subdirs) {
            yield [d, makeDirHandle(store, d, childPrefix + d)] as const;
          }
          for (const [fname, fullRel] of files) {
            yield [fname, makeFileHandle(store, fullRel, fname)] as const;
          }
        },
        async getFileHandle(name: string, opts?: { create?: boolean }) {
          const rel = childPrefix + name;
          const { subdirs } = listDirect();
          if (subdirs.has(name)) throw new DOMException("Is directory", "TypeMismatchError");
          if (!(rel in store)) {
            if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
            store[rel] = { text: "", mtime: Date.now() };
          }
          return makeFileHandle(store, rel, name);
        },
        async getDirectoryHandle(name: string, opts?: { create?: boolean }) {
          const rel = childPrefix + name;
          if (rel in store) throw new DOMException("Is file", "TypeMismatchError");
          const { subdirs } = listDirect();
          if (!subdirs.has(name)) {
            if (!opts?.create) throw new DOMException("Not found", "NotFoundError");
            emptyDirs.add(name);
          }
          return makeDirHandle(store, name, rel);
        },
        async removeEntry(name: string, opts?: { recursive?: boolean }) {
          const rel = childPrefix + name;
          if (rel in store) {
            delete store[rel];
            return;
          }
          emptyDirs.delete(name);
          const pfx = `${rel}/`;
          const keys = Object.keys(store).filter((k) => k.startsWith(pfx));
          if (keys.length > 0 && !opts?.recursive) {
            throw new DOMException("Not empty", "InvalidModificationError");
          }
          for (const k of keys) delete store[k];
        },
      };
      return handle;
    }

    (window as unknown as Record<string, unknown>).showDirectoryPicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("Directory picker queue exhausted");
      const store: Record<string, { text: string; mtime: number }> = {};
      const baseTime = 1700000000000;
      for (const [k, v] of Object.entries(next.files)) {
        store[k] = { text: v, mtime: baseTime };
      }
      stores[next.name] = store;
      return makeDirHandle(store, next.name, "");
    };
  }, dirs);
}

async function openPatchFromFolder(page: Page, patchFileName: string) {
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator(`[data-row="${patchFileName}"][data-side="left"]`)).toBeVisible({
    timeout: 10000,
  });
  await page.locator(`[data-row="${patchFileName}"][data-side="left"]`).dblclick();
  await expect(page.locator('[data-view-kind="patch"]')).toBeVisible({ timeout: 10000 });
}

test.describe("Unified patch view and apply workflow (#14)", () => {
  test("previews and applies a multi-file patch to a folder, then shows Already applied", async ({
    page,
  }) => {
    const patchContent = [
      "diff --git a/src/hello.ts b/src/hello.ts",
      "index 1111111..2222222 100644",
      "--- a/src/hello.ts",
      "+++ b/src/hello.ts",
      "@@ -1,3 +1,3 @@ export function greet()",
      " export function greet() {",
      '-  return "old";',
      '+  return "new";',
      " }",
      "diff --git a/added.txt b/added.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/added.txt",
      "@@ -0,0 +1,2 @@",
      "+created line 1",
      "+created line 2",
      "",
    ].join("\n");

    await installWritableDirectoryPicker(page, [
      { name: "patches-left", files: { "feature.patch": patchContent } },
      { name: "patches-right", files: { "feature.patch": patchContent } },
      {
        name: "target-repo",
        files: {
          "src/hello.ts": 'export function greet() {\n  return "old";\n}\n',
        },
      },
    ]);

    await openPatchFromFolder(page, "feature.patch");

    // Multi-file sidebar shows both files
    await expect(page.getByTestId("patch-file-item-0")).toContainText("src/hello.ts");
    await expect(page.getByTestId("patch-file-item-1")).toContainText("added.txt");
    await expect(page.getByTestId("patch-hunk-0")).toContainText('return "old"');
    await expect(page.getByTestId("patch-hunk-0")).toContainText('return "new"');

    // Pick target folder for dry-run preview & apply
    await page.getByTestId("patch-pick-target-btn").click();
    await expect(page.getByTestId("patch-file-item-0")).toContainText("Clean", { timeout: 10000 });
    await expect(page.getByTestId("patch-file-item-1")).toContainText("Clean");

    // Preview mode shows side-by-side diff and unified diff before writing
    await page.getByTestId("patch-mode-preview").click();
    await expect(page.getByTestId("patch-preview-sbs")).toBeVisible();
    await page.getByTestId("preview-format-unified").click();
    await expect(page.getByTestId("patch-preview-unified")).toContainText('+  return "new";');

    // Explicit Apply -> creation confirmation dialog -> commit
    await page.getByTestId("patch-apply-btn").click();
    await expect(page.getByTestId("patch-confirm-dialog")).toBeVisible();
    await expect(page.getByTestId("patch-confirm-dialog")).toContainText("added.txt");
    await page.getByTestId("patch-confirm-proceed").click();

    // Summary banner confirms apply, and dry-run immediately refreshes to "Already applied"
    await expect(page.getByTestId("patch-apply-summary")).toContainText(
      "1 modified, 1 created"
    );
    await expect(page.getByTestId("patch-file-item-0")).toContainText("Already applied");
    await expect(page.getByTestId("patch-file-item-1")).toContainText("Already applied");
    await expect(page.getByTestId("patch-apply-btn")).toBeDisabled();

    // Verify written bytes in target repo
    const written = await page.evaluate(() => {
      const dirs = (window as unknown as { __mockDirs: Record<string, Record<string, { text: string }>> }).__mockDirs;
      return {
        hello: dirs["target-repo"]["src/hello.ts"]?.text,
        added: dirs["target-repo"]["added.txt"]?.text,
      };
    });
    expect(written.hello).toBe('export function greet() {\n  return "new";\n}\n');
    expect(written.added).toBe("created line 1\ncreated line 2\n");
  });

  test("handles rejected hunks, jumps to next rejected, and saves a valid .rej file", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");

    const patchContent = [
      "--- a/app.txt",
      "+++ b/app.txt",
      "@@ -1,3 +1,3 @@",
      " line1",
      "-expected-old",
      "+patched-new",
      " line3",
      "",
    ].join("\n");

    await installWritableDirectoryPicker(page, [
      { name: "p-left", files: { "conflict.diff": patchContent } },
      { name: "p-right", files: { "conflict.diff": patchContent } },
      { name: "diverged-repo", files: { "app.txt": "completely\ndifferent\ncontent\n" } },
    ]);

    await openPatchFromFolder(page, "conflict.diff");
    await page.getByTestId("patch-pick-target-btn").click();

    await expect(page.getByTestId("patch-file-item-0")).toContainText("Rejected", {
      timeout: 10000,
    });
    await expect(page.getByTestId("patch-next-rejected-btn")).toBeVisible();
    await page.getByTestId("patch-next-rejected-btn").click();
    await expect(page.getByTestId("patch-hunk-0")).toHaveAttribute("data-hunk-status", "rejected");

    // Open .rej modal and save
    await page.getByTestId("patch-rejects-btn").click();
    await expect(page.getByTestId("patch-rejects-modal")).toBeVisible();
    await expect(page.getByTestId("patch-rejects-text")).toContainText("Hunk #1 FAILED");
    await expect(page.getByTestId("patch-rejects-text")).toContainText("-expected-old");

    await page.getByTestId("patch-rejects-save").click();
    const saved = await getSaved(page);
    expect(saved).toHaveLength(1);
    expect(saved[0].name).toMatch(/\.rej$/);
    expect(saved[0].content).toContain("Hunk #1 FAILED");
  });

  test("blocks path traversal and enforces read-only session lock", async ({ page }) => {
    const traversalPatch = [
      "--- a/../../etc/passwd",
      "+++ b/../../etc/passwd",
      "@@ -1 +1 @@",
      "-root:x:0:0",
      "+pwned",
      "--- a/safe.txt",
      "+++ b/safe.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      "",
    ].join("\n");

    await installWritableDirectoryPicker(page, [
      { name: "sec-left", files: { "sec.patch": traversalPatch } },
      { name: "sec-right", files: { "sec.patch": traversalPatch } },
      { name: "safe-root", files: { "safe.txt": "before\n" } },
    ]);

    await openPatchFromFolder(page, "sec.patch");
    await page.getByTestId("patch-pick-target-btn").click();

    // Traversal entry is blocked with explicit security error
    await expect(page.getByTestId("patch-file-item-0")).toContainText("Blocked", {
      timeout: 10000,
    });
    await expect(page.getByTestId("patch-security-error")).toContainText("Path traversal refused");

    // Safe entry is clean and Apply Patch is initially enabled for the 1 valid file
    await expect(page.getByTestId("patch-file-item-1")).toContainText("Clean");
    await expect(page.getByTestId("patch-apply-btn")).toBeEnabled();

    // Lock the active session from the tab bar -> Apply Patch becomes disabled
    await page.getByRole("button", { name: "Lock session" }).click();
    await expect(page.getByTestId("locked-session-badge")).toBeVisible();
    await expect(page.getByTestId("patch-apply-btn")).toBeDisabled();

    // Unlock, mutate target behind the preview's back -> Apply refuses without writing
    await page.getByRole("button", { name: "Unlock session" }).click();
    await expect(page.getByTestId("patch-apply-btn")).toBeEnabled();
    await page.evaluate(() => {
      const dirs = (window as unknown as { __mockDirs: Record<string, Record<string, { text: string; mtime: number }>> }).__mockDirs;
      dirs["safe-root"]["safe.txt"] = { text: "externally modified\n", mtime: Date.now() + 5000 };
    });
    await page.getByTestId("patch-apply-btn").click();
    await expect(page.getByTestId("patch-diagnostics-banner")).toContainText("changed since preview");
    const untouched = await page.evaluate(() => {
      const dirs = (window as unknown as { __mockDirs: Record<string, Record<string, { text: string }>> }).__mockDirs;
      return dirs["safe-root"]["safe.txt"].text;
    });
    expect(untouched).toBe("externally modified\n");
  });
});
