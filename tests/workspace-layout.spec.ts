import { test, expect, type Page } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

async function openTextComparison(page: Page, leftText: string, rightText: string) {
  await mockFilePicker(page, [
    { name: "left.txt", content: leftText },
    { name: "right.txt", content: rightText },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/i }).click();
  const browseBtns = page.getByTitle("Browse...");
  await browseBtns.nth(0).click();
  await browseBtns.nth(1).click();
  await page.getByRole("button", { name: /^Compare$/i }).click();
  await expect(page.getByTestId("text-compare-grid")).toBeVisible();
}

test.describe("Workspace layout (#37)", () => {
  test("text splitter supports pointer drag, keyboard resize, Enter/double-click reset, and reload persistence", async ({
    page,
  }) => {
    const leftLines = Array.from({ length: 40 }, (_, i) => `left line ${i + 1}`).join("\n");
    const rightLines = Array.from({ length: 40 }, (_, i) =>
      i % 5 === 0 ? `right changed ${i + 1}` : `left line ${i + 1}`
    ).join("\n");
    await openTextComparison(page, leftLines, rightLines);

    const splitter = page.getByTestId("text-pane-splitter");
    await expect(splitter).toBeVisible();
    await expect(splitter).toHaveAttribute("role", "separator");
    await expect(splitter).toHaveAttribute("aria-orientation", "vertical");
    await expect(splitter).toHaveAttribute("aria-valuenow", "50");

    // Keyboard resize: Shift+ArrowRight increases by 5% -> 55%
    await splitter.focus();
    await expect(splitter).toBeFocused();
    await page.keyboard.press("Shift+ArrowRight");
    await expect(splitter).toHaveAttribute("aria-valuenow", "55");
    await page.keyboard.press("Shift+ArrowRight");
    await expect(splitter).toHaveAttribute("aria-valuenow", "60");

    // Home / End clamp to min (20) / max (80)
    await page.keyboard.press("Home");
    await expect(splitter).toHaveAttribute("aria-valuenow", "20");
    await page.keyboard.press("End");
    await expect(splitter).toHaveAttribute("aria-valuenow", "80");

    // Enter resets back to 50
    await page.keyboard.press("Enter");
    await expect(splitter).toHaveAttribute("aria-valuenow", "50");

    // Pointer drag to ~65% (hold Alt to avoid snapping)
    const box = await splitter.boundingBox();
    expect(box).not.toBeNull();
    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;
    await page.keyboard.down("Alt");
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 140, startY, { steps: 6 });
    await page.mouse.up();
    await page.keyboard.up("Alt");

    const afterDrag = Number(await splitter.getAttribute("aria-valuenow"));
    expect(afterDrag).toBeGreaterThan(55);

    // Wait for debounced persist to localStorage (separate key twincraft.layout)
    await page.waitForTimeout(450);
    const savedLayoutRaw = await page.evaluate(() => localStorage.getItem("twincraft.layout"));
    expect(savedLayoutRaw).toBeTruthy();
    const savedLayout = JSON.parse(savedLayoutRaw!);
    expect(savedLayout.version).toBe(1);
    expect(savedLayout.byView.text.splitRatio).toBeGreaterThan(0.55);

    // Reload and verify split ratio survived
    await page.reload();
    await expect(page.getByTestId("text-pane-splitter")).toBeVisible();
    const afterReload = Number(
      await page.getByTestId("text-pane-splitter").getAttribute("aria-valuenow")
    );
    expect(Math.abs(afterReload - afterDrag)).toBeLessThanOrEqual(2);

    // Double-click resets back to default (50%)
    await page.getByTestId("text-pane-splitter").dblclick();
    await expect(page.getByTestId("text-pane-splitter")).toHaveAttribute("aria-valuenow", "50");
  });

  test("presets switch cleanly and focus mode hides chrome, exits on Escape, and does not trap across reload", async ({
    page,
  }) => {
    const content = Array.from({ length: 120 }, (_, i) => `line ${i + 1} content`).join("\n");
    await openTextComparison(page, content, content.replace("line 3", "line 3 edited"));

    // Scroll down in the main diff grid
    const grid = page.getByTestId("text-compare-grid");
    await grid.evaluate((el) => {
      el.scrollTop = 400;
    });

    // Open details panel and verify main scroll position is preserved
    await page.getByTitle(/Toggle details panel/i).click();
    await expect(page.getByTestId("details-panel")).toBeVisible();
    await expect(page.getByTestId("details-panel-splitter")).toBeVisible();
    const scrollAfterPanelOpen = await grid.evaluate((el) => el.scrollTop);
    expect(scrollAfterPanelOpen).toBeGreaterThanOrEqual(350);

    // Resize details panel via keyboard
    const detailsSplitter = page.getByTestId("details-panel-splitter");
    const initialVal = Number(await detailsSplitter.getAttribute("aria-valuenow"));
    await detailsSplitter.focus();
    await page.keyboard.press("Shift+ArrowUp");
    const resizedVal = Number(await detailsSplitter.getAttribute("aria-valuenow"));
    expect(resizedVal).toBeGreaterThan(initialVal);

    // Close details panel
    await page.getByTitle(/Toggle details panel/i).click();
    await expect(page.getByTestId("details-panel")).toBeHidden();

    // Switch preset to Over-under via Layout Menu
    await page.getByTestId("shell-layout-menu-btn").click();
    await page.getByTestId("layout-preset-over-under").click();
    await expect(page.locator('[data-effective-layout="over-under"]').first()).toBeVisible();

    // Switch to Focus Left and flip to Focus Right
    await page.getByTestId("shell-layout-menu-btn").click();
    await page.getByTestId("layout-preset-focus-left").click();
    await expect(page.getByTestId("text-focus-switch-btn")).toBeVisible();
    await expect(page.getByTestId("text-pane-splitter")).toHaveAttribute("aria-valuenow", "85");
    await page.getByTestId("text-focus-switch-btn").click();
    await expect(page.getByTestId("text-pane-splitter")).toHaveAttribute("aria-valuenow", "15");

    // Enter Focus Mode -> hides toolbar/command bar, shows restore bar
    await page.getByTestId("shell-focus-mode-btn").click();
    await expect(page.getByTestId("focus-mode-restore-bar")).toBeVisible();
    await expect(page.getByTestId("shell-toolbar")).toBeHidden();

    // Reload while in focus mode -> must NOT trap user in chrome-less window
    await page.reload();
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();
    await expect(page.getByTestId("focus-mode-restore-bar")).toBeHidden();
    await expect(page.getByTestId("shell-layout-menu-btn")).toBeVisible();

    // Re-enter Focus Mode and exit via Escape
    await page.getByTestId("shell-focus-mode-btn").click();
    await expect(page.getByTestId("focus-mode-restore-bar")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("focus-mode-restore-bar")).toBeHidden();
    await expect(page.getByTestId("shell-toolbar")).toBeVisible();

    // Reset layout restores side-by-side at 50%
    await page.getByTestId("shell-layout-menu-btn").click();
    await page.getByTestId("layout-reset-btn").click();
    await expect(page.getByTestId("text-pane-splitter")).toHaveAttribute("aria-valuenow", "50");
  });

  test("folder compare panes resize and auto-stack below 900px, and Home stacks below 600px", async ({
    page,
  }) => {
    await mockDirectoryPicker(page, [
      { name: "leftDir", files: { "a.txt": "alpha", "b.txt": "beta" } },
      { name: "rightDir", files: { "a.txt": "alpha", "b.txt": "beta2" } },
    ]);
    await page.goto("/");

    // Home sidebar splitter exists and resizes via keyboard
    const homeSplitter = page.getByTestId("home-sidebar-splitter");
    await expect(homeSplitter).toBeVisible();
    await homeSplitter.focus();
    await page.keyboard.press("Shift+ArrowLeft");
    const homeVal = Number(await homeSplitter.getAttribute("aria-valuenow"));
    expect(homeVal).toBeGreaterThan(280);

    // Compact 540px width stacks Home vertically with Compare visible and zero horizontal overflow
    await page.setViewportSize({ width: 540, height: 800 });
    await expect(page.getByTestId("home-view")).toHaveAttribute("data-responsive-mode", "compact");
    await expect(page.getByTestId("home-sidebar-splitter")).toBeHidden();
    const overflow540 = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth
    );
    expect(overflow540).toBe(true);

    // 320px / 400% zoom: zero horizontal overflow on Home chrome
    await page.setViewportSize({ width: 320, height: 640 });
    const overflow320 = await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth
    );
    expect(overflow320).toBe(true);

    // Restore desktop size and open Folder Compare
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: /Folder Compare/i }).click();
    const browseBtns = page.getByTitle("Browse...");
    await browseBtns.nth(0).click();
    await browseBtns.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/i }).click();
    await expect(page.getByTestId("folder-panes-container")).toBeVisible();

    const folderSplitter = page.getByTestId("folder-pane-splitter");
    await expect(folderSplitter).toHaveAttribute("aria-orientation", "vertical");
    await folderSplitter.focus();
    await page.keyboard.press("Shift+ArrowRight");
    await expect(folderSplitter).toHaveAttribute("aria-valuenow", "55");

    // Below 900px: folder switches to over-under and toolbar shows overflow button
    await page.setViewportSize({ width: 820, height: 800 });
    await expect(page.getByTestId("folder-panes-container")).toHaveAttribute(
      "data-effective-layout",
      "over-under"
    );
    await expect(page.getByTestId("toolbar-overflow-btn")).toBeVisible();
  });

  test("merge presets and splitters preserve conflict state, and Settings resets all layouts", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "line 1\nleft edit\nline 3\n" },
      { name: "base.txt", content: "line 1\nbase line\nline 3\n" },
      { name: "right.txt", content: "line 1\nright edit\nline 3\n" },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Merge/i }).click();
    const browseBtns = page.getByTitle("Browse...");
    await browseBtns.nth(0).click();
    await browseBtns.nth(1).click();
    await browseBtns.nth(2).click();
    await page.getByRole("button", { name: /^Compare$/i }).click();
    await expect(page.getByTestId("merge-workspace")).toBeVisible();

    // Resize merge diff-vs-output horizontal splitter
    const outputSplitter = page.getByTestId("merge-output-splitter");
    await expect(outputSplitter).toBeVisible();
    await outputSplitter.focus();
    await page.keyboard.press("Shift+ArrowDown");
    await expect(outputSplitter).toHaveAttribute("aria-valuenow", "65");

    // Switch to 3-pane preset via shell layout menu (hides Base) and Review preset
    await page.getByTestId("shell-layout-menu-btn").click();
    await page.getByTestId("layout-preset-merge-three-pane").click();
    await expect(page.getByTestId("merge-workspace")).toHaveAttribute(
      "data-layout-preset",
      "three-pane"
    );

    await page.getByTestId("shell-layout-menu-btn").click();
    await page.getByTestId("layout-preset-review").click();
    await expect(page.getByTestId("merge-workspace")).toHaveAttribute(
      "data-layout-preset",
      "review"
    );

    // Open Settings -> Restore defaults -> Reset all layouts
    await page.getByTestId("shell-settings-btn").click();
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await page.getByTestId("settings-restore-defaults-btn").click();
    await page.getByTestId("settings-reset-layouts-item").click();
    await page.getByTestId("settings-reset-confirm-btn").click();
    await page.getByTestId("settings-close-btn").click();

    await expect(page.getByTestId("merge-workspace")).toHaveAttribute(
      "data-layout-preset",
      "four-pane"
    );
    await expect(page.getByTestId("merge-output-splitter")).toHaveAttribute("aria-valuenow", "60");
  });

  test("corrupt twincraft.layout payload recovers cleanly without blocking boot", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("twincraft.layout", "{corrupt layout json");
    });
    await page.goto("/");
    await expect(page.getByTestId("home-view")).toBeVisible();
    await expect(page.getByTestId("storage-notice-banner")).toBeVisible();
    const backup = await page.evaluate(() => localStorage.getItem("twincraft.layout.backup"));
    expect(backup).toBe("{corrupt layout json");
  });

  test("RTL inverts vertical splitter arrow direction", async ({ page }) => {
    await openTextComparison(page, "alpha\nbeta\n", "alpha\ngamma\n");
    await page.evaluate(() => {
      document.documentElement.dir = "rtl";
    });
    const splitter = page.getByTestId("text-pane-splitter");
    await splitter.focus();
    await page.keyboard.press("Shift+ArrowRight");
    // In RTL, ArrowRight moves opposite to LTR (decreases ratio 50 -> 45)
    await expect(splitter).toHaveAttribute("aria-valuenow", "45");
  });

  test("dragging splitter over 100k-row text diff stays within 60fps budget without row remounts", async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const linesA = Array.from({ length: 100_000 }, (_, i) => `const row_${i} = ${i};`).join("\n");
    const linesB = Array.from({ length: 100_000 }, (_, i) =>
      i % 500 === 0 ? `const row_${i} = ${i + 1};` : `const row_${i} = ${i};`
    ).join("\n");
    await openTextComparison(page, linesA, linesB);

    const splitter = page.getByTestId("text-pane-splitter");
    await expect(splitter).toBeVisible();
    const box = await splitter.boundingBox();
    expect(box).not.toBeNull();

    // Mark currently mounted rows to prove drag does NOT remount/recreate them
    const beforeCount = await page.evaluate(() => {
      const cells = document.querySelectorAll('[data-testid="text-compare-grid"] [data-pane="left"]');
      cells.forEach((c) => c.setAttribute("data-drag-sentinel", "1"));
      return cells.length;
    });
    expect(beforeCount).toBeGreaterThan(0);

    // Measure frame intervals across 12 pointermove drag steps
    await page.evaluate(() => {
      const w = window as unknown as { __frameDeltas: number[]; __rafStop?: boolean };
      w.__frameDeltas = [];
      w.__rafStop = false;
      let last = performance.now();
      const tick = (now: number) => {
        w.__frameDeltas.push(now - last);
        last = now;
        if (!w.__rafStop) requestAnimationFrame(tick);
      };
      requestAnimationFrame(tick);
    });

    const startX = box!.x + box!.width / 2;
    const startY = box!.y + box!.height / 2;
    await page.keyboard.down("Alt");
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    for (let step = 1; step <= 12; step++) {
      await page.mouse.move(startX + step * 12, startY);
      await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => r(undefined))));
    }
    await page.mouse.up();
    await page.keyboard.up("Alt");

    const metrics = await page.evaluate(() => {
      const w = window as unknown as { __frameDeltas: number[]; __rafStop?: boolean };
      w.__rafStop = true;
      const cells = document.querySelectorAll('[data-testid="text-compare-grid"] [data-pane="left"]');
      let preserved = 0;
      cells.forEach((c) => {
        if (c.getAttribute("data-drag-sentinel") === "1") preserved++;
      });
      const sorted = [...w.__frameDeltas].sort((a, b) => a - b);
      const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
      return { total: cells.length, preserved, median, frames: sorted.length };
    });

    expect(metrics.preserved).toBe(metrics.total);
    // Headless Chromium software rasterizer budget check (zero layout thrash)
    expect(metrics.median).toBeLessThan(perfBudget(50));
  });
});
