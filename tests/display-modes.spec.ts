import { test, expect, type Page } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker } from "./helpers";

async function openTextFiles(
  page: Page,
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

async function openGeneratedLargeDiff(page: Page, lineCount: number, diffLines: number[]) {
  await mockSaveFilePicker(page, "save");
  await page.addInitScript(
    (cfg) => {
      const makeContent = (side: "left" | "right") => {
        const diffSet = new Set(cfg.diffLines);
        const parts = new Array<string>(cfg.lineCount);
        for (let i = 0; i < cfg.lineCount; i++) {
          const lineNo = i + 1;
          parts[i] = diffSet.has(lineNo)
            ? `DIFF_${side.toUpperCase()}_${lineNo}`
            : `equal line ${lineNo}`;
        }
        return parts.join("\n") + "\n";
      };
      const queue = [
        { name: "left-big.txt", side: "left" as const },
        { name: "right-big.txt", side: "right" as const },
      ];
      window.showOpenFilePicker = async () => {
        const next = queue.shift();
        if (!next) throw new Error("Picker queue exhausted");
        const file = new File([makeContent(next.side)], next.name, { type: "text/plain" });
        return [
          {
            kind: "file",
            name: next.name,
            getFile: async () => file,
            createWritable: async () => {
              throw new Error("not implemented");
            },
          },
        ];
      };
    },
    { lineCount, diffLines }
  );
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Text display modes, over-under layout, and detail panels (#10)", () => {
  test("supports side-by-side and over-under layouts, shared H-scroll, keyboard row nav, and narrow auto-switch", async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.setViewportSize({ width: 1280, height: 760 });
    const left = Array.from({ length: 30 }, (_, i) =>
      i === 3 ? `LEFT_CHANGE_${i + 1} ${"x".repeat(120)}` : `common line ${i + 1}`
    ).join("\n");
    const right = Array.from({ length: 30 }, (_, i) =>
      i === 3 ? `RIGHT_CHANGE_${i + 1} ${"y".repeat(120)}` : `common line ${i + 1}`
    ).join("\n");

    await openTextFiles(page, { name: "a.ts", content: left }, { name: "b.ts", content: right });
    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-layout="side-by-side"]').first()).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("side-by-side-light.png") });

    // Switch to Over-Under layout
    await page.getByTestId("layout-toggle-btn").click();
    await expect(page.locator('[data-layout="over-under"]').first()).toBeVisible();
    await expect(page.getByTestId("shared-hscroll")).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("over-under-light.png") });

    // Dark theme visual check in over-under
    await page.locator("button[title*='theme' i], button[aria-label*='theme' i]").first().click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.screenshot({ path: testInfo.outputPath("over-under-dark.png") });

    // Keyboard navigation moves by logical row
    await grid.focus();
    await page.keyboard.press("Home");
    await expect(grid.locator('[role="row"][data-row-index="0"]')).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await page.keyboard.press("ArrowDown");
    await expect(grid.locator('[role="row"][data-row-index="1"]')).toHaveAttribute(
      "aria-selected",
      "true"
    );

    // Reset display settings (unpin layout) and resize narrow -> auto switches to over-under
    await page.getByTestId("display-settings-btn").click();
    await page.getByTestId("display-reset-btn").click();
    await page.getByRole("button", { name: "Close display settings" }).click();
    await expect(page.locator('[data-layout="side-by-side"]').first()).toBeVisible();

    await page.setViewportSize({ width: 560, height: 760 });
    await expect(page.locator('[data-effective-layout="over-under"]')).toBeVisible({ timeout: 5_000 });

    expect(errors).toEqual([]);
  });

  test("collapses/expands differences, context, same, and none modes while preserving scroll & persisting contextLines", async ({
    page,
  }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const leftLines = Array.from({ length: 120 }, (_, i) =>
      i === 10 ? "LEFT_DIFF_11" : i === 90 ? "LEFT_DIFF_91" : `same line ${i + 1}`
    );
    const rightLines = Array.from({ length: 120 }, (_, i) =>
      i === 10 ? "RIGHT_DIFF_11" : i === 90 ? "RIGHT_DIFF_91" : `same line ${i + 1}`
    );

    await openTextFiles(
      page,
      { name: "f.txt", content: leftLines.join("\n") },
      { name: "f.txt", content: rightLines.join("\n") }
    );
    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 10_000 });

    // Switch to Differences mode with 2 context lines
    await page.getByTestId("visibility-mode-select").selectOption("differences");
    await page.getByTestId("context-lines-input").fill("2");
    await expect(page.locator('[data-collapsed-count]').first()).toBeVisible();
    await expect(grid.getByText("LEFT_DIFF_11")).toBeVisible();

    // Expand down on the middle collapsed marker and verify scroll does not jump wildly
    const midMarker = page.locator('[data-collapsed-from="13"]').first();
    await expect(midMarker).toBeVisible();
    const scrollBefore = await grid.evaluate((el) => el.scrollTop);
    await page.getByTestId("expand-down-13-87").click();
    await expect(grid.getByText("same line 14").first()).toBeVisible();
    const scrollAfter = await grid.evaluate((el) => el.scrollTop);
    expect(Math.abs(scrollAfter - scrollBefore)).toBeLessThan(60);

    // Context mode: only active diff expanded; navigating Next diff expands diff #2
    await page.getByTestId("visibility-mode-select").selectOption("context");
    await page.screenshot({ path: testInfo.outputPath("context-mode-light.png") });
    await page.locator("button[title^='Next difference']").click();
    await expect(grid.getByText("LEFT_DIFF_91")).toBeVisible({ timeout: 5_000 });

    // Same mode collapses changed lines; None mode collapses everything
    await page.getByTestId("visibility-mode-select").selectOption("same");
    await expect(page.locator('[data-collapsed-count="1"]').first()).toBeVisible();

    await page.getByTestId("visibility-mode-select").selectOption("none");
    await expect(page.getByTestId("collapsed-row-0-119")).toBeVisible();
    await page.getByTestId("expand-all-0-119").click();
    await expect(grid.getByText("same line 1", { exact: true }).first()).toBeVisible();

    // Set differences + contextLines=4, reload, verify persisted per session
    await page.getByTestId("visibility-mode-select").selectOption("differences");
    await page.getByTestId("context-lines-input").fill("4");
    await page.waitForTimeout(500);
    await page.reload();
    await expect(page.getByTestId("visibility-mode-select")).toHaveValue("differences", {
      timeout: 10_000,
    });
    await expect(page.getByTestId("context-lines-input")).toHaveValue("4");

    expect(errors).toEqual([]);
  });

  test("shows visible whitespace glyphs for spaces, tabs, NBSP, and CRLF/LF/CR without affecting copied text", async ({
    page,
  }) => {
    const leftContent = "a b\tc\u00a0d\r\nsecond\nthird\rfourth";
    const rightContent = "a b\tc\u00a0d\r\nsecond\nthird\rfourth";

    await openTextFiles(
      page,
      { name: "ws.txt", content: leftContent },
      { name: "ws.txt", content: rightContent }
    );
    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 10_000 });

    await page.getByTestId("whitespace-toggle-btn").click();
    await expect(page.locator('[data-ws="space"]').first()).toBeVisible();
    await expect(page.locator('[data-ws="tab"]').first()).toBeVisible();
    await expect(page.locator('[data-ws="nbsp"]').first()).toBeVisible();
    await expect(page.locator('[data-ws-eol="crlf"]').first()).toBeVisible();
    await expect(page.locator('[data-ws-eol="lf"]').first()).toBeVisible();
    await expect(page.locator('[data-ws-eol="cr"]').first()).toBeVisible();

    // Verify selecting the line yields authentic whitespace (no glyph characters)
    const selectedText = await page.evaluate(() => {
      const cell = document.querySelector('[data-row-index="0"] [data-pane="left"] .whitespace-pre');
      if (!cell) return null;
      const range = document.createRange();
      range.selectNodeContents(cell);
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      return sel?.toString() ?? "";
    });
    expect(selectedText).toBe("a b\tc\u00a0d");
    expect(selectedText).not.toMatch(/[·→⍽␍␊]/);
  });

  test("overview map hides below threshold, renders 100k lines without scroll redraws, and supports click-to-jump", async ({
    page,
  }) => {
    // Small file (< 200 lines): overview map hidden by default
    await openTextFiles(
      page,
      { name: "small.txt", content: "a\nb\nc\n" },
      { name: "small.txt", content: "a\nB\nc\n" }
    );
    await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("overview-map")).toHaveCount(0);

    // Clear saved session state so Home opens cleanly for the 100k-line comparison
    await page.evaluate(() => localStorage.clear());

    // 100k-line file: overview map visible, zero canvas redraws on scroll, click-to-jump works
    await openGeneratedLargeDiff(page, 100_000, [100, 50_000, 99_900]);
    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 20_000 });

    const map = page.getByTestId("overview-map");
    const canvas = page.getByTestId("overview-map-canvas");
    await expect(map).toBeVisible();
    await expect(canvas).toHaveAttribute("data-redraw-count", /\d+/);

    const redrawsBefore = Number(await canvas.getAttribute("data-redraw-count"));
    // Scroll grid several times — canvas must NOT redraw
    await grid.evaluate((el) => {
      el.scrollTop = 10_000;
    });
    await page.waitForTimeout(80);
    await grid.evaluate((el) => {
      el.scrollTop = 500_000;
    });
    await page.waitForTimeout(80);
    const redrawsAfter = Number(await canvas.getAttribute("data-redraw-count"));
    expect(redrawsAfter).toBe(redrawsBefore);

    // Click near bottom (99.9%) of overview map to jump near line 99,900
    const box = await map.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.click(box!.x + box!.width / 2, box!.y + box!.height * 0.999);
    await expect(grid.getByText("DIFF_LEFT_99900")).toBeVisible({ timeout: 5_000 });
  });

  test("details panels show text/hex/alignment/file info and sandboxed markup preview blocks scripts & remote loads", async ({
    page,
  }) => {
    const remoteRequests: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("evil.invalid")) {
        remoteRequests.push(req.url());
      }
    });

    const hostileHtml = [
      "<h1>Preview Heading</h1>",
      '<script>window.__xssExecuted = true; window.top.__xssExecuted = true;</script>',
      '<img src="https://evil.invalid/pixel.png" onerror="window.__xssExecuted=true" alt="tracker" />',
      '<a href="javascript:window.__xssExecuted=true">evil link</a>',
      '<div style="background:url(https://evil.invalid/bg.png)">Safe Body</div>',
    ].join("\r\n");

    await openTextFiles(
      page,
      { name: "page.html", content: "<h1>Old Heading</h1>\r\n<p>Old body</p>\r\n" },
      { name: "page.html", content: hostileHtml }
    );
    await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 10_000 });

    // Open Details panel
    await page.getByTestId("details-panel-toggle-btn").click();
    const panel = page.getByTestId("details-panel");
    await expect(panel).toBeVisible();
    await expect(page.getByTestId("details-left-eol")).toHaveText("CRLF");
    await expect(page.getByTestId("details-left-encoding")).toContainText("UTF-8");

    // Hex tab
    await page.getByTestId("details-tab-hex").click();
    await expect(page.getByTestId("details-content-hex")).toContainText("uint8:");

    // Alignment tab
    await page.getByTestId("details-tab-alignment").click();
    await expect(page.getByTestId("alignment-reason")).toBeVisible();

    // File info tab
    await page.getByTestId("details-tab-file").click();
    await expect(page.getByTestId("details-content-file")).toContainText("XML / HTML");

    // Dock bottom -> right
    await page.getByTestId("details-dock-toggle").click();
    await expect(panel).toHaveAttribute("data-dock", "right");

    // Preview tab (security-sensitive)
    await page.getByTestId("details-tab-preview").click();
    const iframe = page.getByTestId("markup-preview-iframe");
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute("sandbox", "");
    const srcdoc = await iframe.getAttribute("srcdoc");
    expect(srcdoc).toContain("Preview Heading");
    expect(srcdoc).toContain("default-src 'none'; img-src data: blob:; style-src 'unsafe-inline';");
    expect(srcdoc).not.toMatch(/<script/i);
    expect(srcdoc).not.toMatch(/onerror=/i);
    expect(srcdoc).not.toMatch(/javascript:/i);
    expect(srcdoc).not.toContain("evil.invalid");

    await page.waitForTimeout(300);
    expect(remoteRequests).toEqual([]);
    const xss = await page.evaluate(() => (window as unknown as { __xssExecuted?: boolean }).__xssExecuted);
    expect(xss).toBeUndefined();
  });

  test("persists appearance settings (zoom, spacing, column line, dim inactive, crosshatch) per view", async ({
    page,
  }) => {
    await openTextFiles(
      page,
      { name: "short.ts", content: "const a = 1;\n" },
      { name: "long.ts", content: "const a = 1;\nconst b = 2;\nconst c = 3;\n" }
    );
    await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 10_000 });

    await page.getByTestId("display-settings-btn").click();
    await page.getByTestId("display-column-line-select").selectOption("100");
    await page.getByTestId("display-dim-inactive-toggle").check();
    await page.getByTestId("display-zoom-slider").fill("120");
    await page.getByTestId("display-line-spacing-slider").fill("4");
    await page.getByRole("button", { name: "Close display settings" }).click();

    await expect(page.locator('[data-column-guide="100"]').first()).toBeVisible();
    await expect(page.locator('[data-dimmed="true"]').first()).toBeVisible();
    await expect(page.locator('[data-eof-hatch="true"]').first()).toBeVisible();

    await page.waitForTimeout(500);
    await page.reload();

    await expect(page.locator('[data-column-guide="100"]').first()).toBeVisible({ timeout: 10_000 });
    await expect(page.locator('[data-dimmed="true"]').first()).toBeVisible();
  });

  test("merge display filters hide/show segments without hiding unresolved conflicts silently or breaking output alignment", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    await mockFilePicker(page, [
      { name: "left.txt", content: "header\nleft only\nconflict left\nfooter" },
      { name: "base.txt", content: "header\nbase mid\nconflict base\nfooter" },
      { name: "right.txt", content: "header\nbase mid\nconflict right\nfooter" },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Merge/ }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await browses.nth(2).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    const mergeGrid = page.getByTestId("text-merge-grid");
    await expect(mergeGrid).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("merge-visibility-select")).toBeVisible();

    // Switch to "unchanged": must show hidden unresolved conflicts badge!
    await page.getByTestId("merge-visibility-select").selectOption("unchanged");
    const badge = page.getByTestId("hidden-conflicts-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toContainText("1 hidden conflict");

    // Click badge -> jumps to "conflicts" filter and exposes Take Left button
    await badge.click();
    await expect(page.getByTestId("merge-visibility-select")).toHaveValue("conflicts");
    await page.getByRole("button", { name: "Take Left" }).click();

    await expect(page.locator("text=/No unresolved conflicts/")).toBeVisible();
    await expect(page.getByTestId("merge-output-editor")).toContainText("conflict left");
  });
});
