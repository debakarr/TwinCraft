import { test, expect, type Page } from "@playwright/test";
import { getSaved, mockFilePicker, mockSaveFilePicker } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

async function openTextCompare(
  page: Page,
  left: string,
  right: string,
  leftName = "left.txt",
  rightName = "right.txt"
) {
  await mockSaveFilePicker(page, "save");
  await mockFilePicker(page, [
    { name: leftName, content: left },
    { name: rightName, content: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 10_000 });
}

async function openTextMerge(page: Page, base: string, left: string, right: string) {
  await mockSaveFilePicker(page, "save");
  await mockFilePicker(page, [
    { name: "left.txt", content: left },
    { name: "base.txt", content: base },
    { name: "right.txt", content: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Merge/ }).click();
  const browses = page.locator("button[title='Browse...']");
  await browses.nth(0).click();
  await browses.nth(1).click();
  await browses.nth(2).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByTestId("text-merge-grid")).toBeVisible({ timeout: 10_000 });
}

test.describe("Editable text panes, undo/redo, live re-diff, and merge output", () => {
  test("edits left and right panes live, re-diffs without losing focus/cursor, and keeps undo/redo per-pane", async ({
    page,
  }) => {
    await openTextCompare(page, "alpha\nbeta\ngamma", "alpha\nBETA\ngamma");
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible();

    // Click line 2 ("beta") in the left pane to edit it to match "BETA".
    const leftCell = page.locator('[data-row-index="1"] [data-pane="left"]');
    await leftCell.click();

    const leftEditor = page.getByTestId("editor-left");
    await expect(leftEditor).toBeFocused();
    await expect(leftEditor).toHaveValue("beta");

    // Replace line text with "BETA" and verify live re-diff updates stats while keeping focus.
    await leftEditor.fill("BETA");
    await expect(page.locator("button[title='Save left']")).toBeEnabled();
    await expect(page.getByTestId("tab-0")).toHaveAttribute("data-dirty", "true");
    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible({ timeout: 5_000 });
    await expect(leftEditor).toBeFocused();

    // Edit right pane independently on line 1 ("alpha" -> "alpha-right").
    const rightCell = page.locator('[data-row-index="0"] [data-pane="right"]');
    await rightCell.click();
    const rightEditor = page.getByTestId("editor-right");
    await expect(rightEditor).toBeFocused();
    await rightEditor.fill("alpha-right");
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });

    // Undo in right pane ONLY: right returns to clean, left edit ("BETA") stays intact!
    await rightEditor.press("ControlOrMeta+z");
    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("button[title='Save right']")).toBeDisabled();
    await expect(page.locator("button[title='Save left']")).toBeEnabled();

    // Redo in right pane restores right edit.
    await rightEditor.press("ControlOrMeta+Shift+z");
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("button[title='Save right']")).toBeEnabled();

    // Save left and verify saved file content.
    await page.locator("button[title='Save left']").click();
    await expect(page.locator("text=Saved left.txt")).toBeVisible();
    expect(await getSaved(page)).toEqual([{ name: "left.txt", content: "alpha\nBETA\ngamma" }]);
    await expect(page.locator("button[title='Save left']")).toBeDisabled();
  });

  test("copy block is undoable, updates decorations immediately, and clears dirty on undo", async ({
    page,
  }) => {
    await openTextCompare(page, "L1\nL2\nL3", "R1\nL2\nR3");
    await expect(page.locator("text=/Modified:\\s*2/")).toBeVisible();

    // Copy block L→R
    await page.locator("button[title='Copy current block left to right']").click();
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("button[title='Save right']")).toBeEnabled();

    // Undo via toolbar button -> restores original diff and clears dirty!
    await page.locator("button[title^='Undo right pane']").click();
    await expect(page.locator("text=/Modified:\\s*2/")).toBeVisible({ timeout: 5_000 });
    await expect(page.locator("button[title='Save right']")).toBeDisabled();

    // Redo restores the copied block and saves cleanly.
    await page.locator("button[title^='Redo right pane']").click();
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });
    await page.locator("button[title='Save right']").click();
    expect(await getSaved(page)).toEqual([{ name: "right.txt", content: "L1\nL2\nR3" }]);
  });

  test("supports Tab/Shift-Tab indentation, grammar comment toggle, auto-indent Enter, and Escape without keyboard trap", async ({
    page,
  }) => {
    await openTextCompare(page, "if (ok) {\n}", "if (ok) {\n}", "left.ts", "right.ts");

    await page.locator('[data-row-index="0"] [data-pane="left"]').click();
    const leftEditor = page.getByTestId("editor-left");
    await expect(leftEditor).toBeFocused();

    // Tab indents by 2 spaces (TypeScript format tabWidth), Shift+Tab outdents.
    await leftEditor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 0));
    await leftEditor.press("Tab");
    await expect(leftEditor).toHaveValue("  if (ok) {");
    await leftEditor.press("Shift+Tab");
    await expect(leftEditor).toHaveValue("if (ok) {");

    // Mod+/ toggles line comment using C-family grammar (`// `).
    await leftEditor.press("ControlOrMeta+/");
    await expect(leftEditor).toHaveValue("// if (ok) {");
    await leftEditor.press("ControlOrMeta+/");
    await expect(leftEditor).toHaveValue("if (ok) {");

    // Enter at end of `if (ok) {` splits line with 2-space auto-indent.
    await leftEditor.evaluate((el: HTMLTextAreaElement) =>
      el.setSelectionRange(el.value.length, el.value.length)
    );
    await leftEditor.press("Enter");
    await expect(leftEditor).toHaveValue("  ");
    await expect(leftEditor).toBeFocused();

    // Escape exits editor cleanly back to grid (no keyboard trap).
    await leftEditor.press("Escape");
    await expect(page.getByTestId("text-compare-grid")).toBeFocused();
  });

  test("read-only mode blocks typing and undo while allowing focus and text selection", async ({
    page,
  }) => {
    await openTextCompare(page, "secret\nline2", "other\nline2");

    await page.getByRole("button", { name: "Lock session" }).click();
    await expect(page.getByTestId("locked-session-badge")).toBeVisible();

    await page.locator('[data-row-index="0"] [data-pane="left"]').click();
    const leftEditor = page.getByTestId("editor-left");
    await expect(leftEditor).toBeFocused();
    await expect(leftEditor).toHaveAttribute("aria-readonly", "true");

    // Typing does not mutate read-only editor or mark dirty.
    await page.keyboard.type("MUTATE");
    await expect(leftEditor).toHaveValue("secret");
    await expect(page.locator("button[title='Save left']")).toBeDisabled();

    // Selection still works in read-only mode.
    const selected = await leftEditor.evaluate((el: HTMLTextAreaElement) => {
      el.setSelectionRange(0, 6);
      return el.value.slice(el.selectionStart, el.selectionEnd);
    });
    expect(selected).toBe("secret");
  });

  test("gates live re-diff during IME composition until compositionend", async ({ page }) => {
    await openTextCompare(page, "hello\nworld", "hello\nworld");
    await expect(page.locator("text=/Equal:\\s*2/")).toBeVisible();

    await page.locator('[data-row-index="0"] [data-pane="left"]').click();
    const leftEditor = page.getByTestId("editor-left");
    await expect(leftEditor).toBeFocused();

    // Start IME composition and update value without ending composition.
    await leftEditor.evaluate((el: HTMLTextAreaElement) => {
      el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(el, "こん");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // Wait longer than 150ms debounce: live re-diff must NOT have fired during composition.
    await page.waitForTimeout(250);
    await expect(page.locator("text=/Equal:\\s*2/")).toBeVisible();

    // End composition with final committed text -> live re-diff runs and detects modification.
    await leftEditor.evaluate((el: HTMLTextAreaElement) => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
      setter.call(el, "こんにちは");
      el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "こんにちは" }));
    });
    await expect(page.locator("text=/Modified:\\s*1/")).toBeVisible({ timeout: 5_000 });
  });

  test("merge output editor supports manual edits + remapped Take + undo/redo + conflict-gated save", async ({
    page,
  }) => {
    await openTextMerge(page, "h\nshared\nf\n", "h\nleft\nf\n", "h\nright\nf\n");
    const outputTextarea = page.getByRole("textbox", { name: "Merge output editor" });
    await expect(outputTextarea).toBeVisible();
    await expect(outputTextarea).toHaveValue("h\nf\n");

    // Manually prepend a header line to shift conflict segment offsets.
    await outputTextarea.fill("// manual header\nh\nf\n");
    await expect(page.locator("text=Output lines: 3")).toBeVisible();

    // Take Left replaces the remapped conflict range while preserving manual header!
    await page.getByRole("button", { name: "Take Left" }).click();
    await expect(page.locator("text=/No unresolved conflicts/")).toBeVisible();
    await expect(outputTextarea).toHaveValue("// manual header\nh\nleft\nf\n");

    // Undo Take Left -> conflict returns and output reverts to pre-take manual doc!
    await page.locator("button[title='Undo merge output (Ctrl+Z)']").click();
    await expect(page.locator("text=/1\\/1 unresolved/")).toBeVisible();
    await expect(outputTextarea).toHaveValue("// manual header\nh\nf\n");

    // Verify "Save with conflicts" prompts and saves when accepted.
    page.once("dialog", (d) => d.accept());
    await page.locator("button[title='Save output despite unresolved conflicts']").click();
    await expect(page.locator("text=/Saved/")).toBeVisible();

    // Now resolve with Take Right, save cleanly, and verify final merged + manually edited output.
    await page.getByRole("button", { name: "Take Right" }).click();
    await expect(outputTextarea).toHaveValue("// manual header\nh\nright\nf\n");
    await page.locator("button[title='Save merged output over the Right file']").click();
    const saved = await getSaved(page);
    expect(saved[saved.length - 1].content).toBe("// manual header\nh\nright\nf\n");
  });

  test("keeps 100k-line files responsive with local typing latency under 50 ms", async ({ page }) => {
    await mockSaveFilePicker(page, "save");
    await page.addInitScript(() => {
      const count = 100_000;
      const make = (side: "left" | "right") => {
        const lines = new Array<string>(count);
        for (let i = 0; i < count; i++) {
          lines[i] = i === 0 ? `HEAD_${side}` : `common line ${i + 1}`;
        }
        return lines.join("\n") + "\n";
      };
      const queue = [
        { name: "big-left.txt", side: "left" as const },
        { name: "big-right.txt", side: "right" as const },
      ];
      window.showOpenFilePicker = async () => {
        const next = queue.shift()!;
        const file = new File([make(next.side)], next.name, { type: "text/plain" });
        return [
          {
            kind: "file",
            name: next.name,
            getFile: async () => file,
            createWritable: async () => {
              throw new Error("not implemented");
            },
          },
        ];
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    const grid = page.getByTestId("text-compare-grid");
    await expect(grid).toBeVisible({ timeout: 20_000 });
    await page.locator('[data-row-index="0"] [data-pane="left"]').click();
    const leftEditor = page.getByTestId("editor-left");
    await expect(leftEditor).toBeFocused();

    // Measure 8 sequential keystrokes' local React commit latency on a 100k-line document.
    const latencies: number[] = [];
    for (const ch of ["a", "b", "c", "d", "e", "f", "g", "h"]) {
      const ms = await leftEditor.evaluate((el: HTMLTextAreaElement, c: string) => {
        const t0 = performance.now();
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
        setter.call(el, el.value + c);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        return performance.now() - t0;
      }, ch);
      latencies.push(ms);
    }
    latencies.sort((a, b) => a - b);
    const medianMs = latencies[Math.floor(latencies.length / 2)];
    expect(medianMs).toBeLessThan(perfBudget(50));

    const mountedRows = await grid.locator('[role="row"]').count();
    expect(mountedRows).toBeLessThan(250);
  });
});
