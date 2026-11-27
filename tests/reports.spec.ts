import { test, expect } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker } from "./helpers";

test.describe("Report Engine and Exporters (#25)", () => {
  test("exports text comparison report via Report dialog, escapes HTML in sandboxed iframe, and persists per-view options", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "<script>left.txt", content: "alpha\n<script>alert('xss')</script>\ngamma\n" },
      { name: "right.txt", content: "alpha\nBETA\ngamma\ndelta\n" },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByRole("grid", { name: "Text comparison" })).toBeVisible();
    await expect(page.getByTestId("shell-report-btn")).toBeVisible();

    // Open Report dialog from top bar
    await page.getByTestId("shell-report-btn").click();
    const dialog = page.getByTestId("report-dialog");
    await expect(dialog).toBeVisible();

    // Verify sandboxed HTML preview iframe has sandbox="" (no allow-scripts) and escaped content
    const iframe = page.getByTestId("report-html-preview");
    await expect(iframe).toBeVisible();
    await expect(iframe).toHaveAttribute("sandbox", "");
    await expect(iframe).toHaveAttribute(
      "srcdoc",
      /&lt;script&gt;alert\(&#39;xss&#39;\)&lt;\/script&gt;/
    );
    const srcdoc = await iframe.getAttribute("srcdoc");
    expect(srcdoc).not.toMatch(/<script\b/i);

    // Switch to Markdown and update options (include = all) -> persists per view
    await page.getByTestId("report-format-select").selectOption("markdown");
    await page.getByTestId("report-include-select").selectOption("all");
    const preview = page.getByTestId("report-text-preview");
    await expect(preview).toContainText("# Text Comparison Report");
    await expect(preview).toContainText("alpha");

    // Download triggers blob download with sanitized filename
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.getByTestId("report-download-btn").click(),
    ]);
    expect(download.suggestedFilename()).toMatch(/\.md$/);
    await expect(page.getByTestId("activity-toast")).toBeVisible();

    // Close and reopen via Command Palette -> persisted Markdown + All items options are remembered
    await page.getByTestId("report-dialog-close-btn").click();
    await expect(dialog).toBeHidden();

    await page.getByTestId("shell-palette-btn").click();
    await page.getByTestId("command-palette-input").fill("Export Report");
    await page.getByTestId("palette-item-file.exportReport").click();
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("report-format-select")).toHaveValue("markdown");
    await expect(page.getByTestId("report-include-select")).toHaveValue("all");

    // Print smoke test creates sandboxed hidden print iframe without script execution
    await page.getByTestId("report-format-select").selectOption("html");
    await expect(page.getByTestId("report-html-preview")).toBeVisible();
    await page.evaluate(() => {
      // Stub print inside iframe contentWindow if triggered so headless Chromium never hangs
      const origCreate = document.createElement.bind(document);
      document.createElement = ((tag: string, options?: ElementCreationOptions) => {
        const el = origCreate(tag, options);
        if (tag.toLowerCase() === "iframe") {
          el.addEventListener("load", () => {
            try {
              const win = (el as HTMLIFrameElement).contentWindow;
              if (win) win.print = () => {};
            } catch {
              // Ignore
            }
          });
        }
        return el;
      }) as typeof document.createElement;
    });
    await page.getByTestId("report-print-btn").click();
    await page.getByTestId("report-dialog-close-btn").click();
  });

  test("exports folder comparison report as CSV and JSON via File menu", async ({ page }) => {
    await mockDirectoryPicker(page, [
      {
        name: "left-dir",
        files: {
          "same.txt": "hello",
          "changed.txt": "left-v1",
        },
      },
      {
        name: "right-dir",
        files: {
          "same.txt": "hello",
          "changed.txt": "right-v2",
          "added.txt": "new-file",
        },
      },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/i }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByText("changed.txt").first()).toBeVisible();

    // Open via in-app File menu -> Export Report…
    await page.getByTestId("command-menu-trigger").click();
    await page.getByTestId("menubar-section-file").click();
    await page.getByTestId("menu-item-file.exportReport").click();

    await expect(page.getByTestId("report-dialog")).toBeVisible();
    await page.getByTestId("report-format-select").selectOption("csv");
    const preview = page.getByTestId("report-text-preview");
    await expect(preview).toContainText("changed.txt");
    await expect(preview).toContainText("added.txt");

    await page.getByTestId("report-format-select").selectOption("json");
    await expect(preview).toContainText(`"reportVersion": 1`);
  });
});
