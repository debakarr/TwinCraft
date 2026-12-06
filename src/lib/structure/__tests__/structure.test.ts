import { describe, expect, it } from "vitest";
import {
  compareStructuredText,
  formatPath,
  formatStructureReport,
  nodeToValue,
  parseStructure,
  parseYamlStructure,
  structureLanguageFor,
} from "../index";

function compare(left: string, right: string, opts = {}) {
  const res = compareStructuredText(left, right, opts);
  if (!res.ok) throw new Error(`parse failed: ${res.error.message}`);
  return res.result;
}

describe("parseStructure", () => {
  it("matches JSON.parse on valid documents", () => {
    const samples = [
      '{"a":1,"b":[true,false,null],"c":{"d":"x\\ny\\u00e9"}}',
      "[]",
      "-0.5e+3",
      '"\\"quoted\\""',
      '{"nested":[[[{"deep":[1,2,{"x":null}]}]]]}',
    ];
    for (const s of samples) {
      const res = parseStructure(s);
      expect(res.ok).toBe(true);
      if (res.ok) expect(nodeToValue(res.root)).toEqual(JSON.parse(s));
    }
  });

  it("tracks the line of keys and values", () => {
    const res = parseStructure('{\n  "a": 1,\n  "b": {\n    "c": [\n      2\n    ]\n  }\n}');
    expect(res.ok).toBe(true);
    if (!res.ok || res.root.type !== "object") return;
    expect(res.root.entries.map((e) => [e.key, e.keyLine])).toEqual([
      ["a", 2],
      ["b", 3],
    ]);
    const b = res.root.entries[1].value;
    expect(b.type === "object" && b.entries[0].value.type === "array" && b.entries[0].value.items[0].line).toBe(5);
  });

  it("reports syntax errors with a position", () => {
    const res = parseStructure('{\n  "a": 1,\n  "b": }');
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error.line).toBe(3);
      expect(res.error.message).toMatch(/Unexpected character/);
    }
  });

  it("rejects comments and trailing commas in strict mode but accepts them as JSONC", () => {
    const text = '{\n  // comment\n  "a": [1, 2,], /* block */\n  "b": 2,\n}';
    expect(parseStructure(text).ok).toBe(false);
    const res = parseStructure(text, { allowComments: true });
    expect(res.ok).toBe(true);
    if (res.ok) expect(nodeToValue(res.root)).toEqual({ a: [1, 2], b: 2 });
  });

  it("rejects trailing content and leading zeros", () => {
    expect(parseStructure("{} {}").ok).toBe(false);
    expect(parseStructure("012").ok).toBe(false);
  });

  it("records duplicate keys and keeps the last value", () => {
    const res = parseStructure('{"a":1,"a":2}');
    expect(res.ok && res.duplicateKeys).toEqual(["a"]);
    if (res.ok) expect(nodeToValue(res.root)).toEqual({ a: 2 });
  });

  it("skips a byte-order mark", () => {
    expect(parseStructure('﻿{"a":1}').ok).toBe(true);
  });

  it("guards against runaway nesting", () => {
    const res = parseStructure("[".repeat(600) + "]".repeat(600));
    expect(res.ok).toBe(false);
  });
});

describe("compareStructures", () => {
  it("treats key order and formatting as equal", () => {
    const res = compare('{"a":1,"b":{"x":[1,2]}}', '{\n  "b": { "x": [1, 2] },\n  "a": 1\n}');
    expect(res.equal).toBe(true);
    expect(formatStructureReport(res)).toBe("Structurally equal");
  });

  it("reports added, removed, changed and type changes by path", () => {
    const res = compare(
      '{"name":"app","version":"1.0","deps":{"a":"^1"},"port":80}',
      '{"name":"app","version":"1.1","deps":{"b":"^2"},"port":"80"}'
    );
    expect(res.changes.map((c) => [c.kind, c.pathText])).toEqual([
      ["changed", "$.version"],
      ["removed", "$.deps.a"],
      ["added", "$.deps.b"],
      ["type", "$.port"],
    ]);
    expect(res.summary).toEqual({ added: 1, removed: 1, changed: 1, type: 1, total: 4 });
  });

  it("points changes at the source lines on each side", () => {
    const res = compare('{\n  "a": 1\n}', '{\n\n\n  "a": 2\n}');
    expect(res.changes[0]).toMatchObject({ leftLine: 2, rightLine: 4 });
  });

  it("compares arrays by index by default", () => {
    const res = compare("[1,2,3]", "[0,1,2,3]");
    expect(res.summary.total).toBe(4);
  });

  it("compares arrays as multisets when unordered", () => {
    expect(compare("[1,2,3]", "[3,1,2]", { arrayMatch: "unordered" }).equal).toBe(true);
    const res = compare("[1,2,2]", "[2,1,4]", { arrayMatch: "unordered" });
    expect(res.changes.map((c) => [c.kind, c.pathText])).toEqual([
      ["removed", "$[2]"],
      ["added", "$[2]"],
    ]);
  });

  it("pairs array objects by key", () => {
    const left = '[{"id":1,"v":"a"},{"id":2,"v":"b"}]';
    const right = '[{"id":0,"v":"new"},{"id":1,"v":"a"},{"id":2,"v":"B"}]';
    const res = compare(left, right, { arrayMatch: "key", arrayKey: "id" });
    expect(res.changes.map((c) => [c.kind, c.pathText])).toEqual([
      ["changed", "$[2].v"],
      ["added", "$[0]"],
    ]);
  });

  it("falls back to index matching when an item lacks the key", () => {
    const res = compare('[{"id":1},{"x":2}]', '[{"id":1},{"x":3}]', { arrayMatch: "key" });
    expect(res.changes.map((c) => c.pathText)).toEqual(["$[1].x"]);
  });

  it("honours numeric tolerance, ignore case and ignored keys", () => {
    expect(compare('{"n":1.0001}', '{"n":1}', { numericTolerance: 0.001 }).equal).toBe(true);
    expect(compare('{"n":1.0}', '{"n":1}').equal).toBe(true);
    expect(compare('{"s":"ABC"}', '{"s":"abc"}', { ignoreCase: true }).equal).toBe(true);
    expect(
      compare('{"a":1,"meta":{"updatedAt":"x"}}', '{"a":1,"meta":{"updatedAt":"y"}}', {
        ignoreKeys: ["updatedAt"],
      }).equal
    ).toBe(true);
  });

  it("stops at maxChanges and says so", () => {
    const left = JSON.stringify(Array.from({ length: 50 }, (_, i) => i));
    const right = JSON.stringify(Array.from({ length: 50 }, (_, i) => i + 1));
    const res = compare(left, right, { maxChanges: 10 });
    expect(res.changes).toHaveLength(10);
    expect(res.truncated).toBe(true);
    expect(res.equal).toBe(false);
    expect(formatStructureReport(res)).toMatch(/stopped after 10 changes/);
  });

  it("reports which side failed to parse", () => {
    const res = compareStructuredText("{}", "{");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.side).toBe("right");
  });
});

describe("formatPath", () => {
  it("quotes keys that are not identifiers", () => {
    expect(formatPath(["a", 0, "b-c", "", "$ok"])).toBe('$.a[0]["b-c"][""].$ok');
  });
});

describe("YAML structure", () => {
  it("parses YAML with lines, anchors and multiple documents", () => {
    const res = parseYamlStructure("base: &b\n  port: 80\nsvc:\n  <<: *b\n  name: api\nlist:\n  - 1\n  - two\n");
    expect(res.ok).toBe(true);
    if (!res.ok || res.root.type !== "object") return;
    expect(res.root.entries.map((e) => [e.key, e.keyLine])).toEqual([
      ["base", 1],
      ["svc", 3],
      ["list", 6],
    ]);
    const multi = parseYamlStructure("a: 1\n---\na: 2\n");
    expect(multi.ok && nodeToValue(multi.root)).toEqual([{ a: 1 }, { a: 2 }]);
  });

  it("reports YAML syntax errors with a position", () => {
    const res = parseYamlStructure("a: 1\n b: [\n");
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.line).toBeGreaterThanOrEqual(1);
  });

  it("records duplicate YAML keys instead of failing", () => {
    const res = parseYamlStructure("a: 1\na: 2\n");
    expect(res.ok && res.duplicateKeys).toEqual(["a"]);
  });

  it("compares a JSON file against its YAML twin", () => {
    const json = '{"name":"api","replicas":2,"ports":[80,443],"debug":false}';
    const yaml = "name: api\nreplicas: 3\nports:\n  - 80\n  - 443\ndebug: false\n";
    const res = compareStructuredText(json, yaml, { leftLanguage: "json", rightLanguage: "yaml" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.result.changes.map((c) => [c.kind, c.pathText, c.rightLine])).toEqual([
      ["changed", "$.replicas", 2],
    ]);
  });

  it("refuses alias bombs", () => {
    let doc = "a: &a [x, x, x, x, x, x, x, x, x, x]\n";
    let prev = "a";
    for (let i = 0; i < 9; i++) {
      const name = `l${i}`;
      doc += `${name}: &${name} [${Array(10).fill(`*${prev}`).join(", ")}]\n`;
      prev = name;
    }
    const res = parseYamlStructure(doc);
    expect(res.ok).toBe(false);
  });
});

describe("structureLanguageFor", () => {
  it("picks the language from the path, then the grammar", () => {
    expect(structureLanguageFor("conf/app.yml")).toBe("yaml");
    expect(structureLanguageFor("tsconfig.jsonc")).toBe("json");
    expect(structureLanguageFor("Cargo.toml", "hash")).toBe("toml");
    expect(structureLanguageFor("Gemfile", "hash")).toBeNull();
    expect(structureLanguageFor("data.txt", "json")).toBe("json");
    expect(structureLanguageFor("notes.txt", "none")).toBeNull();
  });
});

describe("folder engine structure test", () => {
  it("compares JSON/YAML pairs by data and other files by rules", async () => {
    const { compareContentFromBuffers } = await import("@/lib/folder/engine");
    const { mergeFolderCriteria, DEFAULT_FOLDER_CRITERIA } = await import("@/lib/folder/criteria");
    const criteria = mergeFolderCriteria(DEFAULT_FOLDER_CRITERIA, { content: "structure" });
    const enc = new TextEncoder();
    const info = (n: number) => ({ size: n, mtimeMs: 0, kind: "file" as const });
    const run = (lp: string, rp: string, l: string, r: string) =>
      compareContentFromBuffers({
        leftPath: lp,
        rightPath: rp,
        leftInfo: info(l.length),
        rightInfo: info(r.length),
        leftBytes: enc.encode(l),
        rightBytes: enc.encode(r),
        criteria,
      });

    expect(await run("a.json", "a.json", '{"a":1,"b":2}', '{\n "b": 2,\n "a": 1\n}')).toMatchObject({
      result: "equal",
      method: "structure",
    });
    const diff = await run("a.json", "a.yaml", '{"a":1}', "a: 2\n");
    expect(diff).toMatchObject({ result: "different", method: "structure" });
    expect(diff.reason).toContain("$.a");
    // Not JSON/YAML: falls through to the rules test.
    expect(await run("a.txt", "a.txt", "same\n", "same\n")).toMatchObject({ result: "equal" });
    // Broken JSON: compared as text, with a note.
    const broken = await run("a.json", "a.json", "{bad", "{bad!");
    expect(broken.result).toBe("different");
    expect(broken.reason).toMatch(/not valid JSON/);
  });
});
