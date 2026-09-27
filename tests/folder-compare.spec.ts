import { test, expect } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

async function openFolderCompare(page: import("@playwright/test").Page, left: Record<string, string>, right: Record<string, string>) {
  await mockDirectoryPicker(page, [
    { name: "left-folder", files: left },
    { name: "right-folder", files: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Folder Compare", () => {
  test("compares two folders and shows entries", async ({ page }) => {
    await openFolderCompare(page,
      { "same.txt": "identical", "different.txt": "left version", "only-left.txt": "left only" },
      { "same.txt": "identical", "different.txt": "right version", "only-right.txt": "right only" }
    );

    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Left only:/")).toBeVisible();
    await expect(page.locator("text=/Right only:/")).toBeVisible();

    await expect(page.locator("text=same.txt").first()).toBeVisible();
    await expect(page.locator("text=different.txt").first()).toBeVisible();
    await expect(page.locator("text=only-left.txt")).toBeVisible();
    await expect(page.locator("text=only-right.txt")).toBeVisible();
  });

  test("shows folder stats in footer", async ({ page }) => {
    await openFolderCompare(page,
      { "file1.txt": "same content here", "file2.txt": "this is a longer content that differs significantly from right" },
      { "file1.txt": "same content here", "file2.txt": "short" }
    );

    await expect(page.locator("text=/Equal:\\s*\\d+/")).toBeVisible({ timeout: 10000 });
    const footer = await page.locator(".border-t").textContent();
    expect(footer).toContain("Equal:");
  });

  test("double-click opens file pair in Text Compare", async ({ page }) => {
    await openFolderCompare(page,
      { "report.txt": "left report line\nshared tail" },
      { "report.txt": "right report line\nshared tail" }
    );

    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    const row = page.locator('[data-row="report.txt"][data-side="left"]');
    await row.dblclick();

    await expect(page.locator("text=/Modified:/")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("left report line")).toBeVisible();
    await expect(page.getByText("right report line")).toBeVisible();
  });

  test("shows left and right panes with a center status gutter", async ({ page }) => {
    await openFolderCompare(page,
      { "same.txt": "identical", "only-left.txt": "left only" },
      { "same.txt": "identical", "only-right.txt": "right only" }
    );

    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    // Both panes render the shared file; orphans appear only on their side.
    await expect(page.locator('[data-row="same.txt"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="same.txt"][data-side="right"]')).toBeVisible();
    await expect(page.locator('[data-row="only-left.txt"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="only-right.txt"][data-side="right"]')).toBeVisible();
    expect(await page.locator('[data-row="only-left.txt"][data-side="right"]').textContent()).toBe("");
  });

  test("double-click on a folder expands it", async ({ page }) => {
    await openFolderCompare(page,
      { "sub/nested.txt": "left", "top.txt": "same" },
      { "sub/nested.txt": "left", "top.txt": "same" }
    );

    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    // Folders start collapsed: children are not rendered yet.
    await expect(page.locator('[data-row="sub/nested.txt"][data-side="left"]')).toBeHidden();

    await page.locator('[data-row="sub"][data-side="left"]').dblclick();

    await expect(page.locator('[data-row="sub/nested.txt"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="sub/nested.txt"][data-side="right"]')).toBeVisible();
  });

  test("mirror asks for confirmation and shows what it will delete", async ({ page }) => {
    await openFolderCompare(page,
      { "same.txt": "s", "changed.txt": "new", "only-left.txt": "l" },
      { "same.txt": "s", "changed.txt": "old", "only-right.txt": "r", "only-right-2.txt": "r2" }
    );
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    await page.locator("button[title='Mirror: make right identical to left']").click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Confirm mirror");
    await expect(dialog).toContainText(/Copy\s*2\s*file/);
    await expect(dialog).toContainText(/delete\s*2\s*right-only/);

    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.locator("text=only-right-2.txt")).toBeVisible();
    await expect(page.locator("text=/Sync complete/")).toHaveCount(0);
  });
});

