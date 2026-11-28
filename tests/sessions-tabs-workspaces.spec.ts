import { test, expect } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker } from "./helpers";

function longText(prefix: string, count = 120): string {
  return Array.from({ length: count }, (_, i) => `${prefix} line ${i + 1}`).join("\n");
}

test.describe("Sessions, tabs, locking, and workspaces", () => {
  test("creates two tabs, persists order, active tab, and per-tab scroll position across reload", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "alpha-left.txt", content: longText("ALPHA_L") },
      { name: "alpha-right.txt", content: longText("ALPHA_R") },
      { name: "beta-left.txt", content: "beta left\nsame" },
      { name: "beta-right.txt", content: "beta right\nsame" },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // Scroll Tab 1 down to 260px.
    const leftPane = page.locator(".flex-1.overflow-auto.bg-bc-bg").first();
    await leftPane.evaluate((el) => {
      el.scrollTop = 260;
      el.dispatchEvent(new Event("scroll"));
    });

    // Open a second tab via "+" New tab button.
    await page.getByRole("button", { name: "New tab" }).click();
    await expect(page.locator("text=NEW COMPARISON")).toBeVisible();
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.getByText("beta left").first()).toBeVisible({ timeout: 10000 });

    // Verify 2 tabs exist in order and Tab 2 is active.
    const tabBar = page.getByTestId("tab-bar");
    await expect(tabBar.getByRole("tab")).toHaveCount(2);
    await expect(tabBar.getByTestId("tab-0")).toContainText("alpha-left.txt");
    await expect(tabBar.getByTestId("tab-1")).toContainText("beta-left.txt");
    await expect(tabBar.getByTestId("tab-1")).toHaveAttribute("aria-selected", "true");

    // Switch back to Tab 1 so Tab 1 is active across reload.
    await tabBar.getByTestId("tab-0").click();
    await expect(tabBar.getByTestId("tab-0")).toHaveAttribute("aria-selected", "true");
    // Give debounced persistence + IndexedDB a moment to settle.
    await page.waitForTimeout(500);

    await page.reload();

    // Both tabs restored in exact order, Tab 1 still active, scroll restored.
    await expect(page.getByTestId("tab-bar").getByRole("tab")).toHaveCount(2, { timeout: 10000 });
    await expect(page.getByTestId("tab-0")).toContainText("alpha-left.txt");
    await expect(page.getByTestId("tab-1")).toContainText("beta-left.txt");
    await expect(page.getByTestId("tab-0")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // Wait for requestAnimationFrame scroll restoration.
    await page.waitForTimeout(200);
    const restoredScroll = await page
      .locator(".flex-1.overflow-auto.bg-bc-bg")
      .first()
      .evaluate((el) => el.scrollTop);
    expect(restoredScroll).toBeGreaterThanOrEqual(200);
  });

  test("closing a dirty tab prompts Save/Discard/Cancel and never discards silently", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    await mockFilePicker(page, [
      { name: "dirty-l.txt", content: "L1\nL2" },
      { name: "dirty-r.txt", content: "R1\nL2" },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // Copy a block to mark the tab dirty.
    await page.locator("button[title='Copy current block left to right']").click();
    await expect(page.getByTestId("tab-0")).toHaveAttribute("data-dirty", "true");

    // Click tab close button -> prompt appears, tab stays open.
    await page.getByTestId("tab-0").locator("xpath=..").locator("button[title='Close tab']").click();
    const dialog = page.getByTestId("dirty-close-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Save" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Discard" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Cancel" })).toBeVisible();

    // Cancel keeps tab open and dirty.
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("tab-0")).toHaveAttribute("data-dirty", "true");

    // Close again and Discard closes the tab and returns to Home.
    await page.getByTestId("tab-0").locator("xpath=..").locator("button[title='Close tab']").click();
    await page.getByTestId("dirty-close-dialog").getByRole("button", { name: "Discard" }).click();
    await expect(page.locator("text=NEW COMPARISON")).toBeVisible();
  });

  test("locking a session shows a lock badge and rejects copy with a clear error", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    await mockFilePicker(page, [
      { name: "lock-l.txt", content: "left line\ncommon" },
      { name: "lock-r.txt", content: "right line\ncommon" },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // Lock the session explicitly.
    await page.getByRole("button", { name: "Lock session" }).click();
    const badge = page.getByTestId("locked-session-badge");
    await expect(badge).toBeVisible();
    await expect(badge).toHaveAttribute("title", "Read-only session. Unlock in Session settings.");

    // Attempt copy -> rejected with clear error and Save right stays disabled.
    await page.locator("button[title='Copy current block left to right']").click();
    await expect(page.locator("text=/Read-only session is locked/")).toBeVisible();
    await expect(page.locator("button[title='Save right']")).toBeDisabled();

    // Unlock explicitly -> copy now succeeds.
    await page.getByRole("button", { name: "Unlock session" }).click();
    await expect(badge).toHaveCount(0);
    await page.locator("button[title='Copy current block left to right']").click();
    await expect(page.locator("text=Block copied")).toBeVisible();
    await expect(page.locator("button[title='Save right']")).toBeEnabled();
  });

  test("Session Manager search & tags and Workspace restore with missing-file re-pick row", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "schema.ts", content: "export const a = 1;" },
      { name: "schema.bak.ts", content: "export const a = 2;" },
    ]);

    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });

    // Open Session Manager, add a tag, search by tag and format.
    await page.getByRole("button", { name: "Sessions" }).click();
    const modal = page.getByTestId("session-manager-modal");
    await expect(modal).toBeVisible();
    await modal.locator("button[title='Add tag']").first().click();
    await modal.locator("input[placeholder='tag']").fill("release-v2");
    await modal.locator("input[placeholder='tag']").press("Enter");
    await expect(modal.getByText("release-v2")).toBeVisible();

    await modal.getByLabel("Search sessions").fill("release-v2 typescript");
    await expect(modal.getByText("schema.ts").first()).toBeVisible();
    await modal.getByLabel("Search sessions").fill("no-such-match-xyz");
    await expect(modal.getByText("No sessions match your filter.")).toBeVisible();
    await modal.getByLabel("Close Session Manager").click();

    // Save current tab as a workspace, then seed a workspace with a dead mem:// file
    // and verify the re-pick needed row renders cleanly.
    await page.getByRole("button", { name: "Workspaces" }).click();
    const wsModal = page.getByTestId("workspace-manager-modal");
    await expect(wsModal).toBeVisible();
    await wsModal.getByLabel("Workspace name").fill("My Workspace");
    await wsModal.getByRole("button", { name: "Save As" }).click();
    await expect(wsModal.getByText("My Workspace").first()).toBeVisible();
    await wsModal.getByLabel("Close Workspaces").click();

    // Wait for debounced store persistence to land before mutating localStorage directly.
    await page.waitForTimeout(450);

    // Seed a workspace referencing missing mem:// files and reload.
    await page.evaluate(() => {
      const raw = window.localStorage.getItem("beyond-compare-store");
      if (!raw) return;
      const parsed = JSON.parse(raw);
      parsed.state.workspaces.push({
        id: "ws-stale",
        name: "Stale Files WS",
        tabs: [
          {
            id: "tab-stale-1",
            sessionId: "stale-sess",
            pinned: false,
            dirty: false,
            title: "gone-left.txt ↔ gone-right.txt",
            navigation: {
              index: 0,
              stack: [
                {
                  id: "stale-desc",
                  view: "text",
                  inputs: {
                    left: { slot: "left", path: "mem://f9999/gone-left.txt", displayName: "gone-left.txt", kind: "file" },
                    right: { slot: "right", path: "mem://f9998/gone-right.txt", displayName: "gone-right.txt", kind: "file" },
                  },
                  createdAt: Date.now(),
                },
              ],
            },
          },
        ],
        activeTabId: "tab-stale-1",
        tabState: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      });
      window.localStorage.setItem("beyond-compare-store", JSON.stringify(parsed));
    });

    await page.reload();
    await page.getByRole("button", { name: /Workspaces|My Workspace/ }).click();
    const wsModalAfter = page.getByTestId("workspace-manager-modal");
    await expect(wsModalAfter.getByText("Stale Files WS")).toBeVisible();
    await expect(wsModalAfter.getByTestId("workspace-repick-row")).toContainText("re-pick needed");
  });
});
