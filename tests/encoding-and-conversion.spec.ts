import { test, expect, type Page } from "@playwright/test";
import { getSaved, mockSaveFilePicker } from "./helpers";

interface MockBinaryFile {
  name: string;
  bytes?: number[];
  content?: string;
  type?: string;
}

async function mockBinaryFilePicker(page: Page, files: MockBinaryFile[]): Promise<void> {
  await page.addInitScript((mockFiles) => {
    const queue = [...mockFiles];
    window.showOpenFilePicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("File picker queue exhausted");
      const data =
        next.bytes !== undefined ? new Uint8Array(next.bytes) : (next.content ?? "");
      const file = new File([data], next.name, {
        type: next.type ?? "application/octet-stream",
      });
      return [
        {
          kind: "file",
          name: next.name,
          getFile: async () => file,
          createWritable: async () => {
            throw new Error("createWritable not implemented in mock");
          },
        },
      ];
    };
  }, files);
}

async function openFilesInTextCompare(page: Page, left: MockBinaryFile, right: MockBinaryFile) {
  await mockSaveFilePicker(page, "save");
  await mockBinaryFilePicker(page, [left, right]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 10_000 });
}

test.describe("Encoding, line endings, transforms, and document text extraction", () => {
  test("detects Windows-1252 and mixed line endings, overrides encoding, compares line endings, and warns on unrepresentable save", async ({
    page,
  }) => {
    // Left: Windows-1252 "café\r\nline2\nline3" (mixed CRLF + LF)
    const leftBytes = [
      0x63, 0x61, 0x66, 0xe9, 0x0d, 0x0a,
      0x6c, 0x69, 0x6e, 0x65, 0x32, 0x0a,
      0x6c, 0x69, 0x6e, 0x65, 0x33,
    ];
    // Right: UTF-8 "café\nline2\nline3" (all LF)
    const rightContent = "café\nline2\nline3";

    await openFilesInTextCompare(
      page,
      { name: "legacy.txt", bytes: leftBytes },
      { name: "modern.txt", content: rightContent }
    );

    // Mixed line ending warning badge should be visible
    await expect(page.getByTestId("mixed-eol-badge")).toBeVisible();
    // Both sides decoded "café" identically; with lineEndings="ignore" default, all 3 lines are equal!
    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible();
    await expect(page.locator("text=/Modified:\\s*0/")).toBeVisible();

    // Open encoding controls popover and verify Windows-1252 detected
    await page.getByTestId("encoding-controls-btn").click();
    await expect(page.getByTestId("encoding-detected-left")).toContainText("Windows-1252");
    await expect(page.getByTestId("mixed-eol-warning-left")).toBeVisible();

    // Toggle "Compare line endings" -> line 1 (CRLF vs LF) becomes a difference!
    await page.getByTestId("compare-line-endings-toggle").click();
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });

    // Toggle back off -> Equal: 3 again
    await page.getByTestId("compare-line-endings-toggle").click();
    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible({ timeout: 5_000 });

    // Per-session encoding override: switch left to Windows-1251 -> re-decodes 0xE9 as Cyrillic "й"
    await page.getByTestId("encoding-select-left").selectOption("windows-1251");
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });
    await page.getByTestId("encoding-select-left").selectOption("auto");
    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible({ timeout: 5_000 });
    await page.keyboard.press("Escape");

    // Edit left pane to add an unrepresentable emoji ("🚀") and click Save -> warning modal appears!
    const leftCell = page.locator('[data-row-index="0"] [data-pane="left"]');
    await leftCell.click();
    const leftEditor = page.getByTestId("editor-left");
    await leftEditor.fill("café 🚀");
    await expect(page.locator("button[title='Save left']")).toBeEnabled();
    await page.locator("button[title='Save left']").click();

    await expect(page.getByTestId("save-encoding-warning-modal")).toBeVisible();
    await expect(page.getByTestId("save-encoding-warning-modal")).toContainText("WINDOWS-1252");

    // Explicit choice: Save as UTF-8
    await page.getByTestId("encoding-warning-save-utf8").click();
    await expect(page.getByTestId("save-encoding-warning-modal")).toBeHidden();
    await expect.poll(async () => (await getSaved(page)).length).toBe(1);
    const saved = await getSaved(page);
    expect(saved[0].content).toContain("café 🚀");
  });

  test("previews whole-file tab-to-space transform and supports undo", async ({ page }) => {
    await openFilesInTextCompare(
      page,
      { name: "indented.ts", content: "\tconst a = 1;\n\tconst b = 2;\n" },
      { name: "spaces.ts", content: "  const a = 1;\n  const b = 2;\n" }
    );

    await expect(page.locator("text=/Modified:\\s*2/")).toBeVisible();

    // Request Tabs -> Spaces transform on left pane
    await page.getByTestId("encoding-controls-btn").click();
    await page.getByTestId("transform-tabs-to-spaces").click();

    // Preview modal opens showing diff preview
    await expect(page.getByTestId("transform-preview-modal")).toBeVisible();
    await expect(page.getByTestId("transform-preview-modal")).toContainText("2 of");
    await page.getByTestId("transform-preview-apply").click();

    // After applying (TS tabWidth = 2), left matches right!
    await expect(page.locator("text=/Equal:\\s*2/")).toBeVisible({ timeout: 5_000 });

    // Undo restores original tabs
    await page.locator("button[title^='Undo left']").click();
    await expect(page.locator("text=/Modified:\\s*2/")).toBeVisible({ timeout: 5_000 });
  });

  test("extracts text from RTF documents in worker, marks read-only, shows badge & File Info warnings, and allows Save as text", async ({
    page,
  }) => {
    const leftRtf =
      "{\\rtf1\\ansi\\ansicpg1252{\\pict 00ff}Hello \\'e9 world\\par Second line}";
    const rightRtf =
      "{\\rtf1\\ansi\\ansicpg1252 Hello \\'e9 world\\par Second line edited}";

    await openFilesInTextCompare(
      page,
      { name: "left.rtf", content: leftRtf },
      { name: "right.rtf", content: rightRtf }
    );

    // Converted badge visible & extracted content rendered
    await expect(page.getByTestId("converted-document-badge")).toContainText("Converted from RTF");
    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible();
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible();

    // In-place Save is disabled for converted documents
    await expect(page.locator("button[title='Converted document is read-only']").first()).toBeDisabled();

    // Open Details -> File info tab and check extractor + warnings
    await page.getByTestId("details-panel-toggle-btn").click();
    await page.getByTestId("details-tab-file").click();
    await expect(page.getByTestId("file-info-converted-left")).toContainText("Converted from RTF");
    await expect(page.getByTestId("file-info-warnings-left")).toContainText("ignored");

    // Save as text works
    await page.getByTestId("encoding-controls-btn").click();
    await page.getByTestId("save-as-text-left").click();
    await expect.poll(async () => (await getSaved(page)).length).toBe(1);
    const saved = await getSaved(page);
    expect(saved[0].name).toBe("left.txt");
    expect(saved[0].content).toContain("Hello é world");
  });
});
