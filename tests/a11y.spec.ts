import AxeBuilder from "@axe-core/playwright";
import { expect, test, type Page } from "@playwright/test";

/** Fail on serious or critical WCAG 2.x A/AA violations (#32). */
async function expectNoSeriousViolations(page: Page, scope?: string) {
  let builder = new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"]);
  if (scope) builder = builder.include(scope);
  const { violations } = await builder.analyze();
  const bad = violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  const summary = bad.map((v) => `${v.impact} ${v.id}: ${v.nodes.length} node(s) e.g. ${v.nodes[0]?.target.join(" ")}`);
  expect(summary, summary.join("\n")).toEqual([]);
}

test.describe("Accessibility (axe, #32)", () => {
  // Animated entrances blend colors mid-flight and cause false contrast reports.
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
  });

  test("Home", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("welcome-panel")).toBeVisible();
    await expectNoSeriousViolations(page);
  });

  for (const [testId, label] of [
    ["welcome-sample", "text sample"],
    ["welcome-sample-folder", "folder sample"],
    ["welcome-sample-merge", "merge sample"],
  ] as const) {
    test(`${label} view`, async ({ page }) => {
      await page.goto("/");
      await page.getByTestId(testId).click();
      await expect(page.getByTestId("sample-callout")).toBeVisible();
      await page.waitForTimeout(500);
      await expectNoSeriousViolations(page);
    });
  }

  test("command palette, help, shortcut sheet and about dialogs", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await page.getByTestId("home-palette-btn").click();
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await expectNoSeriousViolations(page);
    await page.keyboard.press("Escape");

    await page.keyboard.press("F1");
    await expect(page.getByTestId("help-center")).toBeVisible();
    await expectNoSeriousViolations(page);
    await page.keyboard.press("Escape");

    await page.keyboard.press("?");
    await expect(page.getByTestId("shortcut-sheet")).toBeVisible();
    await expectNoSeriousViolations(page);
  });
});

test.describe("Accessibility in dark and high-contrast themes (axe, #32)", () => {
  for (const theme of ["dark", "high-contrast"] as const) {
    test(`Home and folder sample in ${theme}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/");
      await expect(page.getByTestId("welcome-panel")).toBeVisible();
      await page.evaluate((t) => {
        const root = document.documentElement;
        root.classList.add("dark");
        if (t === "high-contrast") root.classList.add("high-contrast");
      }, theme);
      await page.waitForTimeout(500);
      await expectNoSeriousViolations(page);
      await page.getByTestId("welcome-sample-folder").click();
      await expect(page.getByTestId("sample-callout")).toBeVisible();
      await page.waitForTimeout(400);
      await expectNoSeriousViolations(page);
    });
  }
});

test.describe("Accessibility of Settings (axe, #32)", () => {
  test("Settings dialog", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/");
    await page.getByTestId("home-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("Open Settings");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await expectNoSeriousViolations(page);
  });
});

test.describe("Keyboard-only workflows (#32)", () => {
  test.beforeEach(async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
  });

  test("a sample opens from the keyboard, announces status politely, and skip links move focus", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("welcome-panel")).toBeVisible();
    // The sample action is reachable and activates from the keyboard.
    await page.getByTestId("welcome-sample").focus();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("sample-callout")).toBeVisible();

    // The status bar is a polite live region that announces the current difference.
    const live = page.getByTestId("status-bar-live");
    await expect(live).toHaveAttribute("aria-live", "polite");

    // Skip links are visually hidden until focused and move focus to the target regions.
    const skipContent = page.getByRole("link", { name: "Skip to comparison" });
    await skipContent.focus();
    await expect(skipContent).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.locator("#shell-main")).toBeFocused();
    const skipStatus = page.getByRole("link", { name: "Skip to status bar" });
    await skipStatus.focus();
    await page.keyboard.press("Enter");
    await expect(page.locator("#shell-status")).toBeFocused();
  });

  test("modal dialogs trap Tab, close with Escape and restore focus to the opener", async ({ page }) => {
    await page.goto("/");
    const opener = page.getByTestId("home-palette-btn");
    await opener.focus();
    await page.keyboard.press("Enter");
    const palette = page.getByTestId("command-palette");
    await expect(palette).toBeVisible();

    // Tab many times: focus never leaves the dialog.
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Tab");
      const inside = await palette.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `Tab #${i + 1} left the dialog`).toBe(true);
    }
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press("Shift+Tab");
      const inside = await palette.evaluate((el) => el.contains(document.activeElement));
      expect(inside, `Shift+Tab #${i + 1} left the dialog`).toBe(true);
    }

    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();
    await expect(opener).toBeFocused();
  });

  test("help dialog restores focus to the control that opened it", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("home-palette-btn").focus();
    await page.keyboard.press("F1");
    await expect(page.getByTestId("help-center")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("help-center")).toHaveCount(0);
    await expect(page.getByTestId("home-palette-btn")).toBeFocused();
  });

  test("icon-only controls have accessible names and toggles expose pressed state", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("welcome-sample-folder").click();
    await expect(page.getByTestId("sample-callout")).toBeVisible();
    const copy = page.getByRole("button", { name: /Copy selected to right/ });
    await expect(copy).toBeVisible();
    // Segmented filter buttons expose aria-pressed.
    await expect(page.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", /true|false/);
  });
});
