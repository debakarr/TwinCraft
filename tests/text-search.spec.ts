import { test, expect, type Page } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker } from "./helpers";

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
  await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 15_000 });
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

test.describe("Text search: find, replace, go-to, bookmarks, clipboard compare", () => {
  test("find supports per-pane counts, toggles (case, regex, Unicode whole-word, selection, scope), invalid regex handling, and keyboard wrap", async ({
    page,
  }) => {
    const left = "Alpha café\ncaféine alpha\nALPHA beta\n";
    const right = "alpha café\nomega\n";
    await openTextCompare(page, left, right);

    // Open Find via Mod+F
    await page.keyboard.press("ControlOrMeta+f");
    const findInput = page.getByTestId("find-input");
    await expect(findInput).toBeFocused();

    // Case-insensitive search across both panes
    await findInput.fill("alpha");
    await expect(page.getByTestId("find-index")).toHaveText("1/4");
    await expect(page.getByTestId("find-summary")).toHaveText("4 matches in 2 panes");
    await expect(page.getByTestId("find-pane-counts")).toHaveText("(L:3 R:1)");

    // Step forward/backward with Enter / Shift+Enter and verify wrap
    await findInput.press("Enter");
    await expect(page.getByTestId("find-index")).toHaveText("2/4");
    await findInput.press("Shift+Enter");
    await expect(page.getByTestId("find-index")).toHaveText("1/4");
    await findInput.press("Shift+Enter");
    await expect(page.getByTestId("find-index")).toHaveText("4/4");

    // Case-sensitive toggle (anchors to nearest match on active right pane: 2/2)
    await page.getByTestId("find-toggle-case").click();
    await expect(page.getByTestId("find-index")).toHaveText("2/2");
    await expect(page.getByTestId("find-pane-counts")).toHaveText("(L:1 R:1)");

    // Scope Left only
    await page.getByTestId("find-scope-left").click();
    await expect(page.getByTestId("find-index")).toHaveText("1/1");
    await page.getByTestId("find-scope-both").click();
    await page.getByTestId("find-toggle-case").click();

    // Unicode whole-word toggle: "café" must match "café" (2x) and NOT "caféine"
    await findInput.fill("café");
    await expect(page.getByTestId("find-summary")).toHaveText("3 matches in 2 panes");
    await page.getByTestId("find-toggle-word").click();
    await expect(page.getByTestId("find-summary")).toHaveText("2 matches in 2 panes");
    await page.getByTestId("find-toggle-word").click();

    // Selection-only toggle using line-gutter selection on left line 1
    await page.locator('[data-line-gutter="left-1"]').click();
    await findInput.fill("alpha");
    await page.getByTestId("find-scope-left").click();
    await page.getByTestId("find-toggle-selection").click();
    await expect(page.getByTestId("find-index")).toHaveText("1/1");
    await page.getByTestId("find-toggle-selection").click();
    await page.getByTestId("find-scope-both").click();

    // Invalid regex displays alert without crashing the view
    await page.getByTestId("find-toggle-regex").click();
    await findInput.fill("(unclosed");
    await expect(page.getByTestId("find-error")).toBeVisible();
    await expect(findInput).toHaveAttribute("aria-invalid", "true");
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();

    // Escape closes the find bar cleanly
    await findInput.press("Escape");
    await expect(page.getByTestId("find-replace-bar")).toBeHidden();
  });

  test("replace one and replace all with regex groups are single-transaction undoable and update diff immediately", async ({
    page,
  }) => {
    await openTextCompare(
      page,
      "prefix item_1\nprefix item_2\nprefix item_3",
      "prefix val_1\nprefix val_2\nprefix val_3"
    );
    await expect(page.locator("text=/Modified:\\s*3/")).toBeVisible();

    await page.keyboard.press("ControlOrMeta+h");
    await page.getByTestId("find-toggle-regex").click();
    await page.getByTestId("find-scope-left").click();
    await page.getByTestId("find-input").fill("item_(\\d+)");
    await page.getByTestId("replace-input").fill("val_$1");
    await expect(page.getByTestId("find-index")).toHaveText("1/3");

    // Replace All shows confirmation with exact count and affected pane
    await page.getByTestId("replace-all-btn").click();
    await expect(page.getByTestId("replace-all-confirm")).toContainText("Replace 3 matches in Left (3)");
    await page.getByTestId("replace-all-confirm-yes").click();

    // Diff updates immediately: all 3 lines now equal!
    await expect(page.locator("text=/Equal:\\s*3/")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByTestId("find-index")).toHaveText("0/0");

    // Close find bar and press Undo ONCE -> reverts entire Replace All in one transaction!
    await page.getByTestId("find-close").click();
    await page.keyboard.press("ControlOrMeta+z");
    await expect(page.locator("text=/Modified:\\s*3/")).toBeVisible({ timeout: 5_000 });
  });

  test("read-only (locked) session supports find, go-to, and bookmarks, while disabling replace with explanation", async ({
    page,
  }) => {
    await openTextCompare(page, "line one\nline two\nline three", "line one\nline TWO\nline three");

    // Lock the session
    await page.getByRole("button", { name: "Lock session" }).click();
    await expect(page.getByTestId("locked-session-badge")).toBeVisible();

    // Find + Replace UI: Find works, Replace is disabled with explanation
    await page.keyboard.press("ControlOrMeta+h");
    await page.getByTestId("find-input").fill("line");
    await expect(page.getByTestId("find-index")).toHaveText("1/6");
    await expect(page.getByTestId("replace-input")).toBeDisabled();
    await expect(page.getByTestId("replace-one-btn")).toBeDisabled();
    await expect(page.getByTestId("replace-all-btn")).toBeDisabled();
    await expect(page.getByTestId("replace-disabled-reason")).toContainText("read-only");
    await page.getByTestId("find-close").click();

    // Go-to works in read-only mode (accepts line:col and clamps column)
    await page.keyboard.press("ControlOrMeta+g");
    const goToInput = page.getByTestId("goto-input");
    await goToInput.fill("2:99");
    await expect(page.getByTestId("goto-preview")).toContainText("Ln 2, Col 9 / 3");
    await expect(page.getByTestId("goto-preview")).toContainText("line two");
    await goToInput.press("Enter");
    await expect(page.getByTestId("goto-dialog")).toBeHidden();

    // Bookmarks allowed in read-only mode
    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.press("1");
    await expect(page.getByTestId("bookmarks-count")).toHaveText("1");
    await expect(page.locator('[data-bookmark="1"]')).toBeVisible();
  });

  test("bookmarks persist across tab switches and can be cleared from the bookmarks menu", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    await mockFilePicker(page, [
      { name: "a1.txt", content: "first\nsecond\nthird" },
      { name: "b1.txt", content: "first\nSECOND\nthird" },
      { name: "a2.txt", content: "other left" },
      { name: "b2.txt", content: "other right" },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();

    // Jump to line 3 and set bookmark #2
    await page.keyboard.press("ControlOrMeta+g");
    await page.getByTestId("goto-input").fill("L3");
    await page.getByTestId("goto-input").press("Enter");
    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.press("2");
    await expect(page.getByTestId("bookmarks-count")).toHaveText("1");

    // Open a second tab, then switch back to tab 0
    await page.getByRole("button", { name: "New tab" }).click();
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();

    await page.getByTestId("tab-0").click();
    await expect(page.getByTestId("bookmarks-count")).toHaveText("1");
    await expect(page.locator('[data-bookmark="2"]')).toBeVisible();

    // Clear bookmarks from the menu
    await page.getByTestId("bookmarks-menu-btn").click();
    await page.getByTestId("bookmarks-clear-btn").click();
    await expect(page.getByTestId("bookmarks-count")).toBeHidden();
  });

  test("find and replace work in Text Merge output and re-evaluate conflict state", async ({
    page,
  }) => {
    await openTextMerge(page, "header\nbase\nfooter", "header\nleft_val\nfooter", "header\nright_val\nfooter");
    await expect(page.locator("text=/Unresolved:\\s*1/")).toBeVisible();

    // Enable conflict markers in output text
    await page.getByRole("button", { name: /Markers/ }).click();
    const outBox = page.getByTestId("merge-output-editor").locator("textarea");
    await expect(outBox).toHaveValue(/<<<<<<< LEFT/);

    // Replace the whole conflict marker block via multiline regex
    await page.keyboard.press("ControlOrMeta+h");
    await page.getByTestId("find-toggle-regex").click();
    await page.getByTestId("find-input").fill("<<<<<<< LEFT\\nleft_val\\n=======\\nright_val\\n>>>>>>> RIGHT");
    await expect(page.getByTestId("find-index")).toHaveText("1/1");
    await page.getByTestId("replace-input").fill("resolved_val");
    await page.getByTestId("replace-one-btn").click();

    // Conflict state re-evaluated to 0 unresolved!
    await expect(page.locator("text=/Unresolved:\\s*0/")).toBeVisible({ timeout: 5_000 });
    await expect(outBox).toHaveValue(/resolved_val/);

    // Undo restores conflict state in one transaction
    await page.getByTestId("find-close").click();
    await page.locator("button[title='Undo merge output (Ctrl+Z)']").click();
    await expect(page.locator("text=/Unresolved:\\s*1/")).toBeVisible({ timeout: 5_000 });
  });

  test("clipboard compare works with mocked clipboard, never persists clipboard text, and recovers on permission denial", async ({
    page,
  }) => {
    const secretClip = "CLIPBOARD_SECRET_TOKEN_98765\nline two";

    // Part 1: Permission granted
    await page.addInitScript((clipText) => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => clipText,
        },
      });
    }, secretClip);

    await openTextCompare(page, "old left\nline two", "file right\nline two");
    await page.locator("button[title='Compare with Clipboard']").click();

    await expect(page.getByTestId("text-compare-grid")).toBeVisible();
    await expect(page.locator("text=CLIPBOARD_SECRET_TOKEN_98765").first()).toBeVisible();

    // Verify clipboard text is NEVER persisted in localStorage
    const rawStorage = await page.evaluate(() => JSON.stringify(window.localStorage));
    expect(rawStorage).not.toContain("CLIPBOARD_SECRET_TOKEN_98765");

    // Part 2: Permission denied -> fallback modal recovers cleanly
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          readText: async () => {
            throw new DOMException("Permission denied", "NotAllowedError");
          },
        },
      });
    });

    await page.locator("button[title='Compare with Clipboard']").click();
    await expect(page.getByTestId("clipboard-fallback-modal")).toBeVisible();
    await expect(page.getByTestId("clipboard-fallback-message")).toContainText("denied");
    await page.getByTestId("clipboard-fallback-textarea").fill("PASTED_FALLBACK_TEXT\nline two");
    await page.getByTestId("clipboard-fallback-submit").click();

    await expect(page.getByTestId("clipboard-fallback-modal")).toBeHidden();
    await expect(page.locator("text=PASTED_FALLBACK_TEXT").first()).toBeVisible();
  });

  test("10 MB document search runs in worker without freezing UI", async ({
    page,
  }) => {
    // 10 MB synthetic doc (~160k lines)
    const chunk = "const sampleLine = 'hello world target_token_xyz';\n";
    const bigLeft = chunk.repeat(Math.ceil((5 * 1024 * 1024) / chunk.length));
    const bigRight = chunk.repeat(Math.ceil((5 * 1024 * 1024) / chunk.length));

    await openTextCompare(page, bigLeft, bigRight, "big-left.txt", "big-right.txt");

    // Search 10 MB total across both panes via worker
    await page.keyboard.press("ControlOrMeta+f");
    const findInput = page.getByTestId("find-input");
    await findInput.fill("target_token_xyz");
    await expect(page.getByTestId("find-truncated-warning")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("find-summary")).toContainText("100,000");
  });

  test("pathological backtracking regex terminates within worker budget and keeps UI responsive", async ({
    page,
  }) => {
    await openTextCompare(page, "a".repeat(38) + "!", "other");
    await page.keyboard.press("ControlOrMeta+f");
    await page.getByTestId("find-toggle-regex").click();
    await page.getByTestId("find-scope-left").click();
    await page.getByTestId("find-input").fill("(a+)+$");

    await expect(page.getByTestId("find-error")).toContainText("timed out", { timeout: 6_000 });
    // Verify UI remains responsive after worker termination
    await page.getByTestId("find-toggle-regex").click();
    await page.getByTestId("find-input").fill("other");
    await page.getByTestId("find-scope-right").click();
    await expect(page.getByTestId("find-index")).toHaveText("1/1", { timeout: 5_000 });
  });
});
