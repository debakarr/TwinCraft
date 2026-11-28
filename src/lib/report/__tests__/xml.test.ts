import { describe, expect, it } from "vitest";
import { REPORT_VERSION, type ReportDocument } from "../types";
import { renderReport, renderXml, streamReportChunks } from "../render";
import { extensionForReportFormat, mimeForReportFormat } from "../escape";

const HOSTILE = `a<b>&"c" \u0000\u0007 end`;

const doc: ReportDocument = {
  reportVersion: REPORT_VERSION,
  meta: {
    title: HOSTILE,
    generatedAt: "2026-01-01T00:00:00.000Z",
    appVersion: "1.0.0",
    view: "folder",
    left: "/l",
    right: "/r",
    rulesSummary: ["ignore <case>"],
  },
  summary: { equal: 1, different: 2, added: 0, removed: 0, modified: 2, errors: 0, extras: { k: "v&w" } },
  sections: [
    {
      id: "rows",
      title: "Rows",
      columns: [
        { id: "path", label: "Path" },
        { id: "status", label: "Status", align: "right" },
      ],
      rows: [{ id: "r1", status: "different", cells: { path: HOSTILE, status: "different" } }],
    },
    {
      id: "text",
      title: "Text",
      blocks: [
        {
          kind: "text-side-by-side",
          lines: [{ marker: "~", status: "modified", leftNum: 1, rightNum: 1, leftText: "<old>", rightText: "new & ]]>" }],
        },
        { kind: "image", dataUrl: "data:image/png;base64,AAAA", alt: "pic", width: 2, height: 3 },
      ],
    },
  ],
};

/** Minimal well-formedness check: balanced tags, no raw `<` or bare `&` in text or attributes. */
function assertWellFormed(xml: string) {
  expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
  const body = xml.replace(/^<\?xml[^>]*\?>/, "");
  const stack: string[] = [];
  let last = 0;
  for (const m of body.matchAll(/<(\/?)([A-Za-z][\w-]*)((?:\s+[\w:-]+="[^"<]*")*)\s*(\/?)>/g)) {
    const text = body.slice(last, m.index);
    expect(text).not.toMatch(/<|&(?!(amp|lt|gt|quot);)/);
    expect(m[3]).not.toMatch(/&(?!(amp|lt|gt|quot);)/);
    if (m[1]) expect(stack.pop()).toBe(m[2]);
    else if (!m[4]) stack.push(m[2]);
    last = m.index! + m[0].length;
  }
  expect(body.slice(last)).not.toMatch(/[<&]/);
  expect(stack).toEqual([]);
}

describe("XML report renderer", () => {
  it("is well-formed with hostile text, control characters and CDATA terminators", () => {
    const xml = renderXml(doc);
    assertWellFormed(xml);
    expect(xml).toContain("a&lt;b&gt;&amp;&quot;c&quot;  end");
    expect(xml).not.toMatch(/[\u0000-\u0008]/);
    expect(xml).toContain("new &amp; ]]&gt;");
  });

  it("carries rows, columns, meta, summary and extras", () => {
    const xml = renderXml(doc);
    expect(xml).toContain('<report reportVersion="1">');
    expect(xml).toContain('<summary equal="1" different="2"');
    expect(xml).toContain('<extra name="k">v&amp;w</extra>');
    expect(xml).toContain('<column id="status" label="Status" align="right"/>');
    expect(xml).toContain('<row id="r1" status="different"><cell column="path">');
  });

  it("never embeds image data URLs", () => {
    const xml = renderXml(doc);
    expect(xml).not.toContain("data:image");
    expect(xml).toContain('alt="pic"');
  });

  it("streams the same bytes as the synchronous renderer", async () => {
    let streamed = "";
    for await (const chunk of streamReportChunks(doc, "xml")) streamed += chunk;
    expect(streamed).toBe(renderXml(doc));
    expect(renderReport(doc, "xml")).toBe(streamed);
  });

  it("uses the .xml extension and an XML MIME type", () => {
    expect(extensionForReportFormat("xml")).toBe("xml");
    expect(mimeForReportFormat("xml")).toMatch(/^application\/xml/);
  });
});
