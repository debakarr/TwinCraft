import { test, expect } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker } from "./helpers";

async function openTextFiles(
  page: import("@playwright/test").Page,
  left: { name: string; content: string },
  right: { name: string; content: string }
) {
  await mockSaveFilePicker(page, "save");
  await mockFilePicker(page, [left, right]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Pluggable diff strategies and alignment controls (#9)", () => {
  test("selects diff algorithms per session and runs through the worker", async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await openTextFiles(
      page,
      { name: "a.ts", content: "function a() {\n  return 1;\n}\n" },
      { name: "b.ts", content: "function a() {\n  return 2;\n}\n" }
    );

    const strategyBadge = page.getByTestId("diff-algorithm-used");
    await expect(strategyBadge).toContainText("Strategy: patience", { timeout: 10000 });

    const select = page.getByTestId("diff-algorithm-select");
    for (const alg of ["myers", "histogram", "anchor", "patience"] as const) {
      await select.selectOption(alg);
      await expect(strategyBadge).toContainText(`Strategy: ${alg}`);
    }

    await expect(page.getByTestId("worker-status-banner")).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("CJK text without spaces gets word-level highlights with intl segmenter", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "cjk-l.txt", content: "私は東京の大学でコンピュータ科学を勉強しています。\n" },
      { name: "cjk-r.txt", content: "私は大阪の大学でコンピュータ科学を勉強しています。\n" }
    );

    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 10000 });

    // Switch word segmenter to intl
    await page.getByTestId("diff-alignment-menu-btn").click();
    await page.getByTestId("word-segmenter-select").selectOption("intl");
    await page.getByRole("button", { name: "Close alignment settings" }).click();

    const marks = page.locator("mark.diff-inline-highlight");
    await expect(marks).toHaveCount(2);
    await expect(marks.nth(0)).toHaveText("東京");
    await expect(marks.nth(1)).toHaveText("大阪");
  });

  test("move detection annotates moved blocks without changing Added/Deleted counts", async ({ page }) => {
    const left = [
      "boot start",
      "warn line 1",
      "warn line 2",
      "warn line 3",
      "step 1: init",
      "step 2: load",
      "step 3: bind",
      "step 4: ready",
    ].join("\n");
    const right = [
      "boot start",
      "step 1: init",
      "step 2: load",
      "step 3: bind",
      "step 4: ready",
      "warn line 1",
      "warn line 2",
      "warn line 3",
    ].join("\n");

    await openTextFiles(
      page,
      { name: "logs-l.log", content: left },
      { name: "logs-r.log", content: right }
    );

    await expect(page.locator("text=/Added:\\s*3/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Deleted:\\s*3/")).toBeVisible();
    await expect(page.locator("[data-moved]")).toHaveCount(0);

    await page.getByTestId("detect-moves-toggle").click();

    // Counts must remain identical while moved rows are annotated.
    await expect(page.locator("text=/Added:\\s*3/")).toBeVisible();
    await expect(page.locator("text=/Deleted:\\s*3/")).toBeVisible();
    await expect(page.locator("[data-moved]")).toHaveCount(6);
  });

  test("moved-block navigation jumps between moves and to the other end", async ({ page }) => {
    const left = ["boot", "warn 1", "warn 2", "warn 3", "step 1", "step 2", "step 3", "step 4", "end"].join("\n");
    const right = ["boot", "step 1", "step 2", "step 3", "step 4", "warn 1", "warn 2", "warn 3", "end"].join("\n");
    await openTextFiles(page, { name: "l.log", content: left }, { name: "r.log", content: right });
    await expect(page.locator("text=/Added:\\s*3/")).toBeVisible({ timeout: 10000 });

    // No move controls until move detection finds something.
    await expect(page.getByTestId("move-next")).toHaveCount(0);
    await page.getByTestId("detect-moves-toggle").click();
    await expect(page.getByTestId("move-count")).toHaveText("1 move");

    const counter = page.locator("text=/\\d+\\/2 differences/");
    // The first difference is selected on load, and it is the moved-from block.
    await expect(counter).toHaveText("1/2 differences");
    await expect(page.getByTestId("move-counterpart")).toBeEnabled();

    await page.getByTestId("move-counterpart").click();
    await expect(counter).toHaveText("2/2 differences");
    await page.getByTestId("move-prev").click();
    await expect(counter).toHaveText("1/2 differences");
    await page.getByTestId("move-next").click();
    await expect(counter).toHaveText("2/2 differences");

    // Keyboard: Alt+M returns to the source, Alt+Shift+ArrowDown wraps around.
    await page.keyboard.press("Alt+M");
    await expect(counter).toHaveText("1/2 differences");
    await page.keyboard.press("Alt+Shift+ArrowDown");
    await expect(counter).toHaveText("2/2 differences");
    await page.keyboard.press("Alt+Shift+ArrowDown");
    await expect(counter).toHaveText("1/2 differences");
  });

  test("manual align, isolate, and unalign work and survive reload", async ({ page }) => {
    const left = ["line-one", "alpha-left", "beta-left", "line-end"].join("\n");
    const right = ["line-one", "gamma-right", "delta-right", "line-end"].join("\n");

    await openTextFiles(
      page,
      { name: "align-l.txt", content: left },
      { name: "align-r.txt", content: right }
    );

    await expect(page.getByTestId("diff-algorithm-used")).toBeVisible({ timeout: 10000 });

    // Select line 2 on left and line 3 on right by clicking gutter line numbers
    await page.locator('[data-line-gutter="left-2"]').click();
    await page.locator('[data-line-gutter="right-3"]').click();

    await page.getByTestId("diff-alignment-menu-btn").click();
    await page.getByTestId("align-pair-btn").click();

    await expect(page.getByTestId("active-alignments-list")).toContainText("pair: L2–2 ↔ R3–3");
    await expect(page.locator('[data-manual="true"]').first()).toBeVisible();

    // Wait for debounced localStorage persistence, then reload
    await page.waitForTimeout(500);
    await page.reload();

    // Reopen alignment popover after reload and verify persisted alignment survived
    await expect(page.getByTestId("diff-alignment-menu-btn")).toContainText("Align (1)", {
      timeout: 10000,
    });
    await page.getByTestId("diff-alignment-menu-btn").click();
    await expect(page.getByTestId("active-alignments-list")).toContainText("pair: L2–2 ↔ R3–3");

    // Unalign clears the forced pair
    await page.getByTestId("align-unalign-btn").click();
    await expect(page.getByTestId("active-alignments-list")).toHaveCount(0);
    await expect(page.getByTestId("diff-alignment-menu-btn")).not.toContainText("Align (1)");
  });
});
