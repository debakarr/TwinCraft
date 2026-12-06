import { test, expect, type Page } from "@playwright/test";
import { mockFilePicker, mockSaveFilePicker } from "./helpers";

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
});
