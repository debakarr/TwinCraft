import { describe, it, expect } from "vitest";
import { buildMatchers, isIgnored, parseGitIgnore } from "../gitignore";

const root = (content: string) => [parseGitIgnore(content, "")];

describe("gitignore matching", () => {
  it("unanchored names match at any depth", () => {
    const m = root("*.log\nnode_modules");
    expect(isIgnored("app.log", false, m)).toBe(true);
    expect(isIgnored("a/b/app.log", false, m)).toBe(true);
    expect(isIgnored("node_modules", true, m)).toBe(true);
    expect(isIgnored("pkg/node_modules/x/index.js", false, m)).toBe(true);
    expect(isIgnored("src/app.ts", false, m)).toBe(false);
  });

  it("trailing slash matches directories only, never a same-named file", () => {
    const m = root("build/");
    expect(isIgnored("build", true, m)).toBe(true);
    expect(isIgnored("build/out.js", false, m)).toBe(true);
    expect(isIgnored("tools/build", false, m)).toBe(false);
  });

  it("patterns containing a slash are anchored to the .gitignore dir", () => {
    const m = root("/dist\ndocs/generated");
    expect(isIgnored("dist", true, m)).toBe(true);
    expect(isIgnored("dist/a.js", false, m)).toBe(true);
    expect(isIgnored("pkg/dist", true, m)).toBe(false);
    expect(isIgnored("docs/generated/x.md", false, m)).toBe(true);
    expect(isIgnored("a/docs/generated", true, m)).toBe(false);
  });

  it("supports leading, middle and trailing **", () => {
    const m = root("**/cache\na/**/b\nlogs/**");
    expect(isIgnored("cache", true, m)).toBe(true);
    expect(isIgnored("x/y/cache", true, m)).toBe(true);
    expect(isIgnored("a/b", true, m)).toBe(true);
    expect(isIgnored("a/x/y/b", true, m)).toBe(true);
    expect(isIgnored("logs/2024/app.txt", false, m)).toBe(true);
    expect(isIgnored("logs", true, m)).toBe(false);
  });

  it("single * and ? do not cross directory boundaries", () => {
    const m = root("src/*.gen.ts\nfile?.txt");
    expect(isIgnored("src/a.gen.ts", false, m)).toBe(true);
    expect(isIgnored("src/deep/a.gen.ts", false, m)).toBe(false);
    expect(isIgnored("file1.txt", false, m)).toBe(true);
    expect(isIgnored("file12.txt", false, m)).toBe(false);
  });

  it("negation re-includes, last match wins", () => {
    const m = root("*.env\n!example.env");
    expect(isIgnored("prod.env", false, m)).toBe(true);
    expect(isIgnored("example.env", false, m)).toBe(false);
  });

  it("cannot re-include a file inside an ignored directory", () => {
    const m = root("vendor/\n!vendor/keep.txt");
    expect(isIgnored("vendor/keep.txt", false, m)).toBe(true);
  });

  it("supports character classes and escapes", () => {
    const m = root("*.[oa]\n\\#notes\n\\!bang");
    expect(isIgnored("x.o", false, m)).toBe(true);
    expect(isIgnored("x.a", false, m)).toBe(true);
    expect(isIgnored("x.c", false, m)).toBe(false);
    expect(isIgnored("#notes", false, m)).toBe(true);
    expect(isIgnored("!bang", false, m)).toBe(true);
  });

  it("skips comments, blanks and malformed patterns", () => {
    expect(parseGitIgnore("# c\n\n   \n[z-a]\nok", "").patterns).toHaveLength(1);
  });

  it("nested .gitignore files apply only below their directory and can override", async () => {
    const files = new Map<string, File>([
      [".gitignore", new File(["*.tmp\n"], ".gitignore")],
      ["pkg/.gitignore", new File(["!keep.tmp\nlocal/\n"], ".gitignore")],
    ]);
    const m = await buildMatchers(files);
    expect(m.map((x) => x.baseDir)).toEqual(["", "pkg"]);
    expect(isIgnored("a.tmp", false, m)).toBe(true);
    expect(isIgnored("pkg/keep.tmp", false, m)).toBe(false);
    expect(isIgnored("keep.tmp", false, m)).toBe(true);
    expect(isIgnored("pkg/local/x", false, m)).toBe(true);
    expect(isIgnored("local/x", false, m)).toBe(false);
  });
});
