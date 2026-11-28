import { test, expect, type Page } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker } from "./helpers";

async function openPalette(page: Page, query: string) {
  await page.keyboard.press("ControlOrMeta+Shift+P");
  await page.getByTestId("command-palette-input").fill(query);
}

test.describe("Compare Parent Folders", () => {
  test("opens a folder compare of the folders containing a file pair opened from a folder compare", async ({ page }) => {
    await mockDirectoryPicker(page, [
      { name: "left-root", files: { "src/app.ts": "one\n", "src/other.ts": "same\n", "top.txt": "a\n" } },
      { name: "right-root", files: { "src/app.ts": "two\n", "src/other.ts": "same\n", "top.txt": "b\n" } },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    // Open src/app.ts from the folder compare.
    await page.getByText("src", { exact: true }).first().click();
    await page.keyboard.press("ArrowRight");
    await page.getByText("app.ts", { exact: true }).first().dblclick();
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    await openPalette(page, "Compare Parent Folders");
    await page.getByTestId("palette-item-session.compareParents").click();
    await expect(page.getByRole("tab", { name: /src ↔ src/ })).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("app.ts", { exact: true }).first()).toBeVisible();
  });

  test("explains why it is unavailable for files that were not opened from a folder", async ({ page }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "a\n" },
      { name: "right.txt", content: "b\n" },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    await openPalette(page, "Compare Parent Folders");
    const item = page.getByTestId("palette-item-session.compareParents");
    await expect(item).toBeVisible();
    await expect(item).toContainText(/not opened from a folder/);
  });
});
