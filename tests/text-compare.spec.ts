import { test, expect } from "@playwright/test";
import { getSaved, mockFilePicker, mockSaveFilePicker } from "./helpers";

async function openTextCompare(
  page: import("@playwright/test").Page,
  left: string,
  right: string,
  save: "save" | "cancel" | "unsupported" = "save"
) {
  await mockSaveFilePicker(page, save);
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

  test("copy current block left to right, then save right writes merged file", async ({ page }) => {
    await openTextCompare(page, "L1\nL2\nL3", "R1\nL2\nR3");

    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // first diff block is auto-selected; copy it L→R
    await page.locator("button[title='Copy current block left to right']").click();
    await expect(page.locator("text=Block copied")).toBeVisible();

    // save right side and inspect the written file
    await page.locator("button[title='Save right']").click();
    await expect(page.locator("text=Saved right.txt")).toBeVisible();
    expect(await getSaved(page)).toEqual([{ name: "right.txt", content: "L1\nL2\nR3" }]);
    // only the right side had edits
    await expect(page.locator("button[title='Save left']")).toBeDisabled();
  });

  test("center gutter arrow copies a single line", async ({ page }) => {
    await openTextCompare(page, "L1\nL2\nL3", "R1\nL2\nR3");

    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // First gutter arrow = row 0 (L1 vs R1): copy just that line L→R.
    await page.locator("button[title='Copy this line left to right']").first().click();
    await expect(page.locator("text=Line copied")).toBeVisible();

    await page.locator("button[title='Save right']").click();
    await expect(page.locator("text=Saved right.txt")).toBeVisible();
    expect((await getSaved(page))[0].content).toBe("L1\nL2\nR3");
  });

  test("copy whole file left to right makes sides identical and saves exact copy", async ({ page }) => {
    const leftContent = "alpha\nbeta one\ngamma\nextra-left";
    await openTextCompare(page, leftContent, "alpha\nbeta TWO\ndelta");

    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    await page.locator("button[title='Copy whole file left to right']").click();
    await expect(page.locator("text=Whole file copied left")).toBeVisible();

    await page.locator("button[title='Save right']").click();
    await expect(page.locator("text=Saved right.txt")).toBeVisible();
    expect((await getSaved(page))[0].content).toBe(leftContent);
  });

  test("cancelling the save dialog neither downloads nor clears unsaved state", async ({ page }) => {
    await openTextCompare(page, "L1\nL2", "R1\nL2", "cancel");
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });
    await page.locator("button[title='Copy current block left to right']").click();

    let downloaded = false;
    page.on("download", () => (downloaded = true));
    await page.locator("button[title='Save right']").click();
    await page.waitForTimeout(500);
    expect(downloaded).toBe(false);
    await expect(page.locator("button[title='Save right']")).toBeEnabled();
    await expect(page.locator("text=/Saved|Downloaded/")).toHaveCount(0);
  });

  test("falls back to a download when the save API is unavailable", async ({ page }) => {
    await openTextCompare(page, "L1\nL2\n", "R1\nL2\n", "unsupported");
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });
    await page.locator("button[title='Copy current block left to right']").click();

    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator("button[title='Save right']").click(),
    ]);
    expect(download.suggestedFilename()).toBe("right.txt");
    const fs = await import("node:fs");
    const file = test.info().outputPath("right.txt");
    await download.saveAs(file);
    expect(fs.readFileSync(file, "utf8")).toBe("L1\nL2\n");
  });

  test("changing a compare option with unsaved edits asks before discarding them", async ({ page }) => {
    await openTextCompare(page, "L1\nL2", "R1\nL2");
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });
    await page.locator("button[title='Copy current block left to right']").click();

    page.once("dialog", (d) => d.dismiss());
    await page.locator("button[title='Ignore case']").click();
    // Dismissed: edits kept, option unchanged
    await expect(page.locator("button[title='Save right']")).toBeEnabled();

    page.once("dialog", (d) => d.accept());
    await page.locator("button[title='Ignore case']").click();
    await expect(page.locator("button[title='Save right']")).toBeDisabled();
  });
});
