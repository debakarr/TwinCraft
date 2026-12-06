import { describe, expect, it } from "vitest";
import { compareStructuredText, nodeToValue, parseTomlStructure, structureLanguageFor } from "../index";

function parse(text: string): unknown {
  const res = parseTomlStructure(text);
  if (!res.ok) throw new Error(`parse failed: ${res.error.message} (line ${res.error.line})`);
  return nodeToValue(res.root);
}

function error(text: string) {
  const res = parseTomlStructure(text);
  if (res.ok) throw new Error("expected a parse error");
  return res.error;
}

describe("parseTomlStructure", () => {
  it("parses tables, dotted keys, arrays of tables and inline tables", () => {
    const doc = `
# top comment
title = "TOML Example"
site."google.com" = true

[owner]
name = 'Tom'   # trailing comment
dob = 1979-05-27T07:32:00-08:00

[database]
enabled = true
ports = [ 8000, 8001, 8002, ]
data = [ ["delta", "phi"], [3.14] ]
temp_targets = { cpu = 79.5, case = 72.0 }

[servers.alpha]
ip = "10.0.0.1"

[[products]]
name = "Hammer"
sku = 738594937

[[products]]

[[products]]
name = "Nail"
color = "gray"
`;
    expect(parse(doc)).toEqual({
      title: "TOML Example",
      site: { "google.com": true },
      owner: { name: "Tom", dob: "1979-05-27T07:32:00-08:00" },
      database: {
        enabled: true,
        ports: [8000, 8001, 8002],
        data: [["delta", "phi"], [3.14]],
        temp_targets: { cpu: 79.5, case: 72 },
      },
      servers: { alpha: { ip: "10.0.0.1" } },
      products: [{ name: "Hammer", sku: 738594937 }, {}, { name: "Nail", color: "gray" }],
    });
  });

  it("handles strings, escapes and multi-line forms", () => {
    expect(
      parse(
        [
          'a = "tab\\there \\u00e9 \\"q\\""',
          "b = 'C:\\Users\\nodejs'",
          'c = """',
          "line one",
          'line two"""',
          'd = """one \\',
          '    two"""',
          "e = '''",
          "raw \\n text'''",
        ].join("\n")
      )
    ).toEqual({
      a: 'tab\there é "q"',
      b: "C:\\Users\\nodejs",
      c: "line one\nline two",
      d: "one two",
      e: "raw \\n text",
    });
  });

  it("handles number forms", () => {
    expect(
      parse("a = +99\nb = -17\nc = 1_000\nd = 0xDEAD_BEEF\ne = 0o755\nf = 0b1101\ng = 5e+22\nh = -0.01\ni = inf\nj = 07:32:00")
    ).toEqual({ a: 99, b: -17, c: 1000, d: 0xdeadbeef, e: 0o755, f: 13, g: 5e22, h: -0.01, i: Infinity, j: "07:32:00" });
  });

  it("records lines for keys and values", () => {
    const res = parseTomlStructure('a = 1\n\n[t]\nb = "x"\n');
    if (!res.ok || res.root.type !== "object") throw new Error("bad parse");
    const t = res.root.entries[1];
    expect([res.root.entries[0].keyLine, t.keyLine]).toEqual([1, 3]);
    if (t.value.type !== "object") throw new Error("bad table");
    expect(t.value.entries[0].keyLine).toBe(4);
  });

  it("rejects redefinitions and malformed input with a line number", () => {
    expect(error("a = 1\na = 2")).toMatchObject({ line: 2, message: expect.stringContaining('"a"') });
    expect(error("[t]\nx = 1\n[t]\n")).toMatchObject({ line: 3, message: expect.stringContaining("more than once") });
    expect(error("t = { a = 1 }\n[t]\n")).toMatchObject({ line: 2 });
    expect(error("a = [1, 2\nb = 1")).toMatchObject({ message: expect.stringContaining("array") });
    expect(error('a = "open')).toMatchObject({ message: "Unterminated string" });
    expect(error("a = 1 b = 2")).toMatchObject({ line: 1 });
    expect(error("a = 01")).toMatchObject({ message: expect.stringContaining("Invalid") });
  });

  it("allows a header to define a table first created implicitly", () => {
    expect(parse("[a.b]\nx = 1\n[a]\ny = 2\n")).toEqual({ a: { b: { x: 1 }, y: 2 } });
  });
});

describe("TOML in structure compare", () => {
  it("detects TOML files by extension and well-known names", () => {
    expect(structureLanguageFor("pyproject.toml")).toBe("toml");
    expect(structureLanguageFor("/repo/Cargo.lock")).toBe("toml");
    expect(structureLanguageFor("Gemfile", "yaml")).toBeNull();
  });

  it("treats reordered TOML as equal and compares TOML against JSON by path", () => {
    const left = '[tool.app]\nname = "api"\nreplicas = 2\n';
    const right = '[tool.app]\nreplicas = 2\nname = "api"  # same data\n';
    const same = compareStructuredText(left, right, { leftLanguage: "toml", rightLanguage: "toml" });
    expect(same.ok && same.result.equal).toBe(true);

    const vsJson = compareStructuredText(left, '{"tool":{"app":{"name":"api","replicas":3}}}', {
      leftLanguage: "toml",
      rightLanguage: "json",
    });
    if (!vsJson.ok) throw new Error("parse failed");
    expect(vsJson.result.changes.map((c) => [c.kind, c.pathText])).toEqual([["changed", "$.tool.app.replicas"]]);
  });
});
