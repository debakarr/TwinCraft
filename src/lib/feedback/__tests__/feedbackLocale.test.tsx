import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { FormattedMessage, connectI18nSeams, setLocale } from "@/lib/i18n";
import { tf } from "@/lib/feedback";
import { FolderProgressPanel } from "@/components/folder/FolderProgressPanel";
import { FolderUndoHistoryPanel } from "@/components/folder/FolderUndoHistoryPanel";

afterEach(async () => {
  await setLocale("en");
});

describe("Feedback and folder dialogs are localized (#33)", () => {
  it("resolves feedback keys through the active locale and falls back to English", async () => {
    connectI18nSeams();
    await setLocale("en");
    expect(tf("feedback.action.retry")).toBe("Retry");
    expect(tf("feedback.panel.moreToasts", { count: 3 })).toBe("+3 more");

    await setLocale("de");
    expect(tf("feedback.action.retry")).not.toBe("Retry");
    expect(tf("feedback.boundary.title")).not.toBe("Something went wrong");
    expect(tf("feedback.panel.moreToasts", { count: 3 })).toContain("3");
    // Unknown keys never leak a blank string.
    expect(tf("feedback.does.not.exist", undefined, "fallback")).toBe("fallback");
  });

  it("renders rich text with plurals in the folder confirmation messages", async () => {
    await setLocale("en");
    const html = (count: number) =>
      renderToStaticMarkup(
        <FormattedMessage
          id="folder.mergeConfirm.deleteTrash"
          values={{ count }}
          components={{ code: (c) => <b>{c}</b> }}
        />
      );
    expect(html(1)).toBe("Move to Trash / delete <b>1</b> item");
    expect(html(2)).toBe("Move to Trash / delete <b>2</b> items");
    await setLocale("de");
    expect(html(2)).toContain("<b>2</b>");
    expect(html(2)).not.toContain("Move to Trash");
  });

  it("translates the progress summary and undo-history chrome", async () => {
    const result = {
      summary: { done: 2, skipped: 1, failed: 0, cancelled: 0, bytesTransferred: 0, elapsedMs: 10 },
      cancelled: false,
    } as unknown as Parameters<typeof FolderProgressPanel>[0]["lastResult"];
    const render = () =>
      renderToStaticMarkup(
        <FolderProgressPanel
          progress={null}
          lastResult={result}
          canUndoLast
          onUndoLast={() => {}}
          onDismissSummary={() => {}}
        />
      );
    await setLocale("en");
    expect(render()).toContain("Operation complete: 2 completed, 1 skipped");
    await setLocale("de");
    const de = render();
    expect(de).not.toContain("completed");
    expect(de).not.toContain("Operation complete");

    const history = () =>
      renderToStaticMarkup(
        <FolderUndoHistoryPanel
          batches={[]}
          readOnly={false}
          onUndoBatch={() => {}}
          onUndoEntry={() => {}}
          onClearHistory={() => {}}
        />
      );
    await setLocale("en");
    expect(history()).toContain("No folder operations recorded");
    await setLocale("de");
    expect(history()).not.toContain("No folder operations recorded");
  });
});
