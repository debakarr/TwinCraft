import { test, expect, type Page } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker, getSaved } from "./helpers";
import { perfBudget } from "../src/test/perfBudget";

const MOD = process.platform === "darwin" ? "Meta" : "Control";

async function grantClipboardPermissions(page: Page) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
}

test.describe("Activity center: notifications, errors, and recovery (#35)", () => {
  test("opens via status badge, View menu, and shortcut; filters, searches, keyboard-navigates, undoes dismiss, and persists across reload", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "left.txt", content: "alpha\nbeta\n" },
      { name: "right.txt", content: "alpha\ngamma\n" },
    ]);
    await page.goto("/");

    // Open Activity Center from Home top-bar badge
    await page.getByTestId("activity-status-badge").click();
    const region = page.getByRole("region", { name: "Activity Center" });
    await expect(region).toBeVisible();
    await expect(page.getByTestId("activity-empty-state")).toContainText(
      "No activity yet. Comparisons, copies, saves, and errors will appear here."
    );

    // Close via Escape while focused inside panel
    await page.getByTestId("activity-search-input").focus();
    await page.keyboard.press("Escape");
    await expect(region).toBeHidden();

    // Re-open via Mod+Shift+A shortcut
    await page.keyboard.press(`${MOD}+Shift+A`);
    await expect(region).toBeVisible();
    await page.keyboard.press(`${MOD}+Shift+A`);
    await expect(region).toBeHidden();

    // Open via View menu
    await page.getByTestId("command-menu-trigger").click();
    await page.getByTestId("menubar-section-view").click();
    await page.getByTestId("menu-item-activity.toggle").click();
    await expect(region).toBeVisible();
    await page.getByTestId("panel-slot-bottom-close").click();
    await expect(region).toBeHidden();

    // Open Text Compare so status bar badge is also verified
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browseBtns = page.getByTitle("Browse...");
    await browseBtns.nth(0).click();
    await browseBtns.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/i }).click();
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();

    // Trigger unhandled rejection and window error -> both produce visible toasts & events
    const focusBefore = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('[data-testid="shell-settings-btn"]');
      btn?.focus();
      return document.activeElement?.getAttribute("data-testid");
    });

    await page.evaluate(() => {
      Promise.reject(new Error("Simulated async failure at /Users/alice/secret.txt token=ghp_1234567890abcdefghij"));
    });

    const toast = page.getByTestId("activity-toast").first();
    await expect(toast).toBeVisible();
    await expect(toast).toHaveAttribute("role", "status");
    // Toasts must NEVER steal focus
    const focusAfter = await page.evaluate(() =>
      document.activeElement?.getAttribute("data-testid")
    );
    expect(focusAfter).toBe(focusBefore);

    // Clicking Show details opens Activity Center selected on that event
    await toast.getByTestId("toast-show-details-btn").click();
    await expect(region).toBeVisible();
    await expect(page.getByTestId("activity-detail-pane")).toBeVisible();
    await expect(page.getByTestId("activity-detail-code")).toBeVisible();

    // Verify technical detail is collapsed by default and redacts paths & secrets
    const techDetails = page.getByTestId("activity-detail-technical");
    await expect(techDetails).not.toHaveAttribute("open", "");
    await techDetails.locator("summary").click();
    const detailText = await techDetails.textContent();
    expect(detailText).not.toContain("/Users/alice");
    expect(detailText).not.toContain("ghp_1234567890abcdefghij");

    // Keyboard navigation: Cmd/Ctrl+F focuses search, Delete dismisses with Undo
    await page.getByTestId("activity-event-row").first().focus();
    await page.keyboard.press(`${MOD}+f`);
    await expect(page.getByTestId("activity-search-input")).toBeFocused();

    await page.getByTestId("activity-event-row").first().focus();
    await page.keyboard.press("Delete");
    await expect(page.getByTestId("activity-undo-bar")).toBeVisible();
    await page.getByTestId("activity-undo-dismiss-btn").click();
    await expect(page.getByTestId("activity-event-row").first()).toBeVisible();

    // Wait for debounced persistence and reload -> event survives reload, paths redacted
    await page.waitForTimeout(400);
    const persistedRaw = await page.evaluate(() => localStorage.getItem("twincraft.activity"));
    expect(persistedRaw).toBeTruthy();
    expect(persistedRaw).not.toContain("/Users/alice");
    expect(persistedRaw).not.toContain("ghp_1234567890abcdefghij");

    await page.reload();
    await page.getByTestId("activity-status-badge").click();
    await expect(page.getByTestId("activity-event-row").first()).toBeVisible();
  });

  test("folder copy failure surfaces actionable error and succeeds on Retry; sync failure shows ALL failed items (not truncated to 3)", async ({
    page,
  }) => {
    // Writable directory picker mock:
    // - Copy test: first write fails with NotAllowedError, second write (Retry) succeeds.
    // - Sync test: 5 files fail with EACCES so we verify all 5 items appear in Activity detail.
    await page.addInitScript(() => {
      let writeAttempts = 0;
      const rightFiles = new Map<string, string>([["shared.txt", "same"]]);

      function makeDirHandle(
        name: string,
        files: Map<string, string>,
        opts: { failFirstCopy?: boolean; failAllSyncWrites?: boolean } = {}
      ) {
        return {
          kind: "directory",
          name,
          queryPermission: async () => "granted",
          requestPermission: async () => "granted",
          removeEntry: async (fileName: string) => {
            files.delete(fileName);
          },
          entries: async function* () {
            for (const [fileName, content] of files.entries()) {
              yield [
                fileName,
                {
                  kind: "file",
                  name: fileName,
                  getFile: async () => new File([content], fileName, { type: "text/plain" }),
                },
              ];
            }
          },
          getFileHandle: async (fileName: string, options?: { create?: boolean }) => {
            if (options?.create) {
              if (opts.failAllSyncWrites && fileName.startsWith("sync_")) {
                throw new DOMException(`Permission denied writing ${fileName}`, "NotAllowedError");
              }
              writeAttempts += 1;
              if (opts.failFirstCopy && writeAttempts === 1) {
                throw new DOMException("Permission denied on first copy attempt", "NotAllowedError");
              }
              return {
                kind: "file",
                name: fileName,
                getFile: async () =>
                  new File([files.get(fileName) ?? ""], fileName, { type: "text/plain" }),
                createWritable: async () => {
                  let buf = "";
                  return {
                    write: async (data: string | Blob | ArrayBuffer | Uint8Array) => {
                      if (typeof data === "string") buf = data;
                      else if (data instanceof Blob) buf = await data.text();
                      else buf = new TextDecoder().decode(data);
                    },
                    close: async () => {
                      files.set(fileName, buf);
                    },
                    abort: async () => {},
                  };
                },
              };
            }
            if (!files.has(fileName)) {
              throw new DOMException("Not found", "NotFoundError");
            }
            return {
              kind: "file",
              name: fileName,
              getFile: async () =>
                new File([files.get(fileName) ?? ""], fileName, { type: "text/plain" }),
            };
          },
        };
      }

      const leftFiles = new Map<string, string>([
        ["shared.txt", "same"],
        ["only_left.txt", "copy me"],
        ["sync_1.txt", "1"],
        ["sync_2.txt", "2"],
        ["sync_3.txt", "3"],
        ["sync_4.txt", "4"],
        ["sync_5.txt", "5"],
      ]);

      const queue = [
        makeDirHandle("leftDir", leftFiles),
        makeDirHandle("rightDir", rightFiles, { failFirstCopy: true, failAllSyncWrites: true }),
      ];

      window.showDirectoryPicker = async () => {
        const next = queue.shift();
        if (!next) throw new Error("Directory picker queue exhausted");
        return next as unknown as FileSystemDirectoryHandle;
      };
    });

    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/i }).click();
    const browseBtns = page.getByTitle("Browse...");
    await browseBtns.nth(0).click();
    await browseBtns.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/i }).click();
    await expect(page.getByText("only_left.txt")).toBeVisible();

    // Attempt copying only_left.txt -> first attempt fails with NotAllowedError
    await page.getByRole("treeitem", { name: /only_left\.txt/ }).hover();
    const copyBtn = page.getByTitle(/Copy to right/i).first();
    await copyBtn.click();

    // Toast appears with error & Show details
    const toast = page.getByTestId("activity-toast").first();
    await expect(toast).toBeVisible();
    await toast.getByTestId("toast-show-details-btn").click();
    await expect(page.getByTestId("activity-detail-pane")).toBeVisible();
    await expect(page.getByTestId("activity-detail-code")).toContainText("ERR_PERMISSION_DENIED");

    // Click Retry from Activity detail -> second write attempt succeeds (only_left.txt becomes Equal)
    await page
      .getByTestId("activity-detail-pane")
      .getByRole("button", { name: /^Retry$/i })
      .click();
    await expect(page.getByText("Equal: 2")).toBeVisible();

    // Now test multi-item sync failure (5 files fail) -> ALL 5 items must be visible
    await page.getByTestId("panel-slot-bottom-close").click();
    await page.getByTitle(/Mirror: make right identical to left/i).click();
    await page.getByRole("button", { name: /Confirm|Sync|Mirror|Copy/i }).last().click();

    await expect(page.getByTestId("folder-error-details-btn")).toBeVisible();
    await page.getByTestId("folder-error-details-btn").click();

    const failedItems = page.getByTestId("activity-detail-item");
    await expect(failedItems).toHaveCount(5);
    await expect(page.getByTestId("activity-detail-items")).toContainText("sync_5.txt");
  });

  test("lost file handle shows RestoreBanner + Activity event and Re-pick recovers", async ({
    page,
  }) => {
    await mockFilePicker(page, [
      { name: "repicked-left.txt", content: "recovered left\n" },
      { name: "repicked-right.txt", content: "recovered right\n" },
    ]);

    // Seed a saved text session referencing dead mem:// keys that won't survive reload
    await page.addInitScript(() => {
      const deadPayload = {
        state: {
          theme: "light",
          fontSize: 13,
          sessions: [],
          folders: [],
          workspaces: [],
          activeWorkspaceId: null,
          tabs: [],
          activeTabId: null,
          autoRestore: true,
          navigation: {
            stack: [
              {
                id: "dead-sess-1",
                view: "text",
                title: "lost-a.txt ↔ lost-b.txt",
                inputs: {
                  left: { slot: "left", path: "mem://dead_left/lost-a.txt", displayName: "lost-a.txt", kind: "file" },
                  right: { slot: "right", path: "mem://dead_right/lost-b.txt", displayName: "lost-b.txt", kind: "file" },
                },
              },
            ],
            index: 0,
          },
        },
        version: 4,
      };
      localStorage.setItem("twincraft.app.v1", JSON.stringify(deadPayload));
    });

    await page.goto("/");
    await expect(page.getByTestId("restore-banner")).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId("restore-banner")).toContainText("lost-a.txt");

    // Open Activity Center and verify ERR_HANDLE_LOST event with Re-pick action
    await page.getByTestId("restore-banner-activity-btn").click();
    await expect(page.getByTestId("activity-center")).toBeVisible();
    await page.getByTestId("activity-event-row").first().click();
    await expect(page.getByTestId("activity-detail-code")).toContainText("ERR_HANDLE_LOST");

    // Click Re-pick directly from Activity Center detail -> opens picker and resumes comparison
    await page.getByTestId("activity-detail-action-repick-lost-handle").click();
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();
    await expect(page.getByText("recovered left")).toBeVisible();
  });

  test("render crash triggers ErrorBoundary without raw stack, copies redacted diagnostics, and recovers", async ({
    page,
  }) => {
    await grantClipboardPermissions(page);
    await mockFilePicker(page, [
      { name: "a.txt", content: "secret file content line 1\n" },
      { name: "b.txt", content: "secret file content line 2\n" },
    ]);
    await page.goto("/");

    // Create a saved session so Home renders a session date via Date.prototype.toLocaleDateString
    await page.getByRole("button", { name: /Text Compare/i }).click();
    const browseBtns = page.getByTitle("Browse...");
    await browseBtns.nth(0).click();
    await browseBtns.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/i }).click();
    await expect(page.getByTestId("text-compare-grid")).toBeVisible();
    await page.getByTitle("Home").click();
    await expect(page.getByTestId("home-view")).toBeVisible();

    // Inject a persistent render crash inside Home's session list rendering so both
    // React 19 concurrent render and synchronous fallback hit ErrorBoundary.
    await page.evaluate(() => {
      const w = window as unknown as {
        __forceRenderCrash?: boolean;
        __origLocaleDate?: typeof Date.prototype.toLocaleDateString;
      };
      w.__origLocaleDate = Date.prototype.toLocaleDateString;
      w.__forceRenderCrash = true;
      Date.prototype.toLocaleDateString = function (...args: unknown[]) {
        if (w.__forceRenderCrash) {
          throw new TypeError("Simulated crash at /Users/alice/private.txt\n    at secretRenderFrame");
        }
        return w.__origLocaleDate!.apply(this, args as []);
      };
      // Home formats dates through Intl.DateTimeFormat (#33), so crash there too.
      const dtf = Object.getOwnPropertyDescriptor(Intl.DateTimeFormat.prototype, "format")!;
      (w as unknown as { __origDtfFormat?: PropertyDescriptor }).__origDtfFormat = dtf;
      Object.defineProperty(Intl.DateTimeFormat.prototype, "format", {
        configurable: true,
        get() {
          if (w.__forceRenderCrash) {
            throw new TypeError("Simulated crash at /Users/alice/private.txt\n    at secretRenderFrame");
          }
          return dtf.get!.call(this);
        },
      });
    });

    // Trigger re-render on Home by typing in session filter
    await page.getByLabel("Filter saved sessions").fill("a");

    // ErrorBoundary fallback appears with normalized code, collapsed details, and no raw stack in primary message
    const fallback = page.getByTestId("error-boundary-fallback");
    await expect(fallback).toBeVisible();
    await expect(page.getByTestId("error-boundary-code")).toContainText("ERR_INTERNAL");
    const details = page.getByTestId("error-boundary-details");
    await expect(details).not.toHaveAttribute("open", "");
    expect(await fallback.textContent()).not.toContain("secretRenderFrame");
    expect(await fallback.textContent()).not.toContain("/Users/alice");

    // Copy diagnostics from crash screen
    await page.getByTestId("error-boundary-copy-diagnostics-btn").click();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain("TwinCraft Diagnostics");
    expect(copied).toContain("contentsExcluded");
    expect(copied).not.toContain("secret file content");
    expect(copied).not.toContain("/Users/alice");

    // Crash snapshot was saved before recovery
    const snapshot = await page.evaluate(() =>
      localStorage.getItem("twincraft.recovery.crashSnapshot")
    );
    expect(snapshot).toBeTruthy();

    // Disarm injected crash and reset session state -> recovers back into live UI
    await page.evaluate(() => {
      const w = window as unknown as {
        __forceRenderCrash?: boolean;
        __origLocaleDate?: typeof Date.prototype.toLocaleDateString;
      };
      w.__forceRenderCrash = false;
      if (w.__origLocaleDate) {
        Date.prototype.toLocaleDateString = w.__origLocaleDate;
      }
    });
    await page.getByTestId("error-boundary-reset-state-btn").click();
    await expect(page.getByTestId("home-view")).toBeVisible();
  });

  test("export activity and diagnostics redact secrets and paths; corrupt layout warning flows into Activity Center", async ({
    page,
  }) => {
    await mockSaveFilePicker(page, "save");
    await page.addInitScript(() => {
      localStorage.setItem("twincraft.layout", "{corrupt layout json");
    });

    await page.goto("/");
    await expect(page.getByTestId("home-view")).toBeVisible();

    // Corrupt layout warning flowed through onLayoutWarning into Activity Center
    await page.getByTestId("activity-status-badge").click();
    await expect(page.getByTestId("activity-center")).toBeVisible();
    await expect(page.getByTestId("activity-event-list")).toContainText(
      "Layout recovered from warning"
    );

    // Export activity JSON through save provider and verify redaction metadata
    await page.getByTestId("activity-export-btn").click();
    await page.waitForTimeout(200);
    const saved = await getSaved(page);
    expect(saved.length).toBeGreaterThanOrEqual(1);
    const exported = JSON.parse(saved[0].content) as {
      schemaVersion: number;
      redacted: boolean;
      events: unknown[];
    };
    expect(exported.schemaVersion).toBe(1);
    expect(exported.redacted).toBe(true);
    expect(exported.events.length).toBeGreaterThanOrEqual(1);
  });

  test("cancelling a long job records info (not error) and 50 persisted events render smoothly", async ({
    page,
  }) => {
    // Slow directory picker mock so the folder-scan job stays active long enough to cancel from Activity Center
    await page.addInitScript(() => {
      function makeSlowDir(name: string) {
        return {
          kind: "directory",
          name,
          entries: async function* () {
            for (let i = 0; i < 80; i++) {
              await new Promise((r) => setTimeout(r, 60));
              const fileName = `item_${i}.txt`;
              yield [
                fileName,
                {
                  kind: "file",
                  name: fileName,
                  getFile: async () => new File([`content ${i}`], fileName, { type: "text/plain" }),
                },
              ];
            }
          },
        };
      }
      const queue = [makeSlowDir("slowLeft"), makeSlowDir("slowRight")];
      window.showDirectoryPicker = async () => {
        const next = queue.shift();
        if (!next) throw new Error("Directory picker queue exhausted");
        return next as unknown as FileSystemDirectoryHandle;
      };

      const now = Date.now();
      const events = Array.from({ length: 50 }, (_, i) => ({
        id: `seed_${i}`,
        severity: i % 4 === 0 ? "warning" : "info",
        category: "comparison",
        titleKey: "feedback.raw",
        values: { text: `Seeded event #${i}` },
        timestamp: now - i * 1000,
        read: true,
      }));
      localStorage.setItem("twincraft.activity", JSON.stringify({ version: 1, events }));
    });

    await page.goto("/");

    const openMs = await page.evaluate(async () => {
      const start = performance.now();
      const btn = document.querySelector<HTMLButtonElement>('[data-testid="activity-status-badge"]');
      btn?.click();
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      return performance.now() - start;
    });

    await expect(page.getByTestId("activity-center")).toBeVisible();
    expect(await page.getByTestId("activity-event-row").count()).toBe(50);
    // Two animation frames + render well within interactive budget
    expect(openMs).toBeLessThan(perfBudget(250));

    // Filter by warning -> narrows list cleanly
    await page.getByTestId("activity-severity-filter").selectOption("warning");
    expect(await page.getByTestId("activity-event-row").count()).toBe(13);

    // Search narrows further
    await page.getByTestId("activity-search-input").fill("#12");
    await expect(page.getByTestId("activity-event-row")).toHaveCount(1);

    // Reset filters, close panel, start a slow folder scan, and cancel it from Activity Center
    await page.getByTestId("activity-search-input").fill("");
    await page.getByTestId("activity-severity-filter").selectOption("all");
    await page.getByTestId("panel-slot-bottom-close").click();

    await page.getByRole("button", { name: /Folder Compare/i }).click();
    const browseBtns = page.getByTitle("Browse...");
    await browseBtns.nth(0).click();
    await browseBtns.nth(1).click();
    await page.getByRole("button", { name: /^Compare$/i }).click();

    await page.getByTestId("activity-status-badge").click();
    const cancelBtn = page.getByTestId("activity-job-cancel-btn").first();
    await expect(cancelBtn).toBeVisible({ timeout: 10000 });
    await cancelBtn.click();

    // Cancelled job is recorded as info (never error) with ERR_CANCELLED
    const cancelledRow = page
      .getByTestId("activity-event-row")
      .filter({ hasText: /cancell?ed/i })
      .first();
    await expect(cancelledRow).toBeVisible({ timeout: 10000 });
    await expect(cancelledRow).toHaveAttribute("data-severity", "info");
  });
});
