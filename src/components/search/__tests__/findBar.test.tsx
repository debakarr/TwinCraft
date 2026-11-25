import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import {
  BookmarksMenu,
  ClipboardCompareModal,
  FindReplaceBar,
  GoToDialog,
} from "@/components/search";
import { DEFAULT_SEARCH_QUERY, executeSearch, stepMatchIndex } from "@/lib/search";

describe("FindReplaceBar, GoToDialog, BookmarksMenu, and ClipboardCompareModal rendering", () => {
  it("renders per-pane counts, active match index, wrap math, and truncated warning", () => {
    const query = { ...DEFAULT_SEARCH_QUERY, text: "alpha", scope: "both" as const };
    const out = executeSearch(
      { left: "alpha one\nalpha two", right: "alpha three" },
      query
    );
    expect("result" in out).toBe(true);
    if (!("result" in out)) return;

    const total = out.result.matches.length;
    expect(total).toBe(3);
    expect(stepMatchIndex(0, total, "next")).toBe(1);
    expect(stepMatchIndex(2, total, "next")).toBe(0);
    expect(stepMatchIndex(0, total, "prev")).toBe(2);

    const html = renderToStaticMarkup(
      <FindReplaceBar
        query={query}
        replacement=""
        result={{ ...out.result, truncated: true }}
        error={null}
        searching={false}
        activeIndex={1}
        showReplace={false}
        readOnly={false}
        allowedScopes={["both", "left", "right"]}
        focusToken={1}
        onQueryChange={() => {}}
        onReplacementChange={() => {}}
        onToggleReplace={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        onReplaceOne={() => {}}
        onReplaceAll={() => {}}
        onClose={() => {}}
      />
    );

    expect(html).toContain("2/3");
    expect(html).toContain("3 matches in 2 panes");
    expect(html).toContain("(L:2 R:1)");
    expect(html).toContain("Results capped");
  });

  it("renders invalid regex error alert without throwing, and disables replace when read-only", () => {
    const html = renderToStaticMarkup(
      <FindReplaceBar
        query={{ ...DEFAULT_SEARCH_QUERY, text: "(unclosed", regex: true }}
        replacement="x"
        result={null}
        error="Invalid regular expression: /(unclosed/giu: Unterminated group"
        searching={false}
        activeIndex={-1}
        showReplace
        readOnly
        allowedScopes={["both", "left", "right"]}
        focusToken={1}
        onQueryChange={() => {}}
        onReplacementChange={() => {}}
        onToggleReplace={() => {}}
        onNext={() => {}}
        onPrev={() => {}}
        onReplaceOne={() => {}}
        onReplaceAll={() => {}}
        onClose={() => {}}
      />
    );

    expect(html).toContain('role="alert"');
    expect(html).toContain("Unterminated group");
    expect(html).toContain("Replace is disabled in read-only");
    expect(html).toContain("disabled");
  });

  it("renders GoToDialog, BookmarksMenu, and ClipboardCompareModal cleanly without innerHTML", () => {
    const goToHtml = renderToStaticMarkup(
      <GoToDialog
        docs={{ left: "line 1\nline 2", right: "other" }}
        availablePanes={["left", "right"]}
        defaultPane="left"
        onJump={() => {}}
        onClose={() => {}}
      />
    );
    expect(goToHtml).toContain('role="dialog"');
    expect(goToHtml).toContain("Go to");

    const bmHtml = renderToStaticMarkup(
      <BookmarksMenu
        bookmarks={[{ pane: "left", line: 4, slot: 1, lineText: "const x = 1;", createdAt: 1 }]}
        chordActive={false}
        onToggleCurrent={() => {}}
        onJump={() => {}}
        onReanchor={() => {}}
        onClearAll={() => {}}
      />
    );
    expect(bmHtml).toContain('data-testid="bookmarks-count"');

    const clipHtml = renderToStaticMarkup(
      <ClipboardCompareModal
        message="Clipboard permission was denied."
        targetDescription="right.txt"
        onConfirm={() => {}}
        onClose={() => {}}
      />
    );
    expect(clipHtml).toContain("Paste into a new session");
    expect(clipHtml).toContain("Held in memory only");
  });
});
