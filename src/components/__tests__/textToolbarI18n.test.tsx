import { afterEach, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DisplayControls } from "@/components/DisplayControls";
import { DiffStrategyControls } from "@/components/DiffStrategyControls";
import { SyntaxImportanceControls, DEFAULT_SYNTAX_DISPLAY_OPTIONS } from "@/components/SyntaxImportanceControls";
import { BookmarksMenu } from "@/components/search/BookmarksMenu";
import { DEFAULT_IMPORTANCE_RULES } from "@/lib/compare/rules";
import { DEFAULT_DIFF_OPTIONS } from "@/lib/diff/strategy";
import { setLocale } from "@/lib/i18n";
import { DEFAULT_TEXT_DISPLAY_SETTINGS } from "@/lib/views/textDisplay";
import { StructurePanel } from "@/components/text/StructurePanel";

const noop = () => {};

function renderToolbar(): string {
  return renderToStaticMarkup(
    <>
      <DisplayControls
        settings={DEFAULT_TEXT_DISPLAY_SETTINGS}
        effectiveLayout="side-by-side"
        autoNarrowLayout={false}
        onChange={noop}
        detailsOpen={false}
        onToggleDetails={noop}
      />
      <SyntaxImportanceControls
        syntaxOptions={{ ...DEFAULT_SYNTAX_DISPLAY_OPTIONS }}
        onChangeSyntaxOptions={noop}
        importance={{ ...DEFAULT_IMPORTANCE_RULES }}
        onChangeImportance={noop}
      />
      <DiffStrategyControls
        diffOptions={DEFAULT_DIFF_OPTIONS}
        onChangeDiffOptions={noop}
        leftSelection={null}
        rightSelection={null}
        onChangeLeftSelection={noop}
        onChangeRightSelection={noop}
        totalLeftLines={0}
        totalRightLines={0}
      />
      <BookmarksMenu
        bookmarks={[]}
        chordActive={false}
        onToggleCurrent={noop}
        onJump={noop}
        onReanchor={noop}
        onClearAll={noop}
      />
    </>
  );
}

afterEach(async () => {
  await setLocale("en");
});

describe("Text Compare toolbar localization", () => {
  it("renders English by default", () => {
    const html = renderToolbar();
    expect(html).toContain("Side-by-Side");
    expect(html).toContain("Algo: Auto");
    expect(html).toContain('title="Toggle syntax highlighting"');
    expect(html).toContain("Bookmarks (Ctrl+K then 0–9 or Enter to toggle, J/K to cycle)");
  });

  it("renders German after switching the locale", async () => {
    await setLocale("de");
    const html = renderToolbar();
    expect(html).toContain("Nebeneinander");
    expect(html).toContain("Algo: Automatisch");
    expect(html).toContain('title="Syntaxhervorhebung umschalten"');
    expect(html).toContain("Lesezeichen (Ctrl+K, dann 0–9");
    expect(html).not.toContain("Side-by-Side");
  });

  it("renders the Structure tab in German", async () => {
    await setLocale("de");
    const html = renderToStaticMarkup(
      <StructurePanel leftDoc={'{"a":1}'} rightDoc={'{"a":2,"b":3}'} leftLanguage="json" rightLanguage="json" />
    );
    expect(html).toContain("2 strukturelle Änderungen");
    expect(html).toContain("Als Text kopieren");
    const broken = renderToStaticMarkup(
      <StructurePanel leftDoc="{" rightDoc="{}" leftLanguage="json" rightLanguage="json" />
    );
    expect(broken).toContain("Die linke Datei ist kein gültiges JSON");
  });
});
