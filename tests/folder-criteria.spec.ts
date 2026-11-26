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

test.describe("Folder Comparison Criteria Engine UI (#18)", () => {
  test("configures CRC-32 mode, displays real CRC digest, and persists criteria per session", async ({ page }) => {
    await openFolderCompare(
      page,
      { "vector.txt": "123456789", "diff.txt": "left-bytes" },
      { "vector.txt": "123456789", "diff.txt": "right-byte" }
    );

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });

    // Open Criteria dialog
    await page.getByTestId("folder-criteria-button").click();
    const dialog = page.getByTestId("folder-criteria-dialog");
    await expect(dialog).toBeVisible();

    // Switch to CRC-32 and Always
    await page.getByTestId("criteria-content-select").selectOption("crc32");
    await page.getByTestId("criteria-content-when-select").selectOption("always");
    await page.getByTestId("criteria-apply-btn").click();
    await expect(dialog).toBeHidden();

    // Select vector.txt and verify standard IEEE 802.3 CRC-32 digest CBF43926 appears in detail
    await page.locator('[data-row="vector.txt"][data-side="left"]').click();
    const detail = page.getByTestId("folder-selected-detail");
    await expect(detail).toContainText("Method: crc32");
    await expect(detail).toContainText("CBF43926");

    // Verify criteria persisted in session descriptor (reopen dialog after reload)
    await page.waitForTimeout(400); // allow debounced localStorage flush
    await page.reload();
    await expect(page.getByTestId("folder-criteria-button")).toBeVisible({ timeout: 10000 });
    await page.getByTestId("folder-criteria-button").click();
    await expect(page.getByTestId("criteria-content-select")).toHaveValue("crc32");
    await expect(page.getByTestId("criteria-content-when-select")).toHaveValue("always");

    // Escape closes dialog cleanly
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("folder-criteria-dialog")).toBeHidden();
  });

  test("shows unsupported metadata banner on browser provider without reporting false differences", async ({ page }) => {
    await openFolderCompare(
      page,
      { "same.txt": "identical content" },
      { "same.txt": "identical content" }
    );

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });

    await page.getByTestId("folder-criteria-button").click();
    await page.getByLabel("Compare file attributes & Unix metadata").check();
    await page.getByLabel("Unix mode").check();
    await page.getByTestId("criteria-apply-btn").click();

    // Banner warns metadata is unsupported on browser provider, while file remains Equal
    await expect(page.getByTestId("folder-metadata-unsupported-banner")).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("folder-metadata-unsupported-banner")).toContainText("mode");
    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible();
    await expect(page.locator("text=/Different:\\s*0/")).toBeVisible();
  });

  test("rules-based mode treats comment-only differences as equal when Ignore comments is enabled", async ({ page }) => {
    await openFolderCompare(
      page,
      { "app.ts": "const x = 1; // left note\n" },
      { "app.ts": "const x = 1;\n" }
    );

    await expect(page.locator("text=/Different:\\s*1/")).toBeVisible({ timeout: 10000 });

    await page.getByTestId("folder-rules-mode-toggle").click();
    await page.getByTestId("folder-ignore-comments-toggle").click();

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Different:\\s*0/")).toBeVisible();
  });
});
