import { test, expect } from "@playwright/test";
import { mockDirectoryPicker } from "./helpers";

// Valid 1x1 transparent PNG bytes.
const TINY_PNG = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
  0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49,
  0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
];

const TINY_ZIP = [0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00];
const NUL_BINARY = [0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02, 0x01, 0x01, 0xde, 0xad, 0xbe, 0xef];

async function openFolderCompare(
  page: import("@playwright/test").Page,
  left: Record<string, string | number[]>,
  right: Record<string, string | number[]>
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
  await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });
}

test.describe("Format-aware view dispatch", () => {
  test("routes png->Picture, csv->Table, back to folder, and forward again", async ({ page }) => {
    await openFolderCompare(
      page,
      {
        "logo.png": TINY_PNG,
        "data.csv": "name,score\nAlice,10\nBob,20\n",
      },
      {
        "logo.png": TINY_PNG,
        "data.csv": "name,score\nAlice,11\nBob,20\n",
      }
    );

    // Double-click .png -> Picture Compare
    await page.locator('[data-row="logo.png"][data-side="left"]').dblclick();
    await expect(page.locator("text=Picture Compare")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-view-kind="picture"]')).toBeVisible();

    // Back -> Folder Compare
    await page.locator("button[title^='Back']").click();
    await expect(page.locator("text=Folder Compare")).toBeVisible({ timeout: 10000 });

    // Forward -> restores Picture Compare
    await page.locator("button[title^='Forward']").click();
    await expect(page.locator("text=Picture Compare")).toBeVisible({ timeout: 10000 });

    // Back -> Folder Compare, then double-click .csv -> Table Compare
    await page.locator("button[title^='Back']").click();
    await expect(page.locator("text=Folder Compare")).toBeVisible({ timeout: 10000 });

    await page.locator('[data-row="data.csv"][data-side="left"]').dblclick();
    await expect(page.locator("text=Table Compare")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-view-kind="table"]')).toBeVisible();
    await expect(page.getByText("Alice").first()).toBeVisible();
  });

  test("context menu Open in Text overrides CSV table detection", async ({ page }) => {
    await openFolderCompare(
      page,
      { "metrics.csv": "k,v\na,1\n" },
      { "metrics.csv": "k,v\na,2\n" }
    );

    await page.locator('[data-row="metrics.csv"][data-side="left"]').click({ button: "right" });
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitem", { name: /Text Compare/ }).click();

    await expect(page.locator("text=Text Compare")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Modified:/")).toBeVisible();
  });

  test("routes zip->Archive, diff->Patch, and NUL-byte file->Hex without mojibake", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      {
        "pkg.zip": TINY_ZIP,
        "fix.diff": "--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-old\n+new\n",
        "blob.bin": NUL_BINARY,
      },
      {
        "pkg.zip": TINY_ZIP,
        "fix.diff": "--- a.txt\n+++ b.txt\n@@ -1 +1 @@\n-old\n+newer\n",
        "blob.bin": NUL_BINARY,
      }
    );

    await page.locator('[data-row="pkg.zip"][data-side="left"]').dblclick();
    await expect(page.locator("text=Archive Compare")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-view-kind="archive"]')).toBeVisible();

    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="fix.diff"][data-side="left"]').dblclick();
    await expect(page.locator("text=Patch View")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-view-kind="patch"]')).toBeVisible();

    await page.locator("button[title^='Back']").click();
    await page.locator('[data-row="blob.bin"][data-side="left"]').dblclick();
    await expect(page.locator("text=Hex Compare")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-view-kind="hex"]')).toBeVisible();
    // Shows safe hex bytes (`7f 45 4c 46 00`), never raw mojibake
    await expect(page.locator('[data-view-kind="hex"]')).toContainText("7f 45 4c 46 00");
  });

  test("single-sided file opens single-input preview session; subfolder Compare opens child folder", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      {
        "only-left.txt": "hello solo file\nsecond line",
        "sub/nested.txt": "left nested",
      },
      {
        "sub/nested.txt": "right nested",
      }
    );

    // One-sided file opens single-input File Preview instead of a broken two-sided view.
    await page.locator('[data-row="only-left.txt"][data-side="left"]').dblclick();
    await expect(page.locator("text=File Preview")).toBeVisible({ timeout: 10000 });
    await expect(page.getByText("hello solo file")).toBeVisible();

    // Back to Folder Compare
    await page.locator("button[title^='Back']").click();
    await expect(page.locator("text=Folder Compare")).toBeVisible({ timeout: 10000 });

    // Right-click folder -> Compare this folder opens child folder session
    await page.locator('[data-row="sub"][data-side="left"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: /Compare this folder/ }).click();
    await expect(page.locator('[data-row="nested.txt"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });

    // Back returns to root folder
    await page.locator("button[title^='Back']").click();
    await expect(page.locator('[data-row="only-left.txt"][data-side="left"]')).toBeVisible({
      timeout: 10000,
    });
  });
});
