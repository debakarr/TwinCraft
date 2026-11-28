import { test, expect } from "@playwright/test";
import { mockFilePicker, mockDirectoryPicker } from "./helpers";
import {
  LEGACY_STORAGE_KEY,
  STORAGE_KEY,
} from "../src/lib/sessions/legacyStorage";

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
        "twincraft.app.v1",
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
  test("state saved under the legacy storage key is imported and the legacy key is kept", async ({
    page,
  }) => {
    const legacy = JSON.stringify({
      state: {
        theme: "dark",
        fontSize: 17,
        sessions: [
          {
            id: "legacy-session",
            name: "Legacy Session",
            type: "text",
            left_path: "mem://f998/left.txt",
            right_path: "mem://f998/right.txt",
            created: Date.now(),
            modified: Date.now(),
          },
        ],
      },
      version: 0,
    });
    await page.addInitScript(
      ([legacyKey, newKey, value]) => {
        // Simulate a profile from before the rename: only the legacy key exists.
        if (!sessionStorage.getItem("seeded")) {
          sessionStorage.setItem("seeded", "1");
          localStorage.removeItem(newKey);
          localStorage.setItem(legacyKey, value);
        }
      },
      [LEGACY_STORAGE_KEY, STORAGE_KEY, legacy]
    );
    await page.goto("/");
    await expect(page.locator("text=Legacy Session").first()).toBeVisible({ timeout: 10000 });
    await page.waitForTimeout(600);

    const stored = await page.evaluate(
      ([legacyKey, newKey]) => ({
        legacy: localStorage.getItem(legacyKey),
        current: localStorage.getItem(newKey),
      }),
      [LEGACY_STORAGE_KEY, STORAGE_KEY]
    );
    expect(stored.legacy).not.toBeNull();
    expect(stored.current).toContain("Legacy Session");
  });
});
