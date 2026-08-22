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

    await expect(page.locator("text=same.txt")).toBeVisible();
    await expect(page.locator("text=different.txt")).toBeVisible();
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

    const row = page.locator("tr", { hasText: "report.txt" }).first();
    await row.dblclick();

    await expect(page.locator("text=/Modified:/")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("left report line")).toBeVisible();
    await expect(page.getByText("right report line")).toBeVisible();
  });
});
