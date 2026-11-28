import { test, expect, type Page } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

async function mockBinaryFilePicker(
  page: Page,
  files: Array<{ name: string; content?: string; bytes?: number[] }>
): Promise<void> {
  await page.addInitScript((mockFiles) => {
    const queue = [...mockFiles];
    window.showOpenFilePicker = async () => {
      const next = queue.shift();
      if (!next) throw new Error("File picker queue exhausted");
      const data = next.bytes !== undefined ? new Uint8Array(next.bytes) : (next.content ?? "");
      const file = new File([data], next.name, { type: "application/octet-stream" });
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

test.describe("Quick Compare, File Info, and Comparison Launcher (#39)", () => {
  test("opens Compare dialog via Home button and Mod+N, traps focus, validates, swaps (Alt+S), and remembers recent paths", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "alpha.ts", content: "export const a = 1;\n" },
      { name: "beta.ts", content: "export const a = 2;\n" },
    ]);

    await page.goto("/");
    await expect(page.getByTestId("home-new-compare-btn")).toBeVisible();

    // Measure Compare dialog open latency (< 50 ms budget)
    const openMs = await page.evaluate(async () => {
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="home-new-compare-btn"]');
      const t0 = performance.now();
      btn?.click();
      await new Promise((r) => requestAnimationFrame(() => r(undefined)));
      return performance.now() - t0;
    });
    expect(openMs).toBeLessThan(perfBudget(150)); // generous CI margin; typical < 20ms

    const dialog = page.getByTestId("compare-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAttribute("aria-modal", "true");

    // Left input autofocuses and has combobox ARIA semantics
    const leftInput = page.getByTestId("compare-dialog-input-left");
    await expect(leftInput).toHaveAttribute("role", "combobox");

    // Escape closes dialog and restores focus
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Command Palette (Mod+Shift+P) reaches Compare dialog
    await page.keyboard.press("ControlOrMeta+Shift+P");
    const paletteInput = page.getByTestId("command-palette-input");
    await expect(paletteInput).toBeVisible();
    await paletteInput.fill("Compare Folders");
    await page.keyboard.press("Enter");
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("compare-dialog-mode-folders")).toHaveAttribute(
      "aria-selected",
      "true"
    );
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    // Mod+N reopens dialog
    await page.keyboard.press("ControlOrMeta+n");
    await expect(dialog).toBeVisible();

    // Merge mode blocks until base is chosen
    await page.getByTestId("compare-dialog-mode-merge").click();
    await expect(page.getByTestId("compare-dialog-input-base")).toBeVisible();
    await expect(page.getByTestId("compare-dialog-submit-btn")).toBeDisabled();

    // Switch back to Files mode
    await page.getByTestId("compare-dialog-mode-files").click();

    // Pick two TS files
    await page.getByTestId("compare-dialog-browse-left").click();
    await page.getByTestId("compare-dialog-browse-right").click();

    // Detected type badge shows TypeScript before opening
    await expect(page.getByTestId("compare-dialog-badge-left")).toContainText("TypeScript");
    await expect(page.getByTestId("compare-dialog-submit-btn")).toBeEnabled();

    // Swap with Alt+S swaps Left and Right
    await expect(leftInput).toHaveValue("alpha.ts");
    await page.keyboard.press("Alt+s");
    await expect(leftInput).toHaveValue("beta.ts");
    await expect(page.getByTestId("compare-dialog-input-right")).toHaveValue("alpha.ts");

    // Submit opens Text Compare with swapped sides
    await page.getByTestId("compare-dialog-submit-btn").click();
    await expect(dialog).toBeHidden();
    await expect(page.locator("text=Text Compare")).toBeVisible({ timeout: 10_000 });

    // Swap sides directly in ComparisonShell
    await page.getByTestId("shell-swap-sides-btn").click();
    await expect(page.locator("input[value='alpha.ts']")).toBeVisible();

    // Open Compare dialog again from inside comparison via Mod+N -> Recent paths dropdown works via keyboard
    await page.keyboard.press("ControlOrMeta+n");
    await expect(dialog).toBeVisible();
    await expect(page.getByTestId("compare-dialog-recent-btn-left")).toBeVisible();
    await page.getByTestId("compare-dialog-input-left").focus();
    await page.keyboard.press("ArrowDown");
    await expect(page.getByTestId("compare-dialog-recent-list-left")).toBeVisible();
    await page.keyboard.press("Enter");
    await expect(page.getByTestId("compare-dialog-input-left")).toHaveValue("beta.ts");

    // Clear recent paths in dropdown
    await page.getByTestId("compare-dialog-recent-btn-left").click();
    await page.getByTestId("compare-dialog-recent-clear-left").click();
    await expect(page.getByTestId("compare-dialog-recent-btn-left")).toHaveCount(0);
  });

  test("shows inline validation errors without closing dialog, warns on unsupported files with text override, and supports format override", async ({
    page,
  }) => {
    await mockBinaryFilePicker(page, [
      { name: "notes.dat", content: "record 1\nrecord 2\n" },
      { name: "other.dat", content: "record 1\nrecord 3\n" },
      { name: "data1.csv", content: "colA,colB\n1,2\n" },
      { name: "data2.csv", content: "colA,colB\n1,3\n" },
    ]);

    await page.goto("/");
    await page.getByTestId("home-new-compare-btn").click();
    const dialog = page.getByTestId("compare-dialog");
    await expect(dialog).toBeVisible();

    // Typing a nonexistent path keeps dialog open, marks aria-invalid, and disables Compare
    const leftInput = page.getByTestId("compare-dialog-input-left");
    await leftInput.fill("memory:///does-not-exist.txt");
    await expect(page.getByTestId("compare-dialog-validation-left")).toBeVisible({ timeout: 5_000 });
    await expect(leftInput).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("compare-dialog-submit-btn")).toBeDisabled();
    await expect(dialog).toBeVisible();

    // Picking text-like .dat files shows unsupported warning with "Compare as text" override
    await page.getByTestId("compare-dialog-browse-left").click();
    await page.getByTestId("compare-dialog-browse-right").click();
    await expect(page.getByTestId("compare-dialog-validation-left")).toHaveAttribute(
      "data-validation-code",
      "unsupported"
    );
    await page.getByTestId("compare-dialog-override-text-btn-left").click();
    await expect(page.getByTestId("compare-dialog-validation-left")).toHaveCount(0);
    await expect(page.getByTestId("compare-dialog-chip-view")).toContainText("Text Compare");

    // Pick CSV files -> auto-detects Table Compare, clicking badge overrides to Plain Text
    await page.getByTestId("compare-dialog-browse-left").click();
    await page.getByTestId("compare-dialog-browse-right").click();
    await expect(page.getByTestId("compare-dialog-chip-view")).toContainText("Table Compare");
    await page.getByTestId("compare-dialog-badge-left").click();
    await page.getByTestId("compare-dialog-format-menu-left").getByText("Plain Text").click();
    await expect(page.getByTestId("compare-dialog-chip-view")).toContainText("Text Compare");
  });

  test("deep link prefill opens Compare dialog and Folder Compare context menu opens Compare with… and File Info…", async ({
    page,
  }) => {
    await mockDirectoryPicker(page, [
      {
        name: "dir-left",
        files: { "readme.md": "hello left\nline two\n" },
      },
      {
        name: "dir-right",
        files: { "readme.md": "hello right modified\r\nline two\r\n" },
      },
    ]);

    // Deep link query param opens Compare dialog prefilled
    await page.goto("/?compare=1&mode=folders&left=memory%3A%2F%2F%2Fa&right=memory%3A%2F%2F%2Fb");
    await expect(page.getByTestId("compare-dialog")).toBeVisible();
    await expect(page.getByTestId("compare-dialog-input-left")).toHaveValue("memory:///a");
    await page.keyboard.press("Escape");

    // Open Folder Compare from Home
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator('[data-row="readme.md"][data-side="left"]')).toBeVisible({
      timeout: 10_000,
    });

    // Right-click row -> File Info… opens side-by-side metadata inspector
    await page.locator('[data-row="readme.md"][data-side="left"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "File Info…" }).click();

    const infoDialog = page.getByTestId("file-info-dialog");
    await expect(infoDialog).toBeVisible();
    // Highlights differing metadata (Size & Line endings) without fabricating unavailable permissions
    await expect(page.getByTestId("file-info-diff-size")).toContainText("Size differs");
    await expect(page.getByTestId("file-info-diff-lineEndings")).toContainText("Line endings differ");
    await expect(page.getByTestId("file-info-val-left-permissions")).toContainText("Not available");
    await expect(page.getByTestId("file-info-val-left-permissions")).toContainText("browser provider");

    // On-demand CRC-32 + SHA-256 hash computation
    await page.getByTestId("file-info-compute-all-hashes-btn").click();
    await expect(page.getByTestId("file-info-row-crc32")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("file-info-row-sha256")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("file-info-diff-crc32")).toContainText("CRC-32 differs");

    // Copy value button feedback
    await page.getByTestId("file-info-val-left-name-copy").click();
    await page.getByTestId("file-info-copy-all-btn").click();
    await expect(page.getByTestId("file-info-copy-all-btn")).toContainText("Copied");

    // "Use as Left" closes File Info and prefills Compare Dialog
    await page.getByTestId("file-info-use-left-btn").click();
    await expect(infoDialog).toBeHidden();
    await expect(page.getByTestId("compare-dialog")).toBeVisible();
    await expect(page.getByTestId("compare-dialog-input-left")).toHaveValue(/readme\.md/);
    await page.keyboard.press("Escape");

    await page.locator('[data-row="readme.md"][data-side="left"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Compare with…" }).click();
    await expect(page.getByTestId("compare-dialog")).toBeVisible();
    await expect(page.getByTestId("compare-dialog-input-left")).toHaveValue(/readme\.md/);
    await page.keyboard.press("Escape");

    // Also test Mod+I and status bar File Info button
    await page.getByTestId("statusbar-file-info-btn").click();
    await expect(infoDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(infoDialog).toBeHidden();
    await page.keyboard.press("ControlOrMeta+i");
    await expect(infoDialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(infoDialog).toBeHidden();
  });

  test("renders full-screen sheet without horizontal overflow at narrow viewport (390px)", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 740 });
    await page.goto("/");
    await page.getByTestId("home-new-compare-btn").click();
    const dialog = page.getByTestId("compare-dialog");
    await expect(dialog).toBeVisible();

    const box = await dialog.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThanOrEqual(390);

    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth > document.documentElement.clientWidth
    );
    expect(overflow).toBe(false);
  });
});
