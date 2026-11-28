import { test, expect, type Page } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

async function runCommand(page: Page, query: string, id: string) {
  await page.keyboard.press("ControlOrMeta+Shift+P");
  await page.getByTestId("command-palette-input").fill(query);
  await page.getByTestId(`palette-item-${id}`).click();
}

test.describe("Compare To: Select for Compare / Compare with Selected", () => {
  test("marks one file, then compares it with another file in a new tab", async ({ page }) => {
    await mockDirectoryPicker(page, [
      { name: "left-folder", files: { "alpha.txt": "one\ntwo\n", "beta.txt": "one\n2\n", "gamma.txt": "same\n" } },
      { name: "right-folder", files: { "alpha.txt": "one\ntwo\n", "beta.txt": "one\n2\n", "gamma.txt": "same\n" } },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    // Nothing marked yet: the compare command explains why it is disabled.
    await page.getByText("alpha.txt", { exact: true }).first().click();
    await page.keyboard.press("ControlOrMeta+Shift+P");
    await page.getByTestId("command-palette-input").fill("Compare with Selected");
    await expect(page.getByTestId("palette-item-folder.compareWithMarked")).toBeVisible();
    await expect(page.getByTestId("palette-item-folder.compareWithMarked")).toContainText(/Use Select for Compare/);
    await page.keyboard.press("Escape");

    await page.getByText("alpha.txt", { exact: true }).first().click();
    await runCommand(page, "Select for Compare", "folder.markForCompare");
    await expect(page.getByText(/Selected "alpha.txt" for compare/)).toBeVisible();

    await page.getByText("beta.txt", { exact: true }).first().click();
    await runCommand(page, "Compare with Selected", "folder.compareWithMarked");
    await expect(page.getByRole("tab", { name: /alpha\.txt ↔ beta\.txt/ })).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });
  });
});
