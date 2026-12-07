import { test, expect } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

async function openFolderCompare(
  page: import("@playwright/test").Page,
  left: Record<string, string>,
  right: Record<string, string>
) {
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

test.describe("Folder duplicate finder", () => {
  test("finds a moved file across sides, reveals it and pairs it as a rename", async ({ page }) => {
    await openFolderCompare(
      page,
      {
        "same.txt": "identical",
        "docs/guide.md": "# Guide\nmoved content",
        "a.txt": "twin",
        "b.txt": "twin",
      },
      {
        "same.txt": "identical",
        "manual/guide-v2.md": "# Guide\nmoved content",
      }
    );
    await expect(page.locator("text=/Left only:/")).toBeVisible({ timeout: 10000 });

    await page.getByTestId("folder-duplicates-button").click();
    const dialog = page.getByTestId("folder-duplicates-dialog");
    await expect(dialog.getByTestId("duplicates-summary")).toHaveText("1 group · 2 files");
    const files = dialog.getByTestId("duplicates-file");
    await expect(files).toHaveText(["Leftdocs/guide.md", "Rightmanual/guide-v2.md"]);

    // "All duplicates" also lists the one-sided copies.
    await dialog.getByTestId("duplicates-scope-all").click();
    await expect(dialog.getByTestId("duplicates-summary")).toHaveText("2 groups · 4 files");
    await dialog.getByTestId("duplicates-scope-cross").click();
    await expect(dialog.getByTestId("duplicates-summary")).toHaveText("1 group · 2 files");

    // Clicking a file closes the dialog and selects its row in the tree.
    await files.nth(1).click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page.locator('[data-row="manual/guide-v2.md"][data-selected="true"]').first()
    ).toBeVisible();

    // Pairing aligns the two one-sided rows into a single equal row.
    await page.getByTestId("folder-duplicates-button").click();
    await page.getByTestId("duplicates-pair").click();
    await expect(page.getByTestId("folder-duplicates-dialog")).toHaveCount(0);
    const footer = page.getByRole("status").filter({ hasText: "Equal:" });
    await expect(footer).toContainText("Equal: 2");
    await expect(footer).toContainText("Right only: 0");
  });

  test("says so when nothing is duplicated", async ({ page }) => {
    await openFolderCompare(page, { "x.txt": "one" }, { "x.txt": "two", "y.txt": "three" });
    await expect(page.locator("text=/Right only:/")).toBeVisible({ timeout: 10000 });
    await page.getByTestId("folder-duplicates-button").click();
    await expect(page.getByTestId("duplicates-empty")).toBeVisible();
  });
});
