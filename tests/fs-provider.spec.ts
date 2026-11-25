import { test, expect } from "@playwright/test";

test.describe("Filesystem provider UI workflows (#15)", () => {
  test("lists empty directories from BrowserFsProvider and opens files via provider paths", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      const dirs = [
        {
          name: "left-root",
          emptyDirs: ["empty-shared", "empty-left"],
          files: { "notes.txt": "left version\nline 2" },
        },
        {
          name: "right-root",
          emptyDirs: ["empty-shared", "empty-right"],
          files: { "notes.txt": "right version\nline 2" },
        },
      ];

      (window as unknown as Record<string, unknown>).showDirectoryPicker = async () => {
        const next = dirs.shift();
        if (!next) throw new Error("Directory queue exhausted");
        const children: Array<[string, unknown]> = [];
        for (const d of next.emptyDirs) {
          children.push([
            d,
            {
              kind: "directory",
              name: d,
              entries: async function* () {},
            },
          ]);
        }
        for (const [name, content] of Object.entries(next.files)) {
          children.push([
            name,
            {
              kind: "file",
              name,
              getFile: async () => new File([content], name, { type: "text/plain" }),
            },
          ]);
        }
        return {
          kind: "directory",
          name: next.name,
          entries: async function* () {
            for (const entry of children) yield entry;
          },
        };
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    // Empty directories appear in the dual-pane folder tree with accurate presence
    await expect(page.locator('[data-row="empty-shared"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator('[data-row="empty-shared"][data-side="right"]')).toBeVisible();
    await expect(page.locator('[data-row="empty-left"][data-side="left"]')).toContainText(
      "empty-left"
    );
    expect(await page.locator('[data-row="empty-left"][data-side="right"]').textContent()).toBe("");
    await expect(page.locator('[data-row="empty-right"][data-side="right"]')).toContainText(
      "empty-right"
    );
    expect(await page.locator('[data-row="empty-right"][data-side="left"]').textContent()).toBe("");

    // Double-clicking a file opens Text Compare directly through its provider FsPath
    await page.locator('[data-row="notes.txt"][data-side="left"]').dblclick();
    await expect(page.locator("text=/Modified:/")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("left version")).toBeVisible();
    await expect(page.getByText("right version")).toBeVisible();

    // Persisted session stores provider-qualified browser:// paths (never raw paths)
    const persistedRaw = await page.evaluate(() =>
      window.localStorage.getItem("beyond-compare-store")
    );
    expect(persistedRaw).toBeTruthy();
    expect(persistedRaw).toContain("browser://");
  });

  test("falls back to read-only InputSnapshotProvider when showDirectoryPicker is unavailable", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      // Simulate Firefox/Safari without File System Access API
      delete (window as unknown as Record<string, unknown>).showDirectoryPicker;
      const picks = [
        [
          { rel: "left-snap/hello.txt", content: "snap-left" },
          { rel: "left-snap/only-left.txt", content: "L" },
        ],
        [{ rel: "right-snap/hello.txt", content: "snap-right" }],
      ];

      const origClick = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function () {
        if ((this as unknown as { webkitdirectory?: boolean }).webkitdirectory) {
          const next = picks.shift();
          if (next) {
            const dt = new DataTransfer();
            for (const item of next) {
              const name = item.rel.split("/").pop()!;
              const file = new File([item.content], name, { type: "text/plain" });
              Object.defineProperty(file, "webkitRelativePath", { value: item.rel });
              dt.items.add(file);
            }
            Object.defineProperty(this, "files", { value: dt.files });
            this.dispatchEvent(new Event("change"));
          }
          return;
        }
        return origClick.call(this);
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator('[data-row="hello.txt"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });
    await expect(page.locator('[data-row="only-left.txt"][data-side="left"]')).toBeVisible();
    // Read-only footer notice is shown because InputSnapshotProvider has no write capability
    await expect(page.locator("text=/read-only/")).toBeVisible();
  });
});
