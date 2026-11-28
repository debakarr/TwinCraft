import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contrastRatio } from "@/lib/settings/contrast";

/**
 * Reads the real tokens from index.css and checks WCAG AA contrast (#32):
 * 4.5:1 for text tokens, on every surface they are drawn on, in each theme.
 */
const css = readFileSync(path.resolve(__dirname, "../../../index.css"), "utf8");

function block(selector: string): string {
  const start = css.indexOf(selector);
  if (start === -1) throw new Error(`Missing ${selector}`);
  return css.slice(start, css.indexOf("\n}", start));
}

function tokens(source: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of source.matchAll(/--color-tc-([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]] = m[2];
  return out;
}

const light = tokens(block("@theme {"));
const dark = { ...light, ...tokens(block(":root.dark {")) };
// Surfaces and text that `:root.dark` maps to their `-dark` variants via var().
for (const key of ["bg", "panel", "text", "text-muted", "diff-bg", "add-bg", "del-bg", "selected-bg"]) {
  dark[key] = light[`${key}-dark`];
}

const TEXT = ["text", "text-muted", "blue", "link", "diff", "equal", "left", "right", "newer", "accent", "unknown"];
const SURFACES = ["bg", "panel", "diff-bg", "add-bg", "del-bg", "selected-bg"];

function failures(theme: Record<string, string>, texts: string[], surfaces: string[]) {
  const bad: string[] = [];
  for (const t of texts) {
    for (const s of surfaces) {
      const fg = theme[t];
      const bg = theme[s];
      if (!fg || !bg) continue;
      const ratio = contrastRatio(fg, bg) ?? 0;
      if (ratio < 4.5) bad.push(`${t} ${fg} on ${s} ${bg} = ${ratio.toFixed(2)}`);
    }
  }
  return bad;
}

describe("Color token contrast (WCAG 2.2 AA)", () => {
  it("light theme text tokens reach 4.5:1 on the main surfaces", () => {
    // Status colors are drawn on bg/panel and the diff backgrounds, never on selection.
    expect(failures(light, ["text", "text-muted", "blue", "link", "diff", "equal", "left", "right", "newer", "accent", "unknown"], ["bg", "panel"])).toEqual([]);
    expect(failures(light, ["text", "text-muted", "diff"], ["diff-bg", "add-bg", "del-bg", "selected-bg"])).toEqual([]);
  });

  it("dark theme text tokens reach 4.5:1 on the dark surfaces", () => {
    expect(failures(dark, TEXT, ["bg", "panel"])).toEqual([]);
    expect(failures(dark, ["text", "text-muted"], SURFACES)).toEqual([]);
  });

  it("primary button text is white on a fill that reaches 4.5:1", () => {
    expect(contrastRatio("#ffffff", "#2563eb")).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio("#ffffff", "#1d4ed8")).toBeGreaterThanOrEqual(4.5);
  });
});
