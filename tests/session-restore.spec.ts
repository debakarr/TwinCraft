import { test, expect } from "@playwright/test";
import { mockFilePicker, mockDirectoryPicker } from "./helpers";

test.describe("Session restore across reload", () => {
  test("text compare survives a page reload with results intact", async ({ page }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "same\nleft version\nsame end" },
      { name: "right.txt", content: "same\nright version\nsame end" },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Text Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });
    // Give the best-effort IndexedDB persist a moment to land.
    await page.waitForTimeout(500);

    await page.reload();
    // The comparison view is restored (not Home), with no dead-file error…
    await expect(page.locator("text=/differences/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=Not loaded in this session")).toBeHidden();
    await expect(page.locator("text=Couldn")).toBeHidden();
    // …and the actual content is back, not just the shell.
    await expect(page.getByText("left version").first()).toBeVisible();
    await expect(page.getByText("right version").first()).toBeVisible();
  });

  test("folder compare survives a page reload", async ({ page }) => {
    await mockDirectoryPicker(page, [
      { name: "left-folder", files: { "same.txt": "identical", "diff.txt": "left" } },
      { name: "right-folder", files: { "same.txt": "identical", "diff.txt": "right" } },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=diff.txt").first()).toBeVisible();
    await page.waitForTimeout(500);

    await page.reload();
    await expect(page.locator("text=/Equal:/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=Not loaded in this session")).toBeHidden();
    await expect(page.locator("text=diff.txt").first()).toBeVisible();
  });

  test("sessions with unrestorable files are badged instead of failing silently", async ({
    page,
  }) => {
    await page.goto("/");
    // Seed a session whose mem:// keys resolve to nothing.
    await page.evaluate(() => {
      window.localStorage.setItem(
        "beyond-compare-store",
        JSON.stringify({
          state: {
            theme: "light",
            fontSize: 14,
            sessions: [
              {
                id: "dead-session",
                name: "Text Compare",
                type: "text",
                left_path: "mem://f999/left.txt",
                right_path: "mem://f999/right.txt",
                created: Date.now(),
                modified: Date.now(),
              },
            ],
          },
          version: 0,
        })
      );
    });
    await page.reload();
    await expect(page.locator("text=re-pick").first()).toBeVisible({ timeout: 10000 });
  });
});
