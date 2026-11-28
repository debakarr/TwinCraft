import { test, expect } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

test.describe("Application Command System (#31)", () => {
  test("opens Command Palette with shortcut even when a text input is focused, searches with keyboard, and runs a command", async ({
    page,
  }) => {
    await page.goto("/");

    // Focus a text input on Home screen (path picker input)
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const pathInput = page.locator('input[type="text"]').first();
    await pathInput.focus();
    await expect(pathInput).toBeFocused();

    // Open Command Palette via ControlOrMeta+Shift+P while text input has focus
    const start = Date.now();
    await page.keyboard.press("ControlOrMeta+Shift+P");
    const palette = page.getByTestId("command-palette");
    await expect(palette).toBeVisible();
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(perfBudget(1500));

    // Search results announce live count and support keyboard navigation
    const input = page.getByTestId("command-palette-input");
    await expect(input).toBeFocused();
    await expect(page.getByTestId("command-palette-count")).toContainText("matching commands");

    await input.fill("Open Settings");
    await expect(page.getByTestId("palette-item-settings.open")).toBeVisible();

    // Press Enter to run the highlighted command -> opens Settings dialog
    await page.keyboard.press("Enter");
    await expect(palette).toBeHidden();
    await expect(page.getByTestId("settings-dialog")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("settings-dialog")).toBeHidden();
  });

  test("runs the same command across surfaces (shortcut, palette, in-app menu) and shows disabled reasons", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "alpha\nbeta\ngamma\n" },
      { name: "right.txt", content: "alpha\nBETA\ngamma\n" },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByTestId("shell-palette-btn")).toBeVisible();

    // 1. Run `search.find` via Command Palette
    await page.getByTestId("shell-palette-btn").click();
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await page.getByTestId("command-palette-input").fill("Find");
    await page.getByTestId("palette-item-search.find").click();
    await expect(page.getByTestId("find-replace-bar")).toBeVisible();
    await page.keyboard.press("Escape");

    // 2. Run `search.find` via in-app Application Menu -> Edit -> Find
    await page.getByTestId("command-menu-trigger").click();
    await page.getByTestId("menubar-section-edit").click();
    await page.getByTestId("menu-item-search.find").click();
    await expect(page.getByTestId("find-replace-bar")).toBeVisible();
    await page.keyboard.press("Escape");

    // 3. Run `search.find` via keyboard shortcut
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.getByTestId("find-replace-bar")).toBeVisible();
    await page.keyboard.press("Escape");

    // 4. Lock session and verify disabled reason appears in Command Palette
    await page.getByRole("button", { name: "Lock session" }).click();
    await page.getByTestId("shell-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("Save Right");
    const saveItem = page.getByTestId("palette-item-file.saveRight");
    await expect(saveItem).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByTestId("palette-disabled-reason-file.saveRight")).toContainText(
      "Session is locked (read-only)"
    );
    await page.keyboard.press("Escape");
  });

  test("rebinds a shortcut in Settings, detects conflicts, persists across reload, and fires the new chord", async ({
    page,
  }) => {
    await page.goto("/?settings=commands");
    await expect(page.getByTestId("settings-dialog")).toBeVisible();
    await expect(page.getByTestId("command-keybindings-panel")).toBeVisible();

    // Filter to Command Palette and rebind to Alt+P (persisted through #30 settingsStore)
    const filter = page.getByTestId("keybindings-filter-input");
    await filter.fill("palette.open");
    const captureBtn = page.getByTestId("keybinding-capture-palette.open");
    await captureBtn.click();
    await page.keyboard.press("Alt+p");
    await expect(captureBtn).toHaveText(/Alt\+P|⌥P/);

    // Close Settings and wait for settings persistence debounce
    await page.getByTestId("settings-cancel-btn").click();
    await page.waitForTimeout(450);

    const persistedBeforeNav = await page.evaluate(() => localStorage.getItem("twincraft.settings"));
    expect(persistedBeforeNav).toContain("Alt+P");

    // Reload clean Home URL and verify custom shortcut persisted and opens Command Palette
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await page.keyboard.press("Alt+p");
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await page.keyboard.press("Escape");

    // Verify conflict detection UI when binding two commands to the same overlapping chord
    await page.goto("/?settings=commands");
    await page.getByTestId("keybindings-filter-input").fill("nav.home");
    await page.getByTestId("keybinding-capture-nav.home").click();
    await page.keyboard.press("Alt+p");
    await expect(page.getByTestId("keybinding-conflict-banner")).toBeVisible();
    await expect(page.getByTestId("keybinding-conflict-replace")).toBeVisible();
    await page.getByTestId("keybinding-conflict-cancel").click();
    await expect(page.getByTestId("keybinding-conflict-banner")).toBeHidden();
  });

  test("routes destructive command through themed confirmation dialog (not window.confirm) and supports cancel", async ({
    page,
  }) => {
    // Change a setting first so we can confirm cancel preserves it
    await page.goto("/");
    await page.getByTestId("home-settings-btn").click();
    await page
      .getByTestId("setting-control-appearance.theme")
      .getByRole("radio", { name: "Dark" })
      .click();
    await page.getByTestId("settings-ok-btn").click();
    await expect(page.locator("html")).toHaveClass(/dark/);

    // Trigger destructive `settings.resetAll` via Command Palette
    await page.getByTestId("home-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("Reset All Settings");
    await page.getByTestId("palette-item-settings.resetAll").click();

    // Themed alertdialog confirmation opens
    const confirmDialog = page.getByTestId("command-confirm-dialog");
    await expect(confirmDialog).toBeVisible();
    await expect(confirmDialog).toHaveAttribute("role", "alertdialog");

    // Cancel preserves Dark theme
    await page.getByTestId("command-confirm-cancel").click();
    await expect(confirmDialog).toBeHidden();
    await expect(page.locator("html")).toHaveClass(/dark/);
  });

  test("opens registry-driven Folder context menu on right-click and Shift+F10", async ({
    page,
  }) => {
    await mockDirectoryPicker(page, [
      { name: "left-dir", files: { "sub/a.txt": "left", "keep.txt": "same" } },
      { name: "right-dir", files: { "sub/a.txt": "right", "keep.txt": "same" } },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });

    const row = page.locator('[data-row="keep.txt"][data-side="left"]');
    await row.click({ button: "right" });
    const ctxMenu = page.getByTestId("command-context-menu");
    await expect(ctxMenu).toBeVisible();
    await expect(page.getByTestId("context-menu-item-folder.excludeEntry")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(ctxMenu).toBeHidden();

    // Keyboard Shift+F10 opens context menu for selected row
    await row.click();
    await page.keyboard.press("Shift+F10");
    await expect(ctxMenu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(ctxMenu).toBeHidden();
  });
});
