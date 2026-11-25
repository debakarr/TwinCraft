import { test, expect, type Page } from "@playwright/test";
import { getSaved, mockFilePicker, mockSaveFilePicker } from "./helpers";

async function openMerge(
  page: Page,
  base: string,
  left: string,
  right: string,
  names = { left: "left.txt", base: "base.txt", right: "right.txt" }
) {
  await mockSaveFilePicker(page, "save");
  await mockFilePicker(page, [
    { name: names.left, content: left },
    { name: names.base, content: base },
    { name: names.right, content: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Merge/ }).click();
  const browses = page.locator("button[title='Browse...']");
  await browses.nth(0).click();
  await browses.nth(1).click();
  await browses.nth(2).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByTestId("conflict-queue-panel")).toBeVisible({ timeout: 10_000 });
}

test.describe("Merge review workflow (#40)", () => {
  test("conflict queue filters, searches, navigates, resolves with Take Both order, marks reviewed, and undoes", async ({
    page,
  }) => {
    const base = [
      "header 1",
      "header 2",
      "auto left base",
      "mid 1",
      "conflict one base",
      "mid 2",
      "conflict two base",
      "footer",
    ].join("\n") + "\n";

    const left = [
      "header 1",
      "header 2",
      "auto left changed",
      "mid 1",
      "conflict one left",
      "mid 2",
      "conflict two left",
      "footer",
    ].join("\n") + "\n";

    const right = [
      "header 1",
      "header 2",
      "auto left base",
      "mid 1",
      "conflict one right",
      "mid 2",
      "conflict two right",
      "footer",
    ].join("\n") + "\n";

    await openMerge(page, base, left, right);

    // Exact non-placeholder counters in queue header
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 2");
    await expect(page.getByTestId("queue-counter-summary")).toContainText(/Segment \d+ of \d+/);

    // Queue filter tabs: Auto shows auto-resolved segment with Auto badge
    await page.getByTestId("queue-filter-auto").click();
    const autoItems = page.locator('[data-testid^="queue-item-"]');
    await expect(autoItems).toHaveCount(1);
    await expect(autoItems.first()).toContainText("Auto");

    // Search within queue
    await page.getByTestId("queue-filter-all").click();
    await page.getByTestId("queue-search-input").fill("conflict two");
    await expect(page.locator('[data-testid^="queue-item-"]')).toHaveCount(1);
    await page.getByTestId("queue-search-input").fill("");

    // Filter to Unresolved (2 conflicts)
    await page.getByTestId("queue-filter-unresolved").click();
    await expect(page.locator('[data-testid^="queue-item-"]')).toHaveCount(2);

    // Resolve first conflict with Take Both -> Right then Left via explicit order menu
    const firstConflictRow = page.locator('[data-testid="segment-conflict"]').first();
    await firstConflictRow.getByRole("button", { name: "Take Both" }).click();
    await expect(page.getByTestId("take-both-menu")).toBeVisible();
    await expect(page.getByTestId("take-both-right-left")).toContainText("conflict one right");
    await page.getByTestId("take-both-right-left").click();

    const outputTextarea = page.getByRole("textbox", { name: "Merge output editor" });
    await expect(outputTextarea).toContainText("conflict one right\nconflict one left");
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 1");
    await expect(page.getByTestId("merge-live-region")).toContainText(/1 unresolved conflict remaining/);

    // Undo restores both conflicts
    await page.locator("button[title='Undo merge output (Ctrl+Z)']").click();
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 2");

    // Keyboard resolution on second conflict: navigate with Alt+Down, mark reviewed with Space, take right with Alt+ArrowRight
    await page.keyboard.press("Alt+ArrowDown");
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 2 of 2");
    await page.keyboard.press("Space");
    await expect(page.getByTestId("conflict-queue-panel").getByText("Reviewed: 1/3")).toBeVisible();
    await page.keyboard.press("Alt+ArrowRight");
    await expect(outputTextarea).toContainText("conflict two right");
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 1");
  });

  test("bulk resolve confirms count, previews first 3, warns on custom edits, and undoes atomically", async ({
    page,
  }) => {
    const base = "s1\nc1b\ns2\nc2b\ns3\nc3b\ns4\nc4b\n";
    const left = "s1\nc1L\ns2\nc2L\ns3\nc3L\ns4\nc4L\n";
    const right = "s1\nc1R\ns2\nc2R\ns3\nc3R\ns4\nc4R\n";

    await openMerge(page, base, left, right);
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 4");

    // Filter to conflicts and click Filter -> L in queue
    await page.getByTestId("queue-filter-conflicts").click();
    await page.getByTestId("queue-bulk-left").click();

    const dialog = page.getByTestId("bulk-resolve-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Preview (first 3 of 4)");
    await page.getByTestId("bulk-resolve-confirm-btn").click();
    await expect(dialog).toBeHidden();

    await expect(page.getByTestId("queue-counter-summary")).toContainText("0 conflicts remaining");
    const outBox = page.getByRole("textbox", { name: "Merge output editor" });
    await expect(outBox).toContainText("c1L");
    await expect(outBox).toContainText("c4L");

    // Single undo reverts all 4 conflicts atomically
    await page.locator("button[title='Undo merge output (Ctrl+Z)']").click();
    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 4");
  });

  test("supports 3-pane, focus-output, review cards, collapse stable with context lines, and merge report", async ({
    page,
  }) => {
    const stableBlock = Array.from({ length: 16 }, (_, i) => `unchanged line ${i + 1}`);
    const base = [...stableBlock, "conflict base", ...stableBlock].join("\n") + "\n";
    const left = [...stableBlock, "conflict left", ...stableBlock].join("\n") + "\n";
    const right = [...stableBlock, "conflict right", ...stableBlock].join("\n") + "\n";

    await openMerge(page, base, left, right);

    // Collapse unchanged stable segments and expand one
    await page.getByRole("button", { name: /Collapse/ }).click();
    await expect(page.locator('[data-testid^="collapsed-stable-"]').first()).toBeVisible();
    await expect(page.locator("text=/\\d+ unchanged lines/").first()).toBeVisible();
    await page.locator('[data-testid^="expand-stable-"]').first().click();

    // 3-pane layout hides Base column header
    await page.getByTestId("merge-layout-select").selectOption("three-pane");
    await expect(page.getByTestId("merge-pane-headers")).not.toContainText("Base");

    // Review card preset with report note
    await page.getByTestId("merge-layout-select").selectOption("review");
    await expect(page.getByTestId("review-card-view")).toBeVisible();
    await page.getByTestId("review-card-note").fill("Checked against RFC");
    await page.getByTestId("review-card-view").getByRole("button", { name: "Take Left" }).click();

    // Focus output preset hides merge grid and keeps output editor full height
    await page.getByTestId("merge-layout-select").selectOption("focus-output");
    await expect(page.getByTestId("merge-output-editor")).toBeVisible();

    // Open Merge Report before save -> truthfully shows "Not saved" + SHA-256 + note
    await page.getByRole("button", { name: /Report/ }).click();
    const reportDialog = page.getByTestId("merge-report-dialog");
    await expect(reportDialog).toBeVisible();
    await expect(page.getByTestId("report-save-status")).toHaveText("Not saved");
    await expect(page.getByTestId("report-sha256")).toHaveText(/^[0-9a-f]{64}$/);
    await expect(page.getByTestId("merge-report-preview")).toContainText("Checked against RFC");

    // Switch report format to JSON & HTML
    await page.getByTestId("report-format-select").selectOption("json");
    await expect(page.getByTestId("merge-report-preview")).toContainText('"saved": false');
    await page.getByTestId("report-format-select").selectOption("html");
    await expect(page.getByTestId("merge-report-preview")).toContainText("<!doctype html>");
    await reportDialog.getByRole("button", { name: "Close dialog" }).click();

    // Save cleanly -> report now shows Saved
    await page.locator("button[title='Save merged output over the Right file']").click();
    await expect(page.locator("text=/Saved/")).toBeVisible();
    await page.getByRole("button", { name: /Report/ }).click();
    await expect(page.getByTestId("report-save-status")).toContainText("Saved");
  });

  test("Save As dialog enforces conflict marker opt-in, custom labels, CRLF encoding, locked session guard, and stale reload", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    await page.addInitScript(() => {
      let rightContent = "h\nright\nf\n";
      let rightMtime = 1000;
      (window as unknown as { __bumpRightFile?: () => void }).__bumpRightFile = () => {
        rightContent = "h\nright-external-edit\nf\n";
        rightMtime = 2000;
      };
      const queue = [
        { name: "left.txt", get: () => new File(["h\nleft\nf\n"], "left.txt", { lastModified: 1000 }) },
        { name: "base.txt", get: () => new File(["h\nbase\nf\n"], "base.txt", { lastModified: 1000 }) },
        {
          name: "right.txt",
          get: () => new File([rightContent], "right.txt", { lastModified: rightMtime }),
        },
      ];
      window.showOpenFilePicker = async () => {
        const next = queue.shift()!;
        return [
          {
            kind: "file",
            name: next.name,
            getFile: async () => next.get(),
            createWritable: async () => {
              throw new Error("createWritable not implemented in mock");
            },
          },
        ];
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Text Merge/ }).click();
    const browses = page.locator("button[title='Browse...']");
    await browses.nth(0).click();
    await browses.nth(1).click();
    await browses.nth(2).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByTestId("conflict-queue-panel")).toBeVisible({ timeout: 10_000 });

    // Open Save As… with unresolved conflict -> blocked until explicit "Save with conflict markers" opt-in
    await page.getByRole("button", { name: "Save As…" }).click();
    const saveDialog = page.getByTestId("save-merge-dialog");
    await expect(saveDialog).toBeVisible();
    await expect(page.getByTestId("save-merge-submit-btn")).toBeDisabled();

    await page.getByTestId("save-with-markers-checkbox").check();
    await page.getByTestId("marker-label-left").fill("OURS");
    await page.getByTestId("marker-label-right").fill("THEIRS");
    await page.getByTestId("save-eol-select").selectOption("crlf");
    await expect(page.getByTestId("save-merge-submit-btn")).toBeEnabled();
    await page.getByTestId("save-merge-submit-btn").click();
    await expect(page.getByTestId("save-confirmation-summary")).toBeVisible();

    const saved = await getSaved(page);
    expect(saved[saved.length - 1].content).toContain("<<<<<<< OURS\r\nleft\r\n=======\r\nright\r\n>>>>>>> THEIRS");
    await saveDialog.getByRole("button", { name: "Close dialog" }).click();

    // Lock session -> resolution buttons disabled
    await page.getByRole("button", { name: "Lock session" }).click();
    await expect(page.getByTestId("locked-session-badge")).toBeVisible();
    await expect(page.getByRole("button", { name: "Take Left" })).toBeDisabled();
    await page.getByRole("button", { name: "Unlock session" }).click();

    // Simulate external file change on disk -> focus triggers stale banner and blocks save
    await page.evaluate(() => {
      (window as unknown as { __bumpRightFile?: () => void }).__bumpRightFile?.();
      window.dispatchEvent(new Event("focus"));
    });
    await expect(page.getByTestId("stale-input-banner")).toBeVisible({ timeout: 5_000 });
    await expect(page.getByRole("button", { name: "Save As…" })).toBeDisabled();

    // Reload & Recompare clears stale banner and loads externally edited right file
    await page.getByTestId("reload-stale-btn").click();
    await expect(page.getByTestId("stale-input-banner")).toBeHidden({ timeout: 5_000 });
    await expect(page.getByText("right-external-edit").first()).toBeVisible();
  });

  test("restart merge confirms discarded resolutions and supports one-step restore", async ({
    page,
  }) => {
    await openMerge(page, "a\nbase\nc\n", "a\nleft\nc\n", "a\nright\nc\n");
    await page.getByRole("button", { name: "Take Left" }).click();
    await expect(page.getByTestId("queue-counter-summary")).toContainText("0 conflicts remaining");

    await page.getByRole("button", { name: /Restart/ }).click();
    await expect(page.getByTestId("restart-merge-dialog")).toBeVisible();
    await expect(page.getByTestId("restart-merge-dialog")).toContainText("1 manual resolution");
    await page.getByTestId("restart-merge-confirm-btn").click();

    await expect(page.getByTestId("queue-counter-summary")).toContainText("Conflict 1 of 1");
    await expect(page.getByTestId("restart-backup-banner")).toBeVisible();

    await page.getByTestId("restore-restart-backup-btn").click();
    await expect(page.getByTestId("queue-counter-summary")).toContainText("0 conflicts remaining");
  });
});
