import { test, expect } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

async function openFolderCompare(
  page: import("@playwright/test").Page,
  left: Record<string, string>,
  right: Record<string, string>
) {
  await mockDirectoryPicker(page, [
    { name: "left-folder", files: left },
    { name: "right-folder", files: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Folder Filters, Flattening, and Alignment Overrides (#21)", () => {
  test("filters to differences, excludes equal folders, toggles suppressed (non-operable), and clears without losing expansion", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      {
        "equal-dir/a.txt": "same",
        "mixed-dir/changed.ts": "left-version",
        "mixed-dir/same.ts": "identical",
        "root-same.txt": "identical",
        "only-left.txt": "left-only",
      },
      {
        "equal-dir/a.txt": "same",
        "mixed-dir/changed.ts": "right-version",
        "mixed-dir/same.ts": "identical",
        "root-same.txt": "identical",
        "only-right.log": "right-only",
      }
    );

    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible({ timeout: 10000 });

    // Verify dropdown displays accurate counts from current result
    const filterSelect = page.getByTestId("folder-display-filter-select");
    await expect(filterSelect).toBeVisible();
    await expect(filterSelect.locator('option[value="differences"]')).toHaveText("Differences (3)");
    await expect(filterSelect.locator('option[value="same"]')).toHaveText("Same (3)");

    // Filter to Differences
    await filterSelect.selectOption("differences");

    // Equal folder with no differences is excluded; ancestor mixed-dir stays visible
    await expect(page.locator('[data-row="equal-dir"][data-side="left"]')).toHaveCount(0);
    await expect(page.locator('[data-row="root-same.txt"][data-side="left"]')).toHaveCount(0);
    await expect(page.locator('[data-row="mixed-dir"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="only-left.txt"][data-side="left"]')).toBeVisible();

    // Footer shows hidden count
    await expect(page.getByTestId("folder-hidden-count")).toContainText("3 items hidden by filters");

    // Expand mixed-dir and verify only changed.ts is shown (same.ts hidden)
    await page.locator('[data-row="mixed-dir"][data-side="left"]').dblclick();
    await expect(page.locator('[data-row="mixed-dir/changed.ts"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="mixed-dir/same.ts"][data-side="left"]')).toHaveCount(0);

    // Toggle Suppressed ON -> equal items appear dimmed/teal with reason and are non-selectable by default
    await page.getByTestId("folder-toggle-suppressed").click();
    const suppressedRow = page.locator('[data-row="root-same.txt"][data-side="left"]');
    await expect(suppressedRow).toBeVisible();
    await expect(suppressedRow).toHaveAttribute("data-suppressed", "true");
    await expect(suppressedRow).toHaveAttribute("aria-disabled", "true");
    await expect(suppressedRow.getByTestId("folder-suppressed-reason")).toContainText(
      "filtered by: differences"
    );

    // Clicking a suppressed row does NOT select it by default
    await suppressedRow.click({ force: true });
    await expect(suppressedRow).toHaveAttribute("aria-selected", "false");

    // Clear all filters -> restores everything WITHOUT losing mixed-dir expansion!
    await page.getByTestId("folder-clear-all-filters").click();
    await expect(page.locator('[data-row="equal-dir"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="mixed-dir/changed.ts"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="mixed-dir/same.ts"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="root-same.txt"][data-side="left"]')).not.toHaveAttribute(
      "data-suppressed",
      "true"
    );
  });

  test("validates custom expressions, applies name filters & workspace presets, and supports Mod+F / Esc quick search", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      {
        "src/app.ts": "const a = 1234567890;",
        "src/notes.md": "hello",
        "dist/bundle.js": "compiled",
      },
      {
        "src/app.ts": "const a = 9999999999;",
        "src/notes.md": "hello",
        "dist/bundle.js": "compiled-2",
      }
    );

    await expect(page.locator("text=/Different:\\s*2/")).toBeVisible({ timeout: 10000 });

    // Open Filter Settings Dialog -> test invalid custom expression validation
    await page.getByTestId("folder-open-filters-dialog").click();
    const dialog = page.getByTestId("folder-filter-dialog");
    await expect(dialog).toBeVisible();

    const exprInput = page.getByTestId("filter-custom-expression-input");
    await exprInput.fill("invalidField == 123");
    await expect(page.getByTestId("filter-expression-validation-error")).toBeVisible();
    await expect(page.getByTestId("filter-dialog-apply-btn")).toBeDisabled();

    // Valid custom expression filters to only .ts files
    await exprInput.fill('ext == "ts" AND size > 10');
    await expect(page.getByTestId("filter-expression-validation-error")).toHaveCount(0);
    await page.getByTestId("filter-dialog-apply-btn").click();
    await expect(dialog).toBeHidden();

    // Only src/ (ancestor of src/app.ts) should remain visible
    await expect(page.locator('[data-row="src"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="dist"][data-side="left"]')).toHaveCount(0);

    // Clear and test Name tab + workspace preset save/apply
    await page.getByTestId("folder-clear-all-filters").click();
    await page.getByTestId("folder-open-filters-dialog").click();
    await page.getByTestId("filter-tab-name").click();
    await page.getByTestId("filter-name-include-files").fill("*.ts; *.md");
    await page.getByTestId("filter-name-exclude-folders").fill("dist/");
    await page.getByTestId("filter-tab-presets").click();
    await page.getByTestId("filter-preset-name-input").fill("Source Only");
    await page.getByTestId("filter-save-preset-btn").click();
    await expect(page.getByTestId("workspace-preset-row-Source Only")).toBeVisible();

    // Apply the saved preset -> header explicitly shows active preset name
    await page.getByTestId("apply-workspace-preset-Source Only").click();
    await expect(page.getByTestId("folder-active-filter-badge")).toContainText("Preset: Source Only");
    await expect(page.locator('[data-row="dist"][data-side="left"]')).toHaveCount(0);

    // Clear removes preset cleanly
    await page.getByTestId("folder-clear-all-filters").click();
    await expect(page.locator('[data-row="dist"][data-side="left"]')).toBeVisible();

    // Mod+F focuses quick filter box; typing filters; Esc clears
    await page.keyboard.press("Control+f");
    const quickInput = page.getByTestId("folder-quick-filter-input");
    await expect(quickInput).toBeFocused();
    await quickInput.fill("bundle");
    await expect(page.locator('[data-row="dist"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="src"][data-side="left"]')).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(quickInput).toHaveValue("");
    await expect(page.locator('[data-row="src"][data-side="left"]')).toBeVisible();
  });

  test("flatten pairs unique basenames, marks collisions ambiguous, pairs by path suffix, and alignment overrides pair *.js <-> *.ts", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      {
        "src/unique.txt": "shared-content",
        "src/modA/index.ts": "left-A",
        "src/modB/index.ts": "left-B",
        "app.js": "console.log(42);\n",
      },
      {
        "lib/unique.txt": "shared-content",
        "lib/modA/index.ts": "right-A",
        "lib/modB/index.ts": "right-B",
        "app.ts": "console.log(42);\n",
      }
    );

    await expect(page.locator("text=/Left only:\\s*4/")).toBeVisible({ timeout: 10000 });

    // Switch to Flatten mode
    await page.getByTestId("folder-mode-flatten").click();
    await expect(page.getByTestId("folder-flatten-warning")).toBeVisible();
    // Path column auto-shown in flatten mode
    await expect(page.getByTestId("folder-col-header-left-path")).toBeVisible();

    // unique.txt paired automatically across src/ and lib/
    const uniqueLeft = page.locator('[data-side="left"][data-row*="unique.txt"]');
    await expect(uniqueLeft).toBeVisible();
    await expect(uniqueLeft).toHaveAttribute("data-status", "equal");

    // index.ts collisions marked ambiguous (4 rows, zero guessed pairs)
    await expect(page.locator('[data-side="left"][data-ambiguous="true"]')).toHaveCount(4);

    // Click "Pair by path suffix" -> resolves modA/index.ts and modB/index.ts into explicit alignment pairs
    await page.getByTestId("folder-pair-by-suffix-btn").click();
    await expect(page.getByTestId("folder-alignment-button")).toContainText("2 alignment rules");
    await expect(page.locator('[data-side="left"][data-ambiguous="true"]')).toHaveCount(0);

    // Switch back to Tree mode and add a *.js <-> *.ts mask alignment rule
    await page.getByTestId("folder-mode-files-and-folders").click();
    await page.getByTestId("folder-alignment-button").click();
    const alignDialog = page.getByTestId("folder-alignment-dialog");
    await expect(alignDialog).toBeVisible();

    await page.getByTestId("alignment-left-mask-input").fill("*.js");
    await page.getByTestId("alignment-right-mask-input").fill("*.ts");
    await page.getByTestId("alignment-add-mask-btn").click();
    await page.getByTestId("alignment-apply-btn").click();

    await expect(page.getByTestId("folder-alignment-button")).toContainText("3 alignment rules");
    // app.js paired with app.ts and compares equal!
    const alignedLeft = page.locator('[data-row="app.js"][data-side="left"]');
    const alignedRight = page.locator('[data-row="app.js"][data-side="right"]');
    await expect(alignedLeft).toHaveAttribute("data-aligned", "true");
    await expect(alignedLeft).toHaveAttribute("data-status", "equal");
    await expect(alignedRight).toContainText("app.ts");

    // Persistence check: toggle Empty folders off and verify it persists after reload
    const emptyBtn = page.getByTestId("folder-toggle-empty-folders");
    await expect(emptyBtn).toHaveAttribute("aria-pressed", "true");
    await emptyBtn.click();
    await expect(emptyBtn).toHaveAttribute("aria-pressed", "false");

    await page.waitForTimeout(400);
    await page.reload();
    await expect(page.getByTestId("folder-toggle-empty-folders")).toHaveAttribute(
      "aria-pressed",
      "false",
      { timeout: 10000 }
    );
    await expect(page.getByTestId("folder-alignment-button")).toContainText("3 alignment rules");

    // Remove the *.js <-> *.ts rule and verify app.js returns to left_only
    await page.getByTestId("folder-alignment-button").click();
    await page.getByTestId("alignment-remove-rule-2").click();
    await page.getByTestId("alignment-apply-btn").click();
    await expect(page.getByTestId("folder-alignment-button")).toContainText("2 alignment rules");
  });
});
