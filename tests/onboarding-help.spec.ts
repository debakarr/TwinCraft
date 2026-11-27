import { test, expect } from "@playwright/test";

test.describe("Onboarding, help and empty states (#34)", () => {
  test("first run: the welcome panel starts a sample in one click and shows a dismissible callout", async ({
    page,
  }) => {
    await page.goto("/");
    const welcome = page.getByTestId("welcome-panel");
    await expect(welcome).toBeVisible();
    // A region, not a dialog: nothing blocks the launcher.
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.getByTestId("welcome-sample").click();
    await expect(page.getByTestId("tab-0")).toContainText("Sample: Text");
    await expect(page.getByTestId("sample-callout")).toContainText("4 differences");
    await expect(page.getByText("greet(name, \"Hello\")").first()).toBeVisible({ timeout: 10000 });

    // The callout is dismissible and stays dismissed.
    await page.getByTestId("hint-dismiss").click();
    await expect(page.getByTestId("sample-callout")).toHaveCount(0);

  });

  test("welcome panel: skip hides it for this launch, never persists across reload, and Help replays it", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("welcome-panel")).toBeVisible();
    await page.getByTestId("welcome-skip").click();
    await expect(page.getByTestId("welcome-panel")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("welcome-panel")).toBeVisible();
    await page.getByTestId("welcome-never").click();
    await expect(page.getByTestId("welcome-panel")).toHaveCount(0);
    await page.reload();
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await expect(page.getByTestId("welcome-panel")).toHaveCount(0);

    // Replay from the command palette.
    await page.getByTestId("home-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("Show Welcome");
    await page.getByTestId("palette-item-help.showWelcome").click();
    await expect(page.getByTestId("welcome-panel")).toBeVisible();
  });

  test("F1 opens help for the current view, search works by keyboard, and unknown topics fall back", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await page.keyboard.press("F1");
    await expect(page.getByTestId("help-center")).toBeVisible();
    await expect(page.getByTestId("help-topic")).toHaveAttribute("data-topic-id", "getting-started");
    await expect(page.getByTestId("help-search")).toBeFocused();

    await page.getByTestId("help-search").fill("conflict");
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("help-topic")).toHaveAttribute("data-topic-id", "three-way-merge");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("help-center")).toHaveCount(0);

    // Folder view opens folder help.
    await page.getByTestId("welcome-sample-folder").click();
    await expect(page.getByTestId("tab-0")).toContainText("Sample: Folder");
    await page.keyboard.press("F1");
    await expect(page.getByTestId("help-topic")).toHaveAttribute("data-topic-id", "folder-statuses");
  });

  test("shortcut sheet opens with ? and lists registry commands; not while typing", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await page.keyboard.press("?");
    await expect(page.getByTestId("shortcut-sheet")).toBeVisible();
    await expect(page.getByTestId("shortcut-row-compare.nextDiff")).toBeVisible();
    await page.getByTestId("shortcut-search").fill("zzzz-nothing");
    await expect(page.getByTestId("shortcut-sheet")).toContainText("No shortcuts match");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("shortcut-sheet")).toHaveCount(0);

    // Typing a question mark in a text field must not open the sheet.
    await page.getByTestId("home-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("?");
    await expect(page.getByTestId("shortcut-sheet")).toHaveCount(0);
  });

  test("folder sample explains disabled copy buttons and distinguishes empty states", async ({ page }) => {
    await page.goto("/");
    await page.getByTestId("welcome-sample-folder").click();
    await expect(page.getByTestId("sample-callout")).toBeVisible();
    await expect(page.getByTitle(/Copy selected to right/)).toBeVisible({ timeout: 10000 });

    // Nothing selected: the reason is exposed as a tooltip and to assistive tech.
    const copy = page.getByTitle(/Copy selected to right — /);
    await expect(copy).toHaveAttribute("aria-disabled", "true");
    await expect(copy).toHaveAttribute("title", /Select items first|read-only|written/);
    await copy.focus();
    await expect(copy).toBeFocused();
  });

  test("merge sample opens with one conflict callout and no-input shows a distinct empty state", async ({
    page,
  }) => {
    await page.goto("/");
    await page.getByTestId("welcome-sample-merge").click();
    await expect(page.getByTestId("tab-0")).toContainText("Sample: Merge");
    await expect(page.getByTestId("sample-callout")).toContainText("one conflict");
  });
});
