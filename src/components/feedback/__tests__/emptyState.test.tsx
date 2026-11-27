import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { EmptyState, type EmptyStateKind } from "@/components/feedback";
import { ToolButton } from "@/components/ComparisonShell";

const KINDS: EmptyStateKind[] = [
  "no-input",
  "loading",
  "no-results",
  "all-equal",
  "no-conflicts",
  "empty-folder",
  "unsupported",
  "read-only",
  "error",
];

describe("EmptyState (#34)", () => {
  it("renders every kind with a heading, a role, and a decorative icon", () => {
    for (const kind of KINDS) {
      const html = renderToStaticMarkup(<EmptyState kind={kind} title={`Title ${kind}`} description="Why." />);
      expect(html, kind).toContain(`data-kind="${kind}"`);
      expect(html, kind).toMatch(/<h2[^>]*>Title /);
      expect(html, kind).toContain('aria-hidden="true"');
      expect(html, kind).toContain(kind === "error" ? 'role="alert"' : 'role="status"');
    }
    expect(renderToStaticMarkup(<EmptyState kind="loading" title="x" />)).toContain('aria-busy="true"');
  });

  it("uses real buttons for actions, honours heading level, and hides detail until asked", () => {
    const html = renderToStaticMarkup(
      <EmptyState
        kind="error"
        title="Failed"
        headingLevel={3}
        primaryAction={{ label: "Retry", onClick: () => {} }}
        secondaryAction={{ label: "Other", onClick: () => {} }}
        helpTopicId="getting-started"
        detail="ENOENT: stack"
      />
    );
    expect(html).toMatch(/<h3[^>]*>Failed/);
    expect(html).toMatch(/<button[^>]*data-testid="empty-primary"[^>]*>Retry/);
    expect(html).toMatch(/<button[^>]*data-testid="empty-secondary"[^>]*>Other/);
    expect(html).toContain('data-testid="empty-help"');
    expect(html).not.toContain("ENOENT: stack");
    expect(html).toContain('aria-expanded="false"');
  });
});

describe("ToolButton disabled reasons (#34)", () => {
  it("keeps an explained disabled button focusable and describes it for assistive tech", () => {
    const html = renderToStaticMarkup(
      <ToolButton title="Copy" disabled disabledReason="Select items first." onClick={() => {}}>
        x
      </ToolButton>
    );
    expect(html).toContain('aria-disabled="true"');
    expect(html).not.toMatch(/\sdisabled(=|\s|>)/);
    expect(html).toContain('title="Copy — Select items first."');
    expect(html).toMatch(/aria-describedby="[^"]+"/);
    expect(html).toContain("Select items first.</span>");
  });

  it("still uses a native disabled attribute without a reason, and nothing when enabled", () => {
    expect(renderToStaticMarkup(<ToolButton title="Copy" disabled onClick={() => {}}>x</ToolButton>)).toMatch(/\sdisabled=""/);
    const enabled = renderToStaticMarkup(
      <ToolButton title="Copy" disabledReason="unused" onClick={() => {}}>x</ToolButton>
    );
    expect(enabled).not.toContain("aria-disabled");
    expect(enabled).toContain('title="Copy"');
  });
});
