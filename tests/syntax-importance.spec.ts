import { test, expect } from "@playwright/test";
import { mockDirectoryPicker, mockFilePicker, mockSaveFilePicker } from "./helpers";

async function openTextFiles(
  page: import("@playwright/test").Page,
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
}

async function openFolderCompare(
  page: import("@playwright/test").Page,
  left: Record<string, string>,
  right: Record<string, string>
) {
  await mockDirectoryPicker(page, [
    { name: "left-folder", files: left },
    { name: "right-folder", files: right },
  ]);
  await page.goto("/");
  await page.getByRole("button", { name: /Folder Compare/ }).click();
  await page.locator("button[title='Browse...']").first().click();
  await page.locator("button[title='Browse...']").nth(1).click();
  await page.getByRole("button", { name: "Compare", exact: true }).click();
}

test.describe("Syntax highlighting and grammar-driven importance (#8)", () => {
  test("highlights TS and Python tokens in light and dark themes and carries multi-line state", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const tsLeft = [
      "/* multi-line block",
      "   still a comment */",
      'const msg = "hello"; // left note',
      "const tpl = `line 1",
      "// still inside template string`;",
      "export const count = 42;",
    ].join("\n");
    const tsRight = [
      "/* multi-line block",
      "   still a comment */",
      'const msg = "hello"; // right note',
      "const tpl = `line 1",
      "// still inside template string`;",
      "export const count = 99;",
    ].join("\n");

    await openTextFiles(
      page,
      { name: "sample.ts", content: tsLeft },
      { name: "sample.ts", content: tsRight }
    );

    await expect(page.locator('[data-token="keyword"]').first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-token="string"]').first()).toBeVisible();
    await expect(page.locator('[data-token="comment"]').first()).toBeVisible();
    await expect(page.locator('[data-token="number"]').first()).toBeVisible();

    // Multi-line block comment line 2 must be classified as comment
    await expect(
      page.locator('[data-pane="left"] [data-token="comment"]', { hasText: "still a comment" }).first()
    ).toBeVisible();

    // Multi-line template literal line 5 must stay string (not comment)
    await expect(
      page
        .locator('[data-pane="left"] [data-token="string"]', {
          hasText: "// still inside template string",
        })
        .first()
    ).toBeVisible();

    await page.screenshot({ path: "test-results/syntax-ts-light.png" });

    // Toggle dark theme and verify tokens remain rendered
    await page.locator("button[title*='theme' i], button[aria-label*='theme' i]").first().click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await expect(page.locator('[data-token="keyword"]').first()).toBeVisible();
    await page.screenshot({ path: "test-results/syntax-ts-dark.png" });

    expect(errors).toEqual([]);
  });

  test("highlights Python tokens and multi-line docstrings in light and dark themes", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const pyLeft = [
      '"""module docstring',
      '# still inside docstring"""',
      "def greet(name):",
      '    return f"hi {name}"  # left comment',
    ].join("\n");
    const pyRight = [
      '"""module docstring',
      '# still inside docstring"""',
      "def greet(name):",
      '    return f"hello {name}"  # right comment',
    ].join("\n");

    await openTextFiles(
      page,
      { name: "greet.py", content: pyLeft },
      { name: "greet.py", content: pyRight }
    );
    await expect(
      page.locator('[data-pane="left"] [data-token="keyword"]', { hasText: "def" }).first()
    ).toBeVisible({ timeout: 10000 });
    await expect(
      page
        .locator('[data-pane="left"] [data-token="string"]', { hasText: "# still inside docstring" })
        .first()
    ).toBeVisible();
    await page.screenshot({ path: "test-results/syntax-py-light.png" });

    await page.locator("button[title*='theme' i], button[aria-label*='theme' i]").first().click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await expect(
      page.locator('[data-pane="left"] [data-token="keyword"]', { hasText: "def" }).first()
    ).toBeVisible();
    await page.screenshot({ path: "test-results/syntax-py-dark.png" });

    expect(errors).toEqual([]);
  });

  test("unimportant comments style distinctly and 'Minor' hides them from diff count; 'ignore' makes lines equal", async ({
    page,
  }) => {
    await openTextFiles(
      page,
      { name: "code.ts", content: "const x = 1; // left note\nconst y = 2;\n" },
      { name: "code.ts", content: "const x = 1;\nconst y = 2;\n" }
    );

    // Default: comments are unimportant -> 1 difference shown, styled as unimportant
    await expect(page.getByText("1/1 differences")).toBeVisible({ timeout: 10000 });
    await expect(page.locator('[data-unimportant="true"]').first()).toBeVisible();

    // Toggle "Ignore unimportant differences" (Minor) -> hides it from diff count
    await page.getByTestId("ignore-unimportant-toggle").click();
    await expect(page.getByText("No differences").first()).toBeVisible();
    await expect(page.getByTestId("diff-live-region")).toHaveText("No differences");

    // Turn Minor back off, then set Comments -> Ignore in Importance rules popover
    await page.getByTestId("ignore-unimportant-toggle").click();
    await expect(page.getByText("1/1 differences")).toBeVisible();

    await page.getByTestId("importance-menu-btn").click();
    await page.getByTestId("importance-comments-select").selectOption("ignore");
    await page.getByRole("button", { name: "Close importance settings" }).click();

    // Now code // left note equals code in the engine itself
    await expect(page.getByText("No differences").first()).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Modified:\\s*0/")).toBeVisible();
  });

  test("Folder Compare rules-based mode with comments ignored treats comment-only TS diffs as equal", async ({
    page,
  }) => {
    await openFolderCompare(
      page,
      { "mod.ts": "export const x = 1; // note A\n" },
      { "mod.ts": "export const x = 1;\n" }
    );

    await expect(page.locator("text=/Different:\\s*1/")).toBeVisible({ timeout: 10000 });

    await page.getByTestId("folder-rules-mode-toggle").click();
    await page.getByTestId("folder-ignore-comments-toggle").click();

    await expect(page.locator("text=/Equal:\\s*1/")).toBeVisible({ timeout: 10000 });
    await expect(page.locator("text=/Different:\\s*0/")).toBeVisible();
  });

  test("syntax highlighting toggle works per session, persists across reload, and malformed input never throws", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await openTextFiles(
      page,
      { name: "broken.ts", content: 'const s = "unterminated string\n/* unclosed comment\n' },
      { name: "broken.ts", content: 'const s = "unterminated string 2\n/* unclosed comment\n' }
    );

    const toggle = page.getByTestId("syntax-highlight-toggle");
    await expect(toggle).toHaveAttribute("aria-pressed", "true", { timeout: 10000 });
    await expect(page.locator('[data-token="keyword"]').first()).toBeVisible();

    // Disable syntax highlighting
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-pressed", "false");
    await expect(page.locator('[data-token="keyword"]')).toHaveCount(0);

    // Wait for debounced persistence, then reload
    await page.waitForTimeout(500);
    await page.reload();

    await expect(page.getByTestId("syntax-highlight-toggle")).toHaveAttribute(
      "aria-pressed",
      "false",
      { timeout: 10000 }
    );
    await expect(page.locator('[data-token="keyword"]')).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});
