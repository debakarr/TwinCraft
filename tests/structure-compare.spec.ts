import { test, expect, type Page } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker, mockSaveFilePicker } from "./helpers";

async function openTextFiles(
  page: Page,
  left: { name: string; content: string },
  right: { name: string; content: string }
) {
  await mockSaveFilePicker(page, "save");
  await mockFilePicker(page, [left, right]);
  await page.goto("/");
  await page.getByRole("button", { name: /Text Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
  await expect(page.getByTestId("text-compare-grid")).toBeVisible({ timeout: 10_000 });
}

test.describe("Structure compare", () => {
  test("lists JSON changes by path and ignores key order", async ({ page }) => {
    await openTextFiles(
      page,
      {
        name: "config.json",
        content: '{\n  "name": "api",\n  "replicas": 2,\n  "tags": ["a", "b"],\n  "updatedAt": "mon"\n}\n',
      },
      {
        name: "config.json",
        content:
          '{\n  "replicas": 3,\n  "name": "api",\n  "tags": ["b", "a"],\n  "updatedAt": "tue",\n  "debug": true\n}\n',
      }
    );

    await page.getByTestId("structure-compare-btn").click();
    await expect(page.getByTestId("details-panel")).toBeVisible();
    await expect(page.getByTestId("details-tab-structure")).toHaveAttribute("aria-selected", "true");

    const paths = page.getByTestId("structure-path");
    await expect(page.getByTestId("structure-summary")).toContainText("5 structural changes");
    await expect(paths).toContainText(["$.replicas", "$.tags[0]", "$.tags[1]", "$.updatedAt", "$.debug"]);

    await page.getByTestId("structure-array-match").selectOption("unordered");
    await page.getByTestId("structure-ignore-keys").fill("updatedAt");
    await expect(page.getByTestId("structure-summary")).toContainText("2 structural changes");
    await expect(paths).toHaveText(["$.replicas", "$.debug"]);

    // Hiding a kind filters the list.
    await page.getByTestId("structure-filter-added").click();
    await expect(paths).toHaveText(["$.replicas"]);

    // Clicking a change moves the text cursor to its line.
    await page.getByTestId("structure-row").first().click();
    await page.getByTestId("details-tab-text").click();
    await expect(page.getByTestId("details-cursor-pos")).toContainText("Line 2");
  });

  test("calls formatting-only edits structurally equal", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "a.json", content: '{"a":1,"b":[1,2]}\n' },
      { name: "b.json", content: '{\n  "b": [\n    1,\n    2\n  ],\n  "a": 1\n}\n' }
    );
    await page.getByTestId("structure-compare-btn").click();
    await expect(page.getByTestId("structure-summary")).toContainText("Structurally equal");
  });

  test("compares TOML files by key path", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "pyproject.toml", content: '[project]\nname = "app"\nversion = "1.0"\n\n[tool.ruff]\nline-length = 88\n' },
      { name: "pyproject.toml", content: '[tool.ruff]\nline-length = 100\n\n[project]\nversion = "1.0"\nname = "app"\n' }
    );
    await page.getByTestId("structure-compare-btn").click();
    await expect(page.getByTestId("structure-summary")).toContainText("1 structural change");
    await expect(page.getByTestId("structure-path")).toHaveText(['$.tool.ruff["line-length"]']);
  });

  test("hints when JSON differs only in formatting and opens the Structure tab", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "a.json", content: '{"a":1,"b":[1,2]}\n' },
      { name: "b.json", content: '{\n  "b": [\n    1,\n    2\n  ],\n  "a": 1\n}\n' }
    );
    const hint = page.getByTestId("formatting-only-hint");
    await expect(hint).toContainText("Only formatting or key order differs");
    await page.getByTestId("formatting-only-show-structure").click();
    await expect(page.getByTestId("details-tab-structure")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("structure-summary")).toContainText("Structurally equal");
    // The hint steps aside while the Structure tab is showing.
    await expect(hint).toHaveCount(0);
  });

  test("no formatting hint when the data differs", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "a.yaml", content: "a: 1\nb: 2\n" },
      { name: "b.yaml", content: "a: 1\nb: 3\n" }
    );
    await expect(page.locator("text=/Modified:/")).toBeVisible();
    await expect(page.getByTestId("formatting-only-hint")).toHaveCount(0);
  });

  test("formatting hint can be dismissed", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "a.yaml", content: "a: 1\nb: 2\n" },
      { name: "b.yaml", content: "b: 2\na:   1\n" }
    );
    await expect(page.getByTestId("formatting-only-hint")).toBeVisible();
    await page.getByTestId("formatting-only-dismiss").click();
    await expect(page.getByTestId("formatting-only-hint")).toHaveCount(0);
  });

  test("compares YAML and explains parse errors", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "deploy.yaml", content: "name: api\nreplicas: 2\n" },
      { name: "deploy.yaml", content: "name: api\nreplicas: [\n" }
    );
    await page.getByTestId("structure-compare-btn").click();
    await expect(page.getByTestId("structure-error")).toContainText("The right file is not valid YAML");
  });

  test("is not offered for plain text", async ({ page }) => {
    await openTextFiles(
      page,
      { name: "a.txt", content: "one\n" },
      { name: "b.txt", content: "two\n" }
    );
    await expect(page.getByTestId("structure-compare-btn")).toHaveCount(0);
    await page.getByTestId("details-panel-toggle-btn").click();
    await expect(page.getByTestId("details-tab-structure")).toBeDisabled();
  });

  test("folder compare treats reformatted JSON and YAML as equal in Structure mode", async ({ page }) => {
    await mockDirectoryPicker(page, [
      {
        name: "left-folder",
        files: { "app.json": '{"a":1,"b":[1,2]}', "deploy.yaml": "replicas: 2\nname: api\n", "x.json": '{"v":1}' },
      },
      {
        name: "right-folder",
        files: {
          "app.json": '{\n  "b": [1, 2],\n  "a": 1\n}\n',
          "deploy.yaml": "name: api\nreplicas: 2\n",
          "x.json": '{"v":2}',
        },
      },
    ]);
    await page.goto("/");
    await page.getByRole("button", { name: /Folder Compare/ }).click();
    await page.locator("button[title='Browse...']").first().click();
    await page.locator("button[title='Browse...']").nth(1).click();
    await page.getByRole("button", { name: "Compare", exact: true }).click();

    await expect(page.locator("text=/Different:\\s*3/")).toBeVisible({ timeout: 10000 });
    await page.getByTestId("folder-structure-mode-toggle").click();
    await expect(page.getByTestId("folder-structure-mode-toggle")).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("text=/Equal:\\s*2/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Different:\\s*1/")).toBeVisible();
  });
});
