import { test, expect, type Page } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

/**
 * Install a picker mock that generates huge text fixtures inside the browser
 * context (avoids serializing tens of megabytes across Playwright IPC).
 */
async function mockGeneratedTextFiles(
  page: Page,
  config: {
    lineCount: number;
    longLines?: boolean;
    diffLines: number[];
    threeWay?: boolean;
  }
) {
  await mockSaveFilePicker(page, "save");
  await page.addInitScript((cfg) => {
    const makeContent = (side: "base" | "left" | "right") => {
      const diffSet = new Set(cfg.diffLines);
      const parts = new Array<string>(cfg.lineCount);
      const pad = cfg.longLines ? " " + "abcdefghij".repeat(26) : "";
      for (let i = 0; i < cfg.lineCount; i++) {
        const lineNo = i + 1;
        if (diffSet.has(lineNo)) {
          parts[i] = `DIFF_${side.toUpperCase()}_LINE_${lineNo}${pad}`;
        } else {
          parts[i] = `common line ${lineNo}${pad}`;
        }
      }
      return parts.join("\n") + "\n";
    };

    const specs = cfg.threeWay
      ? [
          { name: "left-large.txt", side: "left" as const },
          { name: "base-large.txt", side: "base" as const },
          { name: "right-large.txt", side: "right" as const },
        ]
      : [
          { name: "left-large.txt", side: "left" as const },
          { name: "right-large.txt", side: "right" as const },
        ];

    const queue = [...specs];
    window.showOpenFilePicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("File picker queue exhausted");
      const content = makeContent(next.side);
      const file = new File([content], next.name, { type: "text/plain" });
      return [
        {
          kind: "file",
          name: next.name,
          getFile: async () => file,
          createWritable: async () => {
            throw new Error("createWritable not implemented");
          },
        },
      ];
    };
  }, config);
}

async function openLargeTextCompare(
  page: Page,
  config: { lineCount: number; longLines?: boolean; diffLines: number[] }
) {
  await mockGeneratedTextFiles(page, config);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Virtualized Text Rendering", () => {
  test("opens a 200k-line diff with bounded DOM, jumps to last diff, and scrolls without blank windows", async ({
    page,
  }) => {
    const lineCount = 200_000;
    await openLargeTextCompare(page, {
      lineCount,
      diffLines: [2, 100_000, lineCount],
    });

    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 20_000 });
    await expect(grid).toHaveAttribute("role", "grid");
    await expect(grid).toHaveAttribute("aria-rowcount", String(lineCount));
    await expect(grid).toHaveAttribute("aria-colcount", "2");

    // Bounded DOM: far fewer than 250 rows mounted for a 200k-line file.
    const initialRowCount = await grid.locator('[role="row"]').count();
    expect(initialRowCount).toBeGreaterThan(15);
    expect(initialRowCount).toBeLessThan(250);
    await expect(grid.getByText("common line 1", { exact: true }).first()).toBeVisible();

    // Jump to last diff (Previous from diff 1 wraps to diff 3 at line 200,000).
    await page.locator("button[title^='Previous difference']").click();
    await expect(grid.getByText(`DIFF_LEFT_LINE_${lineCount}`)).toBeVisible({ timeout: 5_000 });
    await expect(grid.getByText(`DIFF_RIGHT_LINE_${lineCount}`)).toBeVisible();
    const bottomRowCount = await grid.locator('[role="row"]').count();
    expect(bottomRowCount).toBeGreaterThan(10);
    expect(bottomRowCount).toBeLessThan(250);

    // Scroll to the middle and assert content renders (no blank window).
    await grid.evaluate((el) => {
      el.scrollTop = Math.floor(el.scrollHeight / 2);
    });
    await expect(grid.locator('[role="row"]').first()).toBeVisible();
    const midVisibleText = await grid.innerText();
    expect(midVisibleText).toMatch(/common line \d+/);
    expect(await grid.locator('[role="row"]').count()).toBeLessThan(250);

    // Scroll back to top and assert row 1 is visible.
    await grid.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(grid.getByText("common line 1", { exact: true }).first()).toBeVisible();
  });

  test("preserves top visible line across wordWrap toggles and prevents wrapped row overlap after resize", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1200, height: 700 });
    await openLargeTextCompare(page, {
      lineCount: 600,
      longLines: true,
      diffLines: [5, 120, 500],
    });

    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 15_000 });

    // Scroll down to ~line 120
    await grid.evaluate((el) => {
      el.scrollTop = 120 * 21;
    });
    await page.waitForTimeout(100);

    const getTopVisibleRowIndex = () =>
      grid.evaluate((el) => {
        const gridTop = el.getBoundingClientRect().top;
        const rows = Array.from(el.querySelectorAll<HTMLElement>('[role="row"]'));
        let best = -1;
        let bestDist = Infinity;
        for (const r of rows) {
          const rect = r.getBoundingClientRect();
          if (rect.bottom > gridTop + 1) {
            const dist = Math.abs(rect.top - gridTop);
            if (dist < bestDist) {
              bestDist = dist;
              best = Number(r.dataset.rowIndex);
            }
          }
        }
        return best;
      });

    const beforeWrapTop = await getTopVisibleRowIndex();
    expect(beforeWrapTop).toBeGreaterThanOrEqual(115);
    expect(beforeWrapTop).toBeLessThanOrEqual(125);

    // Enable word wrap — top visible row must stay anchored.
    await page.locator("button[title='Toggle word wrap']").click();
    await page.waitForTimeout(150);

    const afterWrapTop = await getTopVisibleRowIndex();
    expect(Math.abs(afterWrapTop - beforeWrapTop)).toBeLessThanOrEqual(2);

    // Assert no vertical overlap between adjacent wrapped rows.
    const checkNoOverlap = () =>
      grid.evaluate((el) => {
        const rows = Array.from(el.querySelectorAll<HTMLElement>('[role="row"]'))
          .map((r) => ({
            index: Number(r.dataset.rowIndex),
            top: r.getBoundingClientRect().top,
            bottom: r.getBoundingClientRect().bottom,
            height: r.getBoundingClientRect().height,
          }))
          .sort((a, b) => a.index - b.index);
        for (let i = 0; i < rows.length - 1; i++) {
          if (rows[i + 1].index === rows[i].index + 1) {
            if (rows[i].bottom > rows[i + 1].top + 1) {
              return { ok: false, pair: [rows[i], rows[i + 1]] };
            }
          }
        }
        const maxH = Math.max(...rows.map((r) => r.height));
        return { ok: true, count: rows.length, maxH };
      });

    const wrapLayout = await checkNoOverlap();
    expect(wrapLayout.ok).toBe(true);
    expect(wrapLayout.maxH).toBeGreaterThan(30); // Long lines actually wrapped

    // Resize viewport narrower and confirm rows re-measure without overlap and keep anchor.
    await page.setViewportSize({ width: 760, height: 700 });
    await page.waitForTimeout(250);

    const resizedLayout = await checkNoOverlap();
    expect(resizedLayout.ok).toBe(true);
    const afterResizeTop = await getTopVisibleRowIndex();
    expect(Math.abs(afterResizeTop - beforeWrapTop)).toBeLessThanOrEqual(3);

    // Switch word wrap OFF — top visible row stays preserved.
    await page.locator("button[title='Toggle word wrap']").click();
    await page.waitForTimeout(150);
    const afterUnwrapTop = await getTopVisibleRowIndex();
    expect(Math.abs(afterUnwrapTop - afterResizeTop)).toBeLessThanOrEqual(2);
  });

  test("supports keyboard grid navigation without losing focus and Enter copies active row", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    const leftLines = Array.from({ length: 200 }, (_, i) => (i === 1 ? "LEFT_DIFF_2" : `line ${i + 1}`));
    const rightLines = Array.from({ length: 200 }, (_, i) => (i === 1 ? "RIGHT_DIFF_2" : `line ${i + 1}`));
    await mockFilePicker(page, [
      { name: "left.txt", content: leftLines.join("\n") },
      { name: "right.txt", content: rightLines.join("\n") },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("diff-live-region")).toContainText("Difference 1 of 1");

    // Focus grid and jump to End, then Home, verifying focus never drops.
    await grid.focus();
    await page.keyboard.press("End");
    await expect(grid.getByText("line 200").first()).toBeVisible();
    const focusedAfterEnd = await grid.evaluate((el) => document.activeElement === el);
    expect(focusedAfterEnd).toBe(true);

    await page.keyboard.press("Home");
    await expect(grid.getByText("line 1", { exact: true }).first()).toBeVisible();
    const focusedAfterHome = await grid.evaluate((el) => document.activeElement === el);
    expect(focusedAfterHome).toBe(true);

    // Move down to row index 1 (LEFT_DIFF_2 vs RIGHT_DIFF_2) and press Enter to copy.
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.locator("text=Line copied")).toBeVisible();
    await expect(page.locator("button[title='Save right']")).toBeEnabled();
  });

  test("virtualizes four-pane TextMergeView for large files and jumps to conflicts", async ({
    page,
  }) => {
    const lineCount = 50_000;
    await mockGeneratedTextFiles(page, {
      lineCount,
      diffLines: [lineCount - 5],
      threeWay: true,
    });
    await page.goto("/");
    await page.getByRole("button", { name: /Text Merge/ }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await browses.nth(2).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    const mergeGrid = page.getByTestId("text-merge-grid");
    await expect(mergeGrid).toBeVisible({ timeout: 20_000 });
    await expect(mergeGrid).toHaveAttribute("aria-colcount", "4");

    // Bounded DOM despite 50,000 lines across 4 panes.
    const mountedRows = await mergeGrid.locator('[role="row"]').count();
    expect(mountedRows).toBeGreaterThan(10);
    expect(mountedRows).toBeLessThan(250);

    // Jump directly to the conflict near line 49,995 and resolve it.
    await page.locator("button[title^='Next unresolved']").click();
    await expect(page.getByRole("button", { name: "Take Left" })).toBeVisible({ timeout: 5_000 });
    await page.getByRole("button", { name: "Take Left" }).click();
    await expect(page.locator("text=/No unresolved conflicts/")).toBeVisible();
  });

  test("maintains smooth frame pacing while scrolling a large diff and renders cleanly at 3 scroll positions (fixed & wrapped)", async ({
    page,
  }, testInfo) => {
    await openLargeTextCompare(page, {
      lineCount: 100_000,
      longLines: true,
      diffLines: [10, 50_000, 99_990],
    });
    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 20_000 });

    const metrics = await grid.evaluate(async (el) => {
      const steps = 20;
      const stepPx = Math.floor(el.scrollHeight / (steps + 1));
      const deltas: number[] = [];
      let prev = performance.now();
      for (let s = 1; s <= steps; s++) {
        el.scrollTop = s * stepPx;
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        const now = performance.now();
        deltas.push(now - prev);
        prev = now;
      }
      deltas.sort((a, b) => a - b);
      const medianMs = deltas[Math.floor(deltas.length / 2)];
      const mountedRows = el.querySelectorAll('[role="row"]').length;
      return { medianMs, maxMs: deltas[deltas.length - 1], mountedRows };
    });

    expect(metrics.mountedRows).toBeLessThan(250);
    expect(metrics.medianMs).toBeLessThan(perfBudget(50));

    // Visual check at 3 scroll positions (top, mid, bottom) in fixed and wrapped modes.
    const positions = [0, 0.5, 1] as const;
    for (const mode of ["fixed", "wrapped"] as const) {
      if (mode === "wrapped") {
        await page.locator("button[title='Toggle word wrap']").click();
        await page.waitForTimeout(100);
        await expect(page.getByTestId("layout-approximate-hint")).toBeVisible();
      }
      for (const frac of positions) {
        await grid.evaluate((el, f) => {
          el.scrollTop = Math.floor((el.scrollHeight - el.clientHeight) * f);
        }, frac);
        await page.waitForTimeout(60);
        const rowCount = await grid.locator('[role="row"]').count();
        expect(rowCount).toBeGreaterThan(5);
        expect(rowCount).toBeLessThan(250);
        await page.screenshot({ path: testInfo.outputPath(`virtual-${mode}-${frac}.png`) });
      }
    }
  });
});
