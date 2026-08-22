import { test, expect } from "@playwright/test";
import { mockFilePicker } from "./helpers";

async function openTextCompare(page: import("@playwright/test").Page, left: string, right: string) {
  await mockFilePicker(page, [
    { name: "left.txt", content: left },
    { name: "right.txt", content: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Text Compare", () => {
  test("compares two text files and shows diffs", async ({ page }) => {
    await openTextCompare(page, "Hello World\nThis is line 2\nLine 3 is different\nLine 4", "Hello World\nThis is line 2\nLine 3 has changed\nLine 4\nLine 5 new");

    await expect(page.locator("text=Equal:")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Modified:/")).toBeVisible();
    await expect(page.locator("text=/Added:/")).toBeVisible();
  });

  test("shows correct line counts for identical files", async ({ page }) => {
    await openTextCompare(page, "line1\nline2\nline3", "line1\nline2\nline3");

    await expect(page.locator("text=/Equal:\\s*\\d+/")).toBeVisible({ timeout: 10000 });
    const equalText = await page.locator("text=/Equal:\\s*\\d+/").textContent();
    expect(equalText).toMatch(/Equal:\s*3/);
  });

  test("navigate to next difference", async ({ page }) => {
    await openTextCompare(page, "same\ndifferent left\nsame\nanother diff left", "same\ndifferent right\nsame\nanother diff right");

    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    const nextBtn = page.locator("button[title^='Next difference']");
    await nextBtn.click();
  });
});
