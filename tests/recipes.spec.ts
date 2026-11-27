import { test, expect } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

test.describe("Automation Recipes (#27)", () => {
  test("opens Recipes modal from Home & Command Palette, validates schema, and executes dry-run pipeline", async ({
    page,
  }) => {
    await mockDirectoryPicker(page, [
      {
        name: "left",
        files: {
          "readme.md": "# Title v2\n",
          "same.md": "identical\n",
        },
      },
      {
        name: "right",
        files: {
          "readme.md": "# Title v1\n",
          "same.md": "identical\n",
        },
      },
    ]);

    await page.goto("/");

    // Open via Command Palette
    await page.getByTestId("home-palette-btn").click();
    await expect(page.getByTestId("command-palette")).toBeVisible();
    await page.getByTestId("command-palette-input").fill("Automation Recipes");
    await page.getByTestId("palette-item-automation.recipes").click();
    await expect(page.getByTestId("recipes-modal")).toBeVisible();

    // Validation badge shows valid starter template (4 steps)
    await expect(page.getByTestId("recipes-validation-badge")).toContainText("Valid (4 steps)");

    // Invalid JSON/action shows validation errors and disables Run
    const editor = page.getByTestId("recipes-editor");
    const originalText = await editor.inputValue();
    await editor.fill(
      JSON.stringify({
        version: 1,
        name: "unsafe",
        onError: "stop",
        steps: [{ id: "s1", action: "exec", cmd: "whoami" }],
      })
    );
    await expect(page.getByTestId("recipes-validation-badge")).toContainText("Invalid schema");
    await expect(page.getByTestId("recipes-validation-errors")).toContainText("forbidden");
    await expect(page.getByTestId("recipes-run-btn")).toBeDisabled();

    // Restore valid starter template and pick left/right folders
    await page.getByTestId("recipes-reset-template-btn").click();
    await expect(page.getByTestId("recipes-validation-badge")).toContainText("Valid (4 steps)");
    expect(await editor.inputValue()).toBe(originalText);

    const browseButtons = page.getByTestId("recipes-modal").locator("button[title='Browse...']");
    await browseButtons.nth(0).click();
    await browseButtons.nth(1).click();

    // Run in dry-run mode (default checked)
    await expect(page.getByTestId("recipes-dryrun-checkbox")).toBeChecked();
    await page.getByTestId("recipes-run-btn").click();

    await expect(page.getByTestId("recipes-result-panel")).toBeVisible();
    await expect(page.getByTestId("recipes-result-panel")).toContainText("4/4 step(s) completed");
    await expect(page.getByTestId("recipe-step-status-scan")).toHaveText("done");
    await expect(page.getByTestId("recipe-step-status-changed")).toHaveText("done");
    await expect(page.getByTestId("recipe-step-status-copy")).toHaveText("done");
    await expect(page.getByTestId("recipe-step-status-report")).toHaveText("done");
    await expect(page.getByTestId("recipes-report-preview")).toContainText("readme.md");

    // Close modal cleanly via Escape
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("recipes-modal")).toBeHidden();

    // Re-open via Home top bar Recipes button
    await page.getByTestId("home-recipes-btn").click();
    await expect(page.getByTestId("recipes-modal")).toBeVisible();
  });
});
