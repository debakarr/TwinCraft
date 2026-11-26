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

test.describe("Folder Columns, Status Taxonomy, Legend, and Log (#19)", () => {
  test("hides Modified column, verifies unsupported columns stay hidden, persists column config, and shows CRC-32 when test runs", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      { "vector.txt": "123456789", "big.txt": "a".repeat(2048), "small.txt": "hi" },
      { "vector.txt": "123456789", "big.txt": "b".repeat(2048), "small.txt": "hi" }
    );

    await expect(page.locator("text=/Equal:\\s*2/")).toBeVisible({ timeout: 10000 });

    // Default visible columns: Name, Size, Modified; unsupported Owner/Mode/CRC-32 are hidden
    await expect(page.getByTestId("folder-col-header-left-name")).toBeVisible();
    await expect(page.getByTestId("folder-col-header-left-size")).toBeVisible();
    await expect(page.getByTestId("folder-col-header-left-modified")).toBeVisible();
    await expect(page.getByTestId("folder-col-header-left-owner")).toHaveCount(0);
    await expect(page.getByTestId("folder-col-header-left-crc32")).toHaveCount(0);

    // Open Column Chooser: verify unsupported browser columns are marked unavailable
    await page.getByTestId("folder-columns-button").click();
    await expect(page.getByTestId("folder-columns-dialog")).toBeVisible();
    await expect(page.getByTestId("column-unsupported-owner")).toBeVisible();
    await expect(page.getByTestId("column-toggle-owner")).toBeDisabled();
    await expect(page.getByTestId("column-toggle-name")).toBeDisabled();

    // Hide Modified and enable Extension
    await page.getByTestId("column-toggle-modified").uncheck();
    await page.getByTestId("column-toggle-extension").check();
    await page.getByRole("button", { name: "Done" }).click();

    await expect(page.getByTestId("folder-col-header-left-modified")).toHaveCount(0);
    await expect(page.getByTestId("folder-col-header-left-extension")).toBeVisible();

    // Sort by Size descending (click once = asc, click twice = desc)
    await page.getByTestId("folder-sort-btn-left-size").click();
    await expect(page.getByTestId("folder-sort-indicator-left-size")).toContainText("↑");
    await page.getByTestId("folder-sort-btn-left-size").click();
    await expect(page.getByTestId("folder-sort-indicator-left-size")).toContainText("↓");

    const firstRowName = await page.locator('[data-side="left"][data-row]').first().getAttribute("data-row");
    expect(firstRowName).toBe("big.txt");

    // Shift-click Name to add secondary sort key with priority badges
    await page.getByTestId("folder-sort-btn-left-name").click({ modifiers: ["Shift"] });
    await expect(page.getByTestId("folder-sort-priority-left-size")).toHaveText("1");
    await expect(page.getByTestId("folder-sort-priority-left-name")).toHaveText("2");

    // Switch criteria to CRC-32 so CRC-32 column becomes supported and displays real hash
    await page.getByTestId("folder-criteria-button").click();
    await page.getByTestId("criteria-content-select").selectOption("crc32");
    await page.getByTestId("criteria-content-when-select").selectOption("always");
    await page.getByTestId("criteria-apply-btn").click();

    await page.getByTestId("folder-columns-button").click();
    await expect(page.getByTestId("column-toggle-crc32")).toBeEnabled();
    await page.getByTestId("column-toggle-crc32").check();
    await page.getByRole("button", { name: "Done" }).click();

    await expect(page.getByTestId("folder-col-header-left-crc32")).toBeVisible();
    await expect(page.locator('[data-row="vector.txt"][data-side="left"] [data-col="crc32"]')).toContainText("CBF43926");
    await expect(page.locator('[data-gutter-row="vector.txt"] [data-testid="status-method-badge"]')).toHaveText("CRC");

    // Persistence check: reload and confirm Modified remains hidden and Extension remains enabled
    await page.waitForTimeout(400);
    await page.reload();
    await expect(page.getByTestId("folder-columns-button")).toBeVisible({ timeout: 10000 });
    await page.getByTestId("folder-columns-button").click();
    await expect(page.getByTestId("column-toggle-modified")).not.toBeChecked();
    await expect(page.getByTestId("column-toggle-extension")).toBeChecked();
    await page.keyboard.press("Escape");
  });

  test("supports keyboard tree navigation, ARIA attributes, and preserves expansion across Refresh", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      { "alpha/nested.txt": "left-1", "root.txt": "same" },
      { "alpha/nested.txt": "right-1", "root.txt": "same" }
    );

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });

    const tree = page.getByRole("tree", { name: "Folder comparison tree" });
    await expect(tree).toBeVisible();

    const alphaItem = page.locator('[role="treeitem"][data-row="alpha"]');
    await expect(alphaItem).toHaveAttribute("aria-expanded", "false");
    await expect(alphaItem).toHaveAttribute("aria-level", "1");

    // Focus tree and navigate with keyboard: ArrowDown selects alpha, ArrowRight expands it
    await tree.focus();
    await page.keyboard.press("ArrowDown");
    await expect(alphaItem).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("ArrowRight");
    await expect(alphaItem).toHaveAttribute("aria-expanded", "true");

    const nestedItem = page.locator('[role="treeitem"][data-row="alpha/nested.txt"]');
    await expect(nestedItem).toBeVisible();
    await expect(nestedItem).toHaveAttribute("aria-level", "2");

    // Refresh preserves expansion of alpha!
    await page.locator('button[title="Refresh comparison"]').click();
    await expect(nestedItem).toBeVisible({ timeout: 10000 });
    await expect(alphaItem).toHaveAttribute("aria-expanded", "true");

    // ArrowLeft collapses alpha again
    await tree.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(alphaItem).toHaveAttribute("aria-expanded", "false");
    await expect(nestedItem).toBeHidden();
  });

  test("legend lists statuses with counts and filters on click; log captures scan summary and filters", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      { "same.txt": "identical", "diff.txt": "left-v", "only-l.txt": "left-only" },
      { "same.txt": "identical", "diff.txt": "right-v", "only-r.txt": "right-only" }
    );

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });

    // Open Legend and verify counts
    await page.getByTestId("folder-legend-button").click();
    const legend = page.getByTestId("folder-legend-dialog");
    await expect(legend).toBeVisible();
    await expect(page.getByTestId("legend-count-equal")).toHaveText("1");
    await expect(page.getByTestId("legend-count-different")).toHaveText("1");
    await expect(page.getByTestId("legend-count-left_only")).toHaveText("1");
    await expect(page.getByTestId("legend-count-right_only")).toHaveText("1");

    // Click "Different" in legend to filter view
    await page.getByTestId("legend-status-different").click();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("folder-clear-status-filter")).toBeVisible();
    await expect(page.locator('[data-row="diff.txt"][data-side="left"]')).toBeVisible();
    await expect(page.locator('[data-row="same.txt"][data-side="left"]')).toHaveCount(0);

    // Clear filter restores all entries
    await page.getByTestId("folder-clear-status-filter").click();
    await expect(page.locator('[data-row="same.txt"][data-side="left"]')).toBeVisible();

    // Open Log panel in bottom slot and verify scan summary entry
    await page.getByTestId("folder-log-button").click();
    const logPanel = page.getByTestId("folder-log-panel");
    await expect(logPanel).toBeVisible();
    await expect(logPanel).toContainText(/Scanned \d+ files/);

    // Filter log by text and verify clear works
    await page.getByTestId("folder-log-search").fill("Scanned");
    await expect(page.getByTestId("folder-log-entry")).toHaveCount(1);
    await page.getByTestId("folder-log-search").fill("nonexistent-xyz");
    await expect(page.getByTestId("folder-log-entry")).toHaveCount(0);
    await page.getByTestId("folder-log-search").fill("");
    await page.getByTestId("folder-log-clear").click();
    await expect(page.getByTestId("folder-log-entry")).toHaveCount(0);
  });
});
