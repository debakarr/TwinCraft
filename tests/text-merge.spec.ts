import { test, expect } from "@playwright/test";
import { mockFilePicker } from "./helpers";

async function openMerge(page: import("@playwright/test").Page, base: string, left: string, right: string) {
  // Shell browse order is Left, Base, Right — queue files to match.
  await mockFilePicker(page, [
    { name: "left.txt", content: left },
    { name: "base.txt", content: base },
    { name: "right.txt", content: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Merge/ }).click();
  const browses = page.locator("button[title='Browse...']");
  await browses.nth(0).click();
  await browses.nth(1).click();
  await browses.nth(2).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Text Merge", () => {
  test("auto-resolves when only one side changed", async ({ page }) => {
    await openMerge(
      page,
      "common\noriginal line\ncommon end",
      "common\nleft edited line\ncommon end",
      "common\noriginal line\ncommon end"
    );

    await expect(page.locator("text=/No unresolved conflicts/")).toBeVisible({ timeout: 10000 });
    // Output must contain the LEFT edit, not silently revert to base
    await expect(page.getByText("left edited line").first()).toBeVisible();
  });

  test("detects conflicting edits and resolves take-left", async ({ page }) => {
    await openMerge(
      page,
      "header\nshared value\nfooter",
      "header\nleft value\nfooter",
      "header\nright value\nfooter"
    );

    await expect(page.locator("text=/1\\/1 unresolved|unresolved/").first()).toBeVisible({ timeout: 10000 });
    await expect(page.getByRole("button", { name: "Take Left" })).toBeVisible();

    await page.getByRole("button", { name: "Take Left" }).click();
    await expect(page.locator("text=/No unresolved conflicts/")).toBeVisible();
    await expect(page.getByText("left value").first()).toBeVisible();
  });

  test("both sides making the same change auto-resolves", async ({ page }) => {
    await openMerge(
      page,
      "alpha\nbeta\ngamma",
      "alpha\nBETA\ngamma",
      "alpha\nBETA\ngamma"
    );

    await expect(page.locator("text=/No unresolved conflicts/")).toBeVisible({ timeout: 10000 });
    const beta = page.getByText("BETA");
    await expect(beta.first()).toBeVisible();
    expect(await beta.count()).toBeGreaterThanOrEqual(3);
  });
});
