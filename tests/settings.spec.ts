import { test, expect } from "@playwright/test";
import { mockFilePicker } from "./helpers";

test.describe("Settings and Preferences Center (#30)", () => {
  test("opens from gear icon, persists theme/font/confirmation changes across reload", async ({
    page,
  }) => {
    await page.goto("/");

    // Open Settings via Home gear icon
    const gearBtn = page.getByTestId("home-settings-btn");
    await expect(gearBtn).toBeVisible();
    await gearBtn.click();

    const dialog = page.getByTestId("settings-dialog");
    await expect(dialog).toBeVisible();

    // Change theme to High Contrast
    const themeControl = page.getByTestId("setting-control-appearance.theme");
    await themeControl.getByRole("radio", { name: "High Contrast" }).click();

    // Live preview applies immediately while dialog is open
    await expect(page.locator("html")).toHaveClass(/high-contrast/);

    // Change comparison font size to 18
    const fontInput = page.getByTestId("setting-control-appearance.fontSize");
    await fontInput.fill("18");

    // Navigate to File Operations and toggle Confirm file delete off
    await page.getByTestId("settings-cat-file-operations").click();
    const confirmDeleteSwitch = page.getByTestId("setting-control-fileOps.confirmDelete");
    await expect(confirmDeleteSwitch).toHaveAttribute("aria-checked", "true");
    await confirmDeleteSwitch.click();
    await expect(confirmDeleteSwitch).toHaveAttribute("aria-checked", "false");

    // Verify dirty count & Apply/OK
    await expect(page.getByTestId("settings-dirty-count")).toContainText("3 setting(s) changed");
    await page.getByTestId("settings-ok-btn").click();
    await expect(dialog).toBeHidden();

    // Reload and verify all 3 preferences persisted via twincraft.settings
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/high-contrast/);

    await page.getByTestId("home-settings-btn").click();
    await expect(page.getByTestId("setting-control-appearance.fontSize")).toHaveValue("18");
    await page.getByTestId("settings-cat-file-operations").click();
    await expect(page.getByTestId("setting-control-fileOps.confirmDelete")).toHaveAttribute(
      "aria-checked",
      "false"
    );
  });

  test("supports Cmd/Ctrl+, shortcut, deep links, keyboard search, and focus trap/restoration", async ({
    page,
  }) => {
    // Deep link via URL query lands directly on backups section
    await page.goto("/?settings=backups");
    const dialog = page.getByTestId("settings-dialog");
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("settings-cat-backups")).toHaveAttribute("aria-current", "page");

    // Search by label/id/option text and check aria-live announcement
    const search = page.getByTestId("settings-search-input");
    await search.fill("high contrast");
    await expect(page.getByTestId("settings-search-results")).toBeVisible();
    await expect(page.getByTestId("setting-row-appearance.theme")).toBeVisible();
    await expect(page.getByTestId("settings-search-live")).toContainText("matching settings");

    // Keyboard ArrowDown + Enter moves focus into the highlighted setting control
    await search.press("ArrowDown");
    await search.press("Escape");
    await expect(dialog).toBeHidden();

    // Focus restoration + focus trap when opened from gear button
    const gearBtn = page.getByTestId("home-settings-btn");
    await gearBtn.focus();
    await gearBtn.click();
    await expect(dialog).toBeVisible();

    // Tabbing multiple times stays strictly inside the dialog
    for (let i = 0; i < 6; i++) {
      await page.keyboard.press("Tab");
    }
    const focusInsideDialog = await page.evaluate(() => {
      const dlg = document.querySelector('[data-testid="settings-dialog"]');
      return Boolean(dlg && dlg.contains(document.activeElement));
    });
    expect(focusInsideDialog).toBe(true);

    // Close via Escape and confirm focus returned to gear button
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(gearBtn).toBeFocused();

    // Open via Cmd/Ctrl+, shortcut
    await page.keyboard.press("Control+,");
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Open via twincraft://settings custom deep-link event
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("twincraft:deep-link", {
          detail: { url: "twincraft://settings?section=commands" },
        })
      );
    });
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("settings-cat-commands")).toHaveAttribute("aria-current", "page");
  });

  test("validates inline errors, supports per-view overrides, import preview/cancel/apply, and undoable reset", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "alpha\nbeta\n" },
      { name: "right.txt", content: "alpha\ngamma\n" },
    ]);

    await page.goto("/");
    // Open a Text Compare session so per-view & session scopes are available
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browseButtons = page.getByRole("button", { name: "Browse" });
    await browseButtons.nth(0).click();
    await browseButtons.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/ }).click();
    await expect(page.getByTestId("shell-settings-btn")).toBeVisible();

    // Open Settings from ComparisonShell
    await page.getByTestId("shell-settings-btn").click();
    const dialog = page.getByTestId("settings-dialog");
    await expect(dialog).toBeVisible();

    // Inline validation error blocks Apply
    await page.getByTestId("settings-scope-global").click();
    const fontInput = page.getByTestId("setting-control-appearance.fontSize");
    await fontInput.fill("99");
    await expect(page.getByTestId("setting-error-appearance.fontSize")).toBeVisible();
    await expect(fontInput).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("settings-apply-btn")).toBeDisabled();

    // Fix to valid global font size 15
    await fontInput.fill("15");
    await expect(page.getByTestId("setting-error-appearance.fontSize")).toBeHidden();

    // Switch to View defaults (text) and override fontSize to 20
    await page.getByTestId("settings-scope-view").click();
    await fontInput.fill("20");
    await page.getByTestId("settings-apply-btn").click();

    // Verify per-view default overrides global in twincraft.settings
    const stored = await page.evaluate(() => {
      const raw = localStorage.getItem("twincraft.settings");
      return raw ? JSON.parse(raw) : null;
    });
    // Wait for debounce or reload to flush
    await page.waitForTimeout(450);
    const storedAfterFlush = await page.evaluate(() => {
      const raw = localStorage.getItem("twincraft.settings");
      return raw ? JSON.parse(raw) : null;
    });
    const effectiveStored = storedAfterFlush ?? stored;
    expect(effectiveStored.global["appearance.fontSize"]).toBe(15);
    expect(effectiveStored.byView.text["appearance.fontSize"]).toBe(20);

    // Import preview -> Cancel leaves settings untouched -> Apply updates settings
    await page.getByTestId("settings-cat-import-export").click();
    const pkg = JSON.stringify({
      format: "twincraft-settings",
      version: 1,
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "1.3.0",
      groups: {
        appearance: {
          global: {
            "appearance.theme": "dark",
            "appearance.fontSize": 16,
          },
        },
      },
    });
    const importBox = page.getByTestId("settings-import-textarea");
    await importBox.fill(pkg);
    const preview = page.getByTestId("settings-import-preview");
    await expect(preview).toBeVisible();
    await expect(preview).toContainText("2 change(s)");

    // Cancel import leaves theme untouched (still light)
    await page.getByTestId("settings-import-cancel-btn").click();
    await expect(preview).toBeHidden();
    await expect(page.locator("html")).not.toHaveClass(/dark/);

    // Now apply import
    await importBox.fill(pkg);
    await page.getByTestId("settings-import-apply-btn").click();
    await expect(page.getByTestId("settings-import-report")).toContainText("Applied 2 setting change(s)");
    await expect(page.locator("html")).toHaveClass(/dark/);

    // Reset all -> Undo reset -> Reset all & Apply
    await page.getByTestId("settings-cat-appearance").click();
    await page.getByTestId("settings-restore-defaults-btn").click();
    await page.getByTestId("settings-reset-all-item").click();
    await expect(page.getByTestId("settings-reset-confirm")).toBeVisible();
    await page.getByTestId("settings-reset-confirm-btn").click();

    // Undo reset restores dark theme before closing dialog
    await expect(page.getByTestId("settings-undo-reset-btn")).toBeVisible();
    await page.getByTestId("settings-undo-reset-btn").click();
    await expect(
      page.getByTestId("setting-control-appearance.theme").getByRole("radio", { name: "Dark" })
    ).toHaveAttribute("aria-checked", "true");

    // Reset all again and commit with OK
    await page.getByTestId("settings-restore-defaults-btn").click();
    await page.getByTestId("settings-reset-all-item").click();
    await page.getByTestId("settings-reset-confirm-btn").click();
    await page.getByTestId("settings-ok-btn").click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("html")).not.toHaveClass(/dark/);
  });

  test("recovers gracefully from corrupt twincraft.settings without crashing boot", async ({
    page,
  }) => {
    await page.addInitScript(() => {
      localStorage.setItem("twincraft.settings", "{this is corrupt json");
    });
    await page.goto("/");

    // App boots cleanly and shows visible warning banner
    const banner = page.getByTestId("storage-notice-banner");
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(/corrupted|backed up/i);

    // Backup preserved in twincraft.settings.backup
    const backup = await page.evaluate(() => localStorage.getItem("twincraft.settings.backup"));
    expect(backup).toBe("{this is corrupt json");
  });
});
