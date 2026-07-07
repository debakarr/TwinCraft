import { test, expect } from "@playwright/test";

test.describe("Home View", () => {
  test("loads with correct title", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveTitle("Beyond Compare");
  });

  test("displays all 11 comparison type buttons", async ({ page }) => {
    await page.goto("/");
    const typeButtons = page.locator(".grid button");
    await expect(typeButtons).toHaveCount(11);
  });

  test("clicking a comparison type selects it", async ({ page }) => {
    await page.goto("/");
    const textCompareBtn = page.getByRole("button", { name: /Text Compare/ });
    await textCompareBtn.click();
    const panel = page.locator("h3", { hasText: "Text Compare" });
    await expect(panel).toBeVisible();
  });

  test("Compare button is disabled when no paths entered", async ({ page }) => {
    await page.goto("/");
    const compareBtn = page.getByRole("button", { name: "Compare", exact: true });
    await expect(compareBtn).toBeDisabled();
  });

  test("theme toggle switches dark/light mode", async ({ page }) => {
    await page.goto("/");
    const html = page.locator("html");
    const initialDark = await html.evaluate((el) => el.classList.contains("dark"));

    const toggleBtn = page.locator("button[title='Toggle theme']");
    await toggleBtn.click();

    const afterToggle = await html.evaluate((el) => el.classList.contains("dark"));
    expect(afterToggle).toBe(!initialDark);
  });
});
