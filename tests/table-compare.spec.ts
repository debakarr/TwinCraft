import { test, expect, type Page } from "@playwright/test";
import { createZipBytes } from "../src/lib/fs/archive/zipWriter";
import { getSaved, mockDirectoryPicker, mockSaveFilePicker } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

async function openTableFromFolder(
  page: Page,
  fileName: string,
  leftContent: string | number[],
  rightContent: string | number[]
) {
  await mockDirectoryPicker(page, [
    { name: "left-dir", files: { [fileName]: leftContent } },
    { name: "right-dir", files: { [fileName]: rightContent } },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator(`[data-row="${fileName}"][data-side="left"]`)).toBeVisible({
    timeout: 10000,
  });
  await page.locator(`[data-row="${fileName}"][data-side="left"]`).dblclick();
  await expect(page.locator('[data-view-kind="table"]')).toBeVisible({ timeout: 10000 });
}

async function buildXlsxBytes(priceVal: string, metaVal: string): Promise<number[]> {
  const workbook =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets>` +
    `<sheet name="Orders" sheetId="1" r:id="rId1"/>` +
    `<sheet name="Meta" sheetId="2" r:id="rId2"/>` +
    `</sheets></workbook>`;
  const rels =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<Relationships>` +
    `<Relationship Id="rId1" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Target="worksheets/sheet2.xml"/>` +
    `</Relationships>`;
  const sharedStrings =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<sst><si><t>Item</t></si><si><t>Price</t></si><si><t>Widget</t></si></sst>`;
  const sheet1 =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>` +
    `<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><f>10+5</f><v>${priceVal}</v></c></row>` +
    `</sheetData></worksheet>`;
  const sheet2 =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<worksheet><sheetData>` +
    `<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c><c r="B1" t="inlineStr"><is><t>Val</t></is></c></row>` +
    `<row r="2"><c r="A2" t="inlineStr"><is><t>Env</t></is></c><c r="B2" t="inlineStr"><is><t>${metaVal}</t></is></c></row>` +
    `</sheetData></worksheet>`;

  const bytes = await createZipBytes([
    { path: "xl/workbook.xml", data: workbook },
    { path: "xl/_rels/workbook.xml.rels", data: rels },
    { path: "xl/sharedStrings.xml", data: sharedStrings },
    { path: "xl/worksheets/sheet1.xml", data: sheet1 },
    { path: "xl/worksheets/sheet2.xml", data: sheet2 },
  ]);
  return Array.from(bytes);
}

test.describe("Table Compare view", () => {
  test("aligns reordered CSV columns, shows cell inline diffs, numeric tolerance, filters, and search", async ({
    page,
  }) => {
    const leftCsv = [
      'id,name,price,notes',
      '1,"Alice, Jr.",10.00,"Hello brave world\nLine 2"',
      '2,Bob,20.00,Stable',
      '3,Cara,30.00,Removed row',
    ].join("\n");
    // Reordered columns (price before name), slight price diff (10.02), text change, row 3 removed, row 4 added
    const rightCsv = [
      'id,price,name,notes',
      '1,10.02,"Alice, Jr.","Hello new world\nLine 2"',
      '2,20.00,Bob,Stable',
      '4,40.00,Dan,Added row',
    ].join("\n");

    await openTableFromFolder(page, "products.csv", leftCsv, rightCsv);

    // Suggested natural key chip appears; click to align by `id`
    await expect(page.getByTestId("table-use-suggested-key")).toBeVisible({ timeout: 10000 });
    await page.getByTestId("table-use-suggested-key").click();

    // Stats reflect 1 equal (Bob), 1 modified (Alice), 1 left-only (Cara), 1 right-only (Dan)
    const stats = page.getByTestId("table-stats");
    await expect(stats).toContainText("Equal: 1");
    await expect(stats).toContainText("Modified: 1");
    await expect(stats).toContainText("Left-only: 1");
    await expect(stats).toContainText("Right-only: 1");

    // Inline cell diff highlights only changed substring ("brave" / "new") inside notes cell
    const notesCell = page.getByTestId("table-cell-0-3");
    await expect(notesCell.locator("mark").first()).toHaveText("brave");
    await notesCell.click();
    await expect(page.getByTestId("table-detail-panel")).toContainText("Line 2");

    // Configure numeric tolerance on `price` column (index 2) so 10.00 vs 10.02 is within tolerance
    await page.getByTestId("table-col-config-2").click();
    await expect(page.getByTestId("table-column-modal")).toBeVisible();
    await page.getByTestId("col-rule-tolerance").fill("0.05");
    await page.getByTestId("col-rule-apply").click();
    await expect(page.getByTestId("table-cell-0-2")).toHaveAttribute("data-within-tolerance", "true");

    // Non-mutating filter narrows visible rows without altering diff stats
    await page.getByRole("button", { name: "Filter" }).click();
    await page.getByTestId("table-col-filter-1").fill("Bob");
    await expect(page.getByTestId("table-filtered-count")).toContainText("Showing 1 of 4 rows");
    await expect(stats).toContainText("Modified: 1");
    await page.getByTestId("table-col-filter-1").fill("");

    // Search across cells
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByTestId("table-search-input").fill("Dan");
    await expect(page.getByTestId("table-search-count")).toContainText("1/1");
  });

  test("edits a cell inline and saves valid RFC 4180 CSV via review modal", async ({ page }) => {
    await mockSaveFilePicker(page, "save");
    const leftCsv = "id,name,score\n1,Alice,10\n2,Bob,20\n";
    const rightCsv = "id,name,score\n1,Alice,10\n2,Bob,25\n";

    await openTableFromFolder(page, "scores.csv", leftCsv, rightCsv);

    // Double-click row 0, col 1 ("Alice") and change to value containing a comma + quote
    const cell = page.getByTestId("table-cell-0-1");
    await cell.dblclick();
    const editor = page.getByTestId("table-cell-editor");
    await expect(editor).toBeVisible();
    await editor.fill('Alice, "Pro"');
    await editor.press("Enter");

    // Save button activates with pending count
    const saveBtn = page.getByTestId("table-save-btn");
    await expect(saveBtn).toBeEnabled();
    await expect(saveBtn).toContainText("Save (1)");
    await saveBtn.click();

    await expect(page.getByTestId("table-save-review-modal")).toBeVisible();
    await page.getByTestId("table-confirm-save-btn").click();
    await expect(page.getByTestId("table-save-review-modal")).not.toBeVisible({ timeout: 5000 });

    const saved = await getSaved(page);
    expect(saved).toHaveLength(1);
    expect(saved[0].content).toContain('"Alice, ""Pro"""');
  });

  test("opens multi-sheet XLSX workbooks in Table Compare, shows formulas without evaluating, and switches sheets", async ({
    page,
  }) => {
    const leftXlsx = await buildXlsxBytes("15", "prod");
    const rightXlsx = await buildXlsxBytes("20", "prod");

    await openTableFromFolder(page, "budget.xlsx", leftXlsx, rightXlsx);

    // Active sheet is Orders with 1 modified row (Price 15 vs 20) and formula badge `fx`
    await expect(page.getByTestId("table-stats")).toContainText("Modified: 1");
    const priceCell = page.getByTestId("table-cell-0-1");
    await expect(priceCell).toContainText("fx");
    await priceCell.click();
    await expect(page.getByTestId("table-detail-panel")).toContainText("Formula: =10+5");

    // Switch to Meta sheet -> Equal: 1, Modified: 0
    await page.getByTestId("table-left-sheet").selectOption("Meta");
    await expect(page.getByTestId("table-stats")).toContainText("Equal: 1");
    await expect(page.getByTestId("table-stats")).toContainText("Modified: 0");
  });

  test("virtualizes and smoothly scrolls a 100,000-row CSV", async ({ page }) => {
    test.setTimeout(perfBudget(30_000));
    // Generate the 100,000-row CSV inside the browser context to avoid multi-MB CDP IPC serialization.
    await page.addInitScript(() => {
      const rows = 100_000;
      const lines = new Array<string>(rows + 1);
      lines[0] = "id,label,val";
      for (let i = 0; i < rows; i++) {
        lines[i + 1] = `${i + 1},Row_${i},${i % 100}`;
      }
      const leftCsv = lines.join("\n") + "\n";
      lines[1] = "1,Row_0_changed,999";
      const rightCsv = lines.join("\n") + "\n";

      const dirs = [
        { name: "left-dir", content: leftCsv },
        { name: "right-dir", content: rightCsv },
      ];
      window.showDirectoryPicker = async () => {
        const next = dirs.shift();
        if (!next) throw new Error("Directory picker queue exhausted");
        const file = new File([next.content], "large.csv", { type: "text/csv" });
        const entry = {
          kind: "file" as const,
          name: "large.csv",
          getFile: async () => file,
        };
        return {
          kind: "directory",
          name: next.name,
          entries: async function* () {
            yield ["large.csv", entry];
          },
        } as unknown as FileSystemDirectoryHandle;
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator('[data-row="large.csv"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });
    await page.locator('[data-row="large.csv"][data-side="left"]').dblclick();
    await expect(page.locator('[data-view-kind="table"]')).toBeVisible({ timeout: 10000 });

    await expect(page.getByTestId("table-stats")).toContainText("Equal: 99999", {
      timeout: perfBudget(20000),
    });
    await expect(page.getByTestId("table-stats")).toContainText("Modified: 1");

    // Virtualizer mounts only visible slice (far fewer than 100,000 DOM rows)
    const mountedCount = await page.locator('[data-testid^="table-row-"]').count();
    expect(mountedCount).toBeGreaterThan(5);
    expect(mountedCount).toBeLessThan(120);

    // Scroll to bottom and verify late rows render cleanly
    const grid = page.getByTestId("table-virtual-rows");
    await grid.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(page.getByText("Row_99999").first()).toBeVisible({ timeout: 5000 });
  });
});
