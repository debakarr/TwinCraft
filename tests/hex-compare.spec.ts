import { test, expect } from "@playwright/test";
import { mockDirectoryPicker, mockSaveFilePicker, getSaved } from "./helpers";

function makeBinaryFixture(length: number, mut?: Record<number, number>): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < length; i++) {
    // Include NUL bytes so it is unambiguously detected as binary.
    bytes.push(i % 16 === 4 ? 0x00 : (i * 13 + 0x20) & 0xff);
  }
  if (mut) {
    for (const [k, v] of Object.entries(mut)) {
      bytes[Number(k)] = v & 0xff;
    }
  }
  return bytes;
}

async function openBinaryPairFromFolder(
  page: import("@playwright/test").Page,
  leftFiles: Record<string, string | number[]>,
  rightFiles: Record<string, string | number[]>,
  targetFile: string
) {
  await mockDirectoryPicker(page, [
    { name: "left-bin", files: leftFiles },
    { name: "right-bin", files: rightFiles },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.locator(`[data-row="${targetFile}"][data-side="left"]`)).toBeVisible({
    timeout: 10000,
  });
  await page.locator(`[data-row="${targetFile}"][data-side="left"]`).dblclick();
  await expect(page.locator('[data-view-kind="hex"]')).toBeVisible({ timeout: 10000 });
}

test.describe("Hex comparison view", () => {
  test("opens binary file from Folder Compare, navigates diffs, switches columns, inspects endian, searches, copies, and edits", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");

    // 128-byte binary fixture with:
    // - ELF magic at 0..3
    // - float32 1.0 LE (00 00 80 3F) at unaligned offset 5..8
    // - ASCII "MAGIC" at offset 32..36
    // - Differing bytes at offset 16 and the very last byte (offset 127)
    const leftBytes = makeBinaryFixture(128, {
      0: 0x7f,
      1: 0x45,
      2: 0x4c,
      3: 0x46,
      4: 0x00,
      5: 0x00,
      6: 0x00,
      7: 0x80,
      8: 0x3f,
      16: 0xaa,
      32: 0x4d,
      33: 0x41,
      34: 0x47,
      35: 0x49,
      36: 0x43,
      127: 0x11,
    });
    const rightBytes = [...leftBytes];
    rightBytes[16] = 0xbb;
    rightBytes[127] = 0x22;

    await openBinaryPairFromFolder(
      page,
      { "firmware.bin": leftBytes },
      { "firmware.bin": rightBytes },
      "firmware.bin"
    );

    // 1. Shows hex bytes without mojibake and accurate diff count (2 ranges: offset 16 and 127)
    await expect(page.locator('[data-view-kind="hex"]')).toContainText("7f 45 4c 46 00");
    await expect(page.getByTestId("hex-diff-count")).toContainText("2 range(s)");

    // 2. Bytes per row switching (8 / 16 / 24 / 32)
    await page.getByTestId("hex-bytes-per-row").selectOption("8");
    await expect(page.locator('[data-row-offset="8"]').first()).toBeVisible();
    await page.getByTestId("hex-bytes-per-row").selectOption("32");
    await expect(page.locator('[data-row-offset="32"]').first()).toBeVisible();
    await page.getByTestId("hex-bytes-per-row").selectOption("16");

    // 3. Go-to offset (hex, decimal d-prefix, and EOF clamp)
    await page.getByTestId("hex-goto-input").fill("0x05");
    await page.getByTestId("hex-goto-btn").click();
    // Unaligned f32 at offset 5..8 in Little Endian is 1.0
    await expect(page.getByTestId("insp-f32")).toHaveText("1");
    await expect(page.getByTestId("insp-u32")).toHaveText(String(0x3f800000));

    // Toggle Big Endian
    await page.getByRole("button", { name: "Big Endian" }).click();
    await expect(page.getByTestId("insp-u32")).toHaveText(String(0x0000803f));
    await page.getByRole("button", { name: "Little Endian" }).click();

    // Go-to past EOF clamps to byte 127 (0x7f) and reports "out of range" for multi-byte types
    await page.getByTestId("hex-goto-input").fill("d9999");
    await page.getByTestId("hex-goto-btn").click();
    await expect(page.getByTestId("hex-inspector-panel")).toContainText("0x0000007f");
    await expect(page.getByTestId("insp-u16")).toHaveText("out of range");
    await expect(page.getByTestId("insp-f64")).toHaveText("out of range");

    // 4. Next / Previous difference navigates every range including the last byte (0x7f)
    await page.getByTestId("hex-goto-input").fill("0");
    await page.getByTestId("hex-goto-btn").click();
    await page.getByRole("button", { name: /Next Diff/ }).click();
    await expect(page.getByTestId("hex-inspector-panel")).toContainText("0x00000010");
    await page.getByRole("button", { name: /Next Diff/ }).click();
    await expect(page.getByTestId("hex-inspector-panel")).toContainText("0x0000007f");
    await page.getByRole("button", { name: /Prev Diff/ }).click();
    await expect(page.getByTestId("hex-inspector-panel")).toContainText("0x00000010");

    // 5. Wildcard hex search & ASCII search
    await page.getByRole("button", { name: /^Find$/ }).click();
    await page.getByTestId("hex-search-input").fill("4d 41 ?? 49 43");
    await page.getByTestId("hex-search-run").click();
    await expect(page.getByTestId("hex-search-status")).toContainText("1/1");
    await expect(page.getByTestId("hex-inspector-panel")).toContainText("0x00000020");

    // 6. Copy menu works cleanly
    await page.getByRole("button", { name: /^Copy$/ }).click();
    await expect(page.getByTestId("hex-copy-menu")).toBeVisible();
    await page.getByRole("menuitem", { name: /Hex \(DE AD\)/ }).click();
    await expect(page.locator("text=/Copied 1 byte/")).toBeVisible();

    // 7. Overwrite editing: enable edit mode, click byte 16, type "bb", verify diff drops, review & save
    await page.getByRole("button", { name: /^Edit$/ }).click();
    await page.locator('[data-hex-cell="true"][data-side="left"][data-offset="16"]').click();
    await page.keyboard.type("bb");
    await expect(page.getByTestId("hex-unsaved-badge")).toContainText("Unsaved: 1 byte");
    // Now left[16] === right[16] === 0xbb -> only 1 diff range remains (offset 127)
    await expect(page.getByTestId("hex-diff-count")).toContainText("1 range(s)");

    // Undo restores the original byte and diff count returns to 2
    await page.locator("button[title^='Undo']").click();
    await expect(page.getByTestId("hex-diff-count")).toContainText("2 range(s)");

    // Redo reapplies the byte edit, then open Review & Save modal
    await page.locator("button[title^='Redo']").click();
    await expect(page.getByTestId("hex-diff-count")).toContainText("1 range(s)");
    await page.getByRole("button", { name: /Save \(1\)/ }).click();
    await expect(page.getByTestId("hex-patch-review-modal")).toBeVisible();
    await expect(page.getByTestId("hex-patch-review-modal")).toContainText("0x00000010");
    await page.getByTestId("hex-confirm-save-btn").click();
    await expect(page.getByTestId("hex-patch-review-modal")).not.toBeVisible();
    await expect(page.getByTestId("hex-unsaved-badge")).not.toBeVisible();

    const saved = await getSaved(page);
    expect(saved.length).toBe(1);
    expect(saved[0].name).toBe("firmware.bin");
  });

  test("single-sided binary file opens read-only in Hex Compare and blocks editing", async ({
    page,
  }) => {
    const soloBytes = makeBinaryFixture(64, { 0: 0x7f, 1: 0x45, 2: 0x4c, 3: 0x46, 4: 0x00 });
    await openBinaryPairFromFolder(page, { "solo.bin": soloBytes }, {}, "solo.bin");

    await expect(page.getByTestId("locked-session-badge")).toBeVisible();
    await expect(page.locator('[data-view-kind="hex"]')).toContainText("7f 45 4c 46 00");
    await expect(page.getByRole("button", { name: /^Edit$/ })).toBeDisabled();
  });

  test("virtualizes a 100k-row binary file without materializing all DOM rows", async ({
    page,
  }) => {
    // 100,000 rows * 16 bytes/row = 1,600,000 bytes (~1.6 MB)
    await page.addInitScript(() => {
      const size = 1_600_000;
      const bufA = new Uint8Array(size);
      const bufB = new Uint8Array(size);
      bufA[0] = 0x7f;
      bufA[1] = 0x45;
      bufA[2] = 0x4c;
      bufA[3] = 0x46;
      bufB.set(bufA);
      bufB[size - 1] = 0xff; // diff at very last byte (row 99,999)

      const makeDir = (name: string, buf: Uint8Array) => ({
        kind: "directory",
        name,
        entries: async function* () {
          yield [
            "large.bin",
            {
              kind: "file",
              name: "large.bin",
              getFile: async () => new File([buf], "large.bin", { type: "application/octet-stream" }),
            },
          ];
        },
      });
      const dirs = [makeDir("left-big", bufA), makeDir("right-big", bufB)];
      (window as unknown as { showDirectoryPicker: () => Promise<unknown> }).showDirectoryPicker =
        async () => dirs.shift();
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await page.locator('[data-row="large.bin"][data-side="left"]').dblclick();
    await expect(page.locator('[data-view-kind="hex"]')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId("hex-diff-count")).toContainText("1 range(s)", { timeout: 10000 });

    // Only a tiny window of DOM rows should be mounted (out of 100,000 total rows)
    const mountedRows = await page.locator("[data-hex-row-index]").count();
    expect(mountedRows).toBeGreaterThan(5);
    expect(mountedRows).toBeLessThan(100);

    // Jump to the last difference (offset 1,599,999 -> row 99,999)
    await page.getByRole("button", { name: /Next Diff/ }).click();
    await expect(page.locator('[data-hex-row-index="99999"]')).toBeVisible({ timeout: 5000 });
  });
});
