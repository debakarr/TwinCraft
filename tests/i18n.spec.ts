import { expect, test, type Page } from "@playwright/test";
import { mockFilePicker } from "./helpers";

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    clientWidth: document.documentElement.clientWidth,
  }));
  expect(
    metrics.scrollWidth,
    `${label}: horizontal overflow (${metrics.scrollWidth} > ${metrics.clientWidth})`
  ).toBeLessThanOrEqual(metrics.clientWidth + 2);
}

test.describe("Internationalization & Localization (#33)", () => {
  test("switches to German via Settings > Appearance > Language, applies live without reload, and persists", async ({
    page,
  }) => {
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");

    // Open Settings -> Appearance -> Language picker
    await page.getByTestId("home-settings-btn").click();
    const dialog = page.getByTestId("settings-dialog");
    await expect(dialog).toBeVisible();

    const langSelect = page.getByTestId("setting-control-appearance.language");
    await expect(langSelect).toBeVisible();

    // First option is "System default" and options display languages in their own script
    const optionTexts = await langSelect.locator("option").allTextContents();
    expect(optionTexts[0]).toContain("System default");
    expect(optionTexts.some((txt) => txt.includes("Deutsch"))).toBe(true);
    expect(optionTexts.some((txt) => txt.includes("العربية"))).toBe(true);

    // Select German ("de") -> live preview applies immediately without reload
    await langSelect.selectOption("de");
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.locator("html")).toHaveAttribute("dir", "ltr");
    await expect(dialog).toContainText("Einstellungen");
    await expect(dialog).toContainText("Darstellung");

    // Commit and close Settings
    await page.getByTestId("settings-ok-btn").click();
    await expect(dialog).toBeHidden();

    // Verify Home UI, Menu Bar, and Command Palette are localized in German
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Neuer Vergleich");
    await expect(page.getByTestId("home-new-compare-btn")).toContainText("Vergleichen…");

    // Open Command Palette and verify German translations through command seam
    await page.getByTestId("home-palette-btn").click();
    const palette = page.getByTestId("command-palette");
    await expect(palette).toBeVisible();
    await expect(page.getByTestId("command-palette-input")).toHaveAttribute(
      "placeholder",
      "Befehl eingeben oder suchen…"
    );
    await page.keyboard.press("Escape");
    await expect(palette).toBeHidden();

    // Open in-app Menu Bar and verify German top-level sections
    await page.getByTestId("command-menu-trigger").click();
    await expect(page.getByTestId("menubar-section-file")).toContainText("Datei");
    await expect(page.getByTestId("menubar-section-view")).toContainText("Ansicht");
    await page.keyboard.press("Escape");

    // Wait for settings persistence debounce and reload -> German persists
    await page.waitForTimeout(450);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await expect(page.getByRole("heading", { level: 1 })).toContainText("Neuer Vergleich");
  });

  test("handles ~40% expansion pseudo-locale (en-XA) without clipping at 1280px and 940px", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "const a = 1;\nconst b = 2;\n" },
      { name: "right.txt", content: "const a = 1;\nconst b = 3;\n" },
    ]);

    for (const width of [1280, 940]) {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");

      await page.getByTestId("home-settings-btn").click();
      await page.getByTestId("setting-control-appearance.language").selectOption("en-XA");
      await expect(page.locator("html")).toHaveAttribute("lang", "en-XA");
      await assertNoHorizontalOverflow(page, `Settings en-XA ${width}px`);

      await page.getByTestId("settings-ok-btn").click();
      await expect(page.getByTestId("settings-dialog")).toBeHidden();
      await assertNoHorizontalOverflow(page, `Home en-XA ${width}px`);

      // Key Home buttons remain visible inside the viewport
      const compareBtnBox = await page.getByTestId("home-new-compare-btn").boundingBox();
      expect(compareBtnBox).not.toBeNull();
      expect(compareBtnBox!.x + compareBtnBox!.width).toBeLessThanOrEqual(width + 1);
    }

    // Open Text Compare under en-XA at 940px and verify shell has no horizontal clipping
    await page.setViewportSize({ width: 940, height: 800 });
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browses = page.getByRole("button", { name: "Browse" });
    await browses.nth(0).click();
    await browses.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/ }).click();
    await expect(page.getByTestId("shell-settings-btn")).toBeVisible();
    await assertNoHorizontalOverflow(page, "TextCompare en-XA 940px");
  });

  test("mirrors UI shell in RTL pseudo-locale (ar-XB) while keeping diff content and paths LTR-isolated", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "שלום.txt", content: "function hello() {\n  return 1;\n}\n" },
      { name: "world.txt", content: "function hello() {\n  return 2;\n}\n" },
    ]);

    await page.goto("/");
    await page.getByTestId("home-settings-btn").click();
    await page.getByTestId("setting-control-appearance.language").selectOption("ar-XB");
    await page.getByTestId("settings-ok-btn").click();

    await expect(page.locator("html")).toHaveAttribute("lang", "ar-XB");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    const rootDir = await page.evaluate(
      () => getComputedStyle(document.documentElement).direction
    );
    expect(rootDir).toBe("rtl");
    await assertNoHorizontalOverflow(page, "Home ar-XB");

    // Open a Text Compare session containing a Hebrew filename
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browses = page.getByRole("button", { name: "Browse" });
    await browses.nth(0).click();
    await browses.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/ }).click();
    await expect(page.getByTestId("shell-settings-btn")).toBeVisible();

    // Diff lines stay LTR-isolated even though document root and splitters are RTL
    const diffLine = page.locator(".diff-equal, .diff-modified-left").first();
    await expect(diffLine).toBeVisible();
    const diffLineDir = await diffLine.evaluate((el) => getComputedStyle(el).direction);
    expect(diffLineDir).toBe("ltr");

    // Path inputs stay LTR-isolated so Hebrew filenames don't scramble path separators
    const pathInputs = page.locator('input[type="text"][dir="ltr"]');
    expect(await pathInputs.count()).toBeGreaterThanOrEqual(2);
    await assertNoHorizontalOverflow(page, "TextCompare ar-XB");
  });
});
