import { test, expect } from "@playwright/test";
import { mockFilePicker } from "./helpers";

test.describe("Navigation", () => {
  test("navigates to a comparison view and back to home", async ({ page }) => {
    await mockFilePicker(page, [
      { name: "left.bin", content: "AAAA", type: "application/octet-stream" },
      { name: "right.bin", content: "ABAA", type: "application/octet-stream" },
    ]);

    await page.goto("/");
    await expect(page.locator("text=NEW COMPARISON")).toBeVisible();

    await page.getByRole("button", { name: /Hex Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=Hex Compare")).toBeVisible({ timeout: 5000 });

    const homeBtn = page.locator("button[title='Home']");
    await homeBtn.click();

    await expect(page.locator("text=NEW COMPARISON")).toBeVisible();
  });

  test("can switch between comparison types before comparing", async ({ page }) => {
    await page.goto("/");

    await page.getByRole("button", { name: /Text Compare/ }).click();
    await expect(page.locator("h3", { hasText: "Text Compare" })).toBeVisible();

    await page.getByRole("button", { name: /Table Compare/ }).click();
    await expect(page.locator("h3", { hasText: "Table Compare" })).toBeVisible();

    await page.getByRole("button", { name: /Picture Compare/ }).click();
    await expect(page.locator("h3", { hasText: "Picture Compare" })).toBeVisible();
  });
});
