import { test, expect } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker } from "./helpers";

test.describe("Worker-backed comparison jobs", () => {
  test("runs text diff in a real Web Worker with no CSP or console errors", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error") errors.push(msg.text());
    });

    await mockFilePicker(page, [
      { name: "left.ts", content: "const a = 1;\nconst b = 2;\n" },
      { name: "right.ts", content: "const a = 1;\nconst b = 3;\n" },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 10000 });
    // Worker should not have fallen back to inline mode.
    await expect(page.getByTestId("worker-status-banner")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("cancelling a long folder scan preserves previous result as stale with no unhandled rejections", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));

    // Initial fast comparison so a previous result is visible on screen.
    await mockDirectoryPicker(page, [
      { name: "left-dir", files: { "keep.txt": "same", "changed.txt": "left" } },
      { name: "right-dir", files: { "keep.txt": "same", "changed.txt": "right" } },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-row="keep.txt"][data-side="left"]')).toBeVisible();

    // Slow down File.prototype.arrayBuffer so the next Refresh takes > 200 ms,
    // exposing the progress bar + Cancel button.
    await page.evaluate(() => {
      const orig = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = async function () {
        await new Promise((r) => setTimeout(r, 400));
        return orig.call(this);
      };
    });

    await page.locator("button[title='Refresh comparison']").click();

    // Progress + Cancel appear after the 200 ms silent threshold.
    const cancelBtn = page.getByRole("button", { name: "Cancel comparison" });
    await expect(cancelBtn).toBeVisible({ timeout: 5000 });
    await cancelBtn.click();

    // Previous result remains visible and is marked stale.
    await expect(page.getByTestId("stale-indicator")).toBeVisible({ timeout: 5000 });
    await expect(page.locator('[data-row="keep.txt"][data-side="left"]')).toBeVisible();
    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible();

    // Wait briefly for any delayed rejections to surface.
    await page.waitForTimeout(200);
    expect(pageErrors).toEqual([]);
  });
});
