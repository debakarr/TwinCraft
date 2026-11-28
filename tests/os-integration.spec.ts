import { test, expect, type Page } from "@playwright/test";

/** Dispatch a synthetic OS file drop with the given in-memory files. */
async function dropFiles(page: Page, files: Array<{ name: string; text: string }>): Promise<void> {
  await page.evaluate((list) => {
    const dt = new DataTransfer();
    for (const f of list) dt.items.add(new File([f.text], f.name, { type: "text/plain" }));
    for (const type of ["dragenter", "dragover", "drop"]) {
      document.body.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }, files);
}

test.describe("OS integration (#28)", () => {
  test("dropping two files opens a compare tab; dropping one opens the launcher", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();

    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.items.add(new File(["x"], "x.txt"));
      document.body.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId("launch-drop-overlay")).toBeVisible();

    await dropFiles(page, [
      { name: "left.txt", text: "alpha\nbeta\n" },
      { name: "right.txt", text: "alpha\ngamma\n" },
    ]);
    await expect(page.getByTestId("launch-drop-overlay")).toHaveCount(0);
    await expect(page.getByTestId("tab-bar").getByRole("tab")).toHaveCount(1);
    await expect(page.getByTestId("tab-0")).toContainText("left.txt");
    await expect(page.getByText("gamma").first()).toBeVisible({ timeout: 10000 });

    await dropFiles(page, [{ name: "solo.txt", text: "only\n" }]);
    await expect(page.getByTestId("compare-dialog")).toBeVisible();
    await expect(page.getByTestId("tab-bar").getByRole("tab")).toHaveCount(1);
  });

  test("non-file drags do not show the drop overlay", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await page.evaluate(() => {
      const dt = new DataTransfer();
      dt.setData("text/plain", "just text");
      document.body.dispatchEvent(new DragEvent("dragenter", { dataTransfer: dt, bubbles: true, cancelable: true }));
    });
    await expect(page.getByTestId("launch-drop-overlay")).toHaveCount(0);
  });

  test("a twincraft:// link from the OS shows the launcher instead of opening files", async ({ page }) => {
    await page.addInitScript(() => {
      const w = window as unknown as { twincraftDesktop?: unknown; __emitLaunch?: (p: unknown) => void };
      let cb: ((p: unknown) => void) | null = null;
      w.twincraftDesktop = {
        platform: "darwin",
        isDesktop: false,
        launch: {
          drain: async () => [],
          onRequest: (fn: (p: unknown) => void) => {
            cb = fn;
            return () => {
              cb = null;
            };
          },
          resolveDrop: async () => null,
        },
      };
      w.__emitLaunch = (p) => cb?.(p);
    });
    await page.goto("/");
    await expect(page.getByTestId("home-palette-btn")).toBeVisible();
    await page.evaluate(() => {
      (window as unknown as { __emitLaunch: (p: unknown) => void }).__emitLaunch({
        source: "url",
        readOnly: true,
        inputs: [
          { rootId: "f1", name: "a.txt", kind: "file" },
          { rootId: "f2", name: "b.txt", kind: "file" },
        ],
        errors: [],
      });
    });
    await expect(page.getByTestId("compare-dialog")).toBeVisible();
    await expect(page.getByTestId("tab-bar").getByRole("tab")).toHaveCount(0);

    // Malformed requests surface an error and the app keeps working.
    await page.evaluate(() => {
      (window as unknown as { __emitLaunch: (p: unknown) => void }).__emitLaunch({
        source: "argv",
        inputs: [],
        errors: ["Cannot open \"x\": not found or not accessible."],
      });
    });
    await expect(page.getByText("not found or not accessible").first()).toBeVisible();
  });
});
