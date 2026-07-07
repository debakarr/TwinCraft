import { test, expect } from "@playwright/test";
import { mockFilePicker } from "./helpers";

test.describe("Table Compare", () => {
  test("compares two CSV files and shows cell diffs", async ({ page }) => {
    const leftCsv = "Name,Age,City\nAlice,30,NYC\nBob,25,LA\nCarol,35,SF";
    const rightCsv = "Name,Age,City\nAlice,30,NYC\nBob,26,LA\nCarol,35,SF\nDave,40,Chicago";

    await mockFilePicker(page, [
      { name: "left.csv", content: leftCsv },
      { name: "right.csv", content: rightCsv },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Table Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/Left rows:/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Right rows:/")).toBeVisible();

    await expect(page.locator("text=Alice")).toBeVisible();
    await expect(page.locator("text=Bob")).toBeVisible();
  });
});

test.describe("Registry Compare", () => {
  test("compares two .reg files", async ({ page }) => {
    const leftReg = 'Windows Registry Editor Version 5.00\n\n[HKEY_CURRENT_USER\\Software\\Test]\n"Name"="TestApp"\n"Version"="1.0"';
    const rightReg = 'Windows Registry Editor Version 5.00\n\n[HKEY_CURRENT_USER\\Software\\Test]\n"Name"="TestApp2"\n"Version"="1.0"';

    await mockFilePicker(page, [
      { name: "left.reg", content: leftReg },
      { name: "right.reg", content: rightReg },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Registry Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/Different:/")).toBeVisible({ timeout: 10000 });
  });
});

test.describe("Text Patch", () => {
  test("loads and displays a patch file", async ({ page }) => {
    const patchContent = "--- a/sample.txt\n+++ b/sample.txt\n@@ -1,4 +1,5 @@\n Hello World\n This is line 2\n-Line 3 is different\n+Line 3 has changed\n Line 4";

    await mockFilePicker(page, [{ name: "sample.patch", content: patchContent }]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Patch/ }).click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await page.waitForTimeout(2000);
    const bodyText = await page.locator("body").textContent();
    expect(bodyText).toContain("sample.txt");
  });
});
