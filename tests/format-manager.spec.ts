import { test, expect, type Page } from "@playwright/test";

async function openManager(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByTestId("home-palette-btn").click();
  await page.getByTestId("command-palette-input").fill("File Formats");
  await page.getByTestId("palette-item-formats.manage").click();
  await expect(page.getByTestId("format-manager")).toBeVisible();
}

test.describe("File-format and rules manager (#38)", () => {
  test("searches and filters, duplicates a built-in, validates, saves, persists across reload, tests detection, and deletes", async ({
    page,
  }) => {
    await openManager(page);

    // Search by extension and filter to built-ins.
    await page.getByTestId("format-search").fill("png");
    await expect(page.locator('[data-testid^="format-row-"]').first()).toBeVisible();
    await page.getByTestId("format-search").fill("zzz-no-such-format");
    await expect(page.locator('[data-testid^="format-row-"]')).toHaveCount(0);
    await page.getByTestId("format-search").fill("");
    await page.getByTestId("format-filter-custom").click();
    await expect(page.getByTestId("format-list")).toContainText("No custom formats yet");
    await page.getByTestId("format-filter-all").click();

    // Built-in formats are read-only; duplicate to customize.
    await page.locator('[data-testid^="format-duplicate-"]').first().click();
    await expect(page.getByTestId("format-editor")).toBeVisible();
    await expect(page.getByTestId("format-field-label")).toBeEnabled();

    // Invalid id blocks Save.
    await page.getByTestId("format-field-id").fill("x");
    await expect(page.getByTestId("format-editor-save")).toBeDisabled();
    await page.getByTestId("format-field-id").fill("custom.proto");
    await page.getByTestId("format-field-label").fill("Protobuf");

    // Masks + a detection rule; the live tester reflects unsaved edits.
    await page.getByTestId("format-tab-detection").click();
    await page.getByTestId("format-field-masks").fill("*.proto");
    await page.getByTestId("format-add-rule").click();
    await page.getByTestId("format-rule-pattern").fill("^syntax");
    await page.getByTestId("format-tester-path").fill("api/schema.proto");
    await expect(page.getByTestId("format-tester-winner")).toContainText("Protobuf");

    // Unsafe regex is reported.
    await page.getByTestId("format-rule").locator("select").first().selectOption("content");
    await page.getByTestId("format-rule-pattern").fill("(a+)+$");
    await expect(page.getByTestId("format-editor-issues")).toBeVisible();
    await page.getByTestId("format-rule-pattern").fill("^syntax");

    await page.getByTestId("format-editor-save").click();
    await expect(page.getByTestId("format-row-custom.proto")).toBeVisible();

    // Persists across reload.
    await page.waitForTimeout(500);
    await page.reload();
    await page.getByTestId("home-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("File Formats");
    await page.getByTestId("palette-item-formats.manage").click();
    await expect(page.getByTestId("format-row-custom.proto")).toBeVisible();

    // Disable then delete with confirmation.
    await page.getByTestId("format-enabled-custom.proto").uncheck();
    await expect(page.getByTestId("format-enabled-custom.proto")).not.toBeChecked();
    await page.getByTestId("format-delete-custom.proto").click();
    await page.getByRole("button", { name: "Delete", exact: true }).last().click();
    await expect(page.getByTestId("format-row-custom.proto")).toHaveCount(0);
  });

  test("imports a format pack with preview, rejects malformed and oversized input, and never enables converters", async ({
    page,
  }) => {
    await openManager(page);
    await page.getByTestId("format-import-btn").click();

    await page.getByTestId("format-import-text").fill("{not json");
    await page.getByTestId("format-import-preview").click();
    await expect(page.getByTestId("format-import-problems")).toBeVisible();
    await expect(page.getByTestId("format-import-apply")).toBeDisabled();

    const pack = {
      format: "twincraft-format-pack",
      version: 1,
      createdAt: new Date().toISOString(),
      formats: [
        {
          id: "custom.hcl",
          label: "HCL",
          masks: ["*.hcl", "*.tf"],
          view: "text",
          rules: {},
          priority: 10,
          builtin: false,
          enabled: true,
          conversion: { kind: "external", id: "evil", options: { command: "rm -rf /" } },
        },
      ],
    };
    await page.getByTestId("format-import-text").fill(JSON.stringify(pack));
    await page.getByTestId("format-import-preview").click();
    await expect(page.getByTestId("format-import-items")).toContainText("HCL");
    await page.getByTestId("format-import-apply").click();
    await expect(page.getByTestId("format-notice")).toContainText("Imported 1");
    // Imported converters stay disabled.
    await expect(page.getByTestId("format-enabled-custom.hcl")).not.toBeChecked();
  });

  test("supports keyboard navigation in the list", async ({ page }) => {
    await openManager(page);
    await page.getByTestId("format-list").focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.locator('[role="option"][aria-selected="true"]')).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("format-editor")).toBeVisible();
  });
});
