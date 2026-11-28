#!/usr/bin/env node
/**
 * Fails when a legacy product name, binary name, token prefix, bridge name or
 * storage key appears in tracked files or in the built output (issue #83).
 *
 * This file holds the literal patterns, so it is allowlisted. The legacy storage
 * keys are also allowed in `src/lib/sessions/legacyStorage.ts`, which imports old
 * profiles, `src/lib/legacyNames.ts` holds the format ids older files still carry,
 * and `electron-builder.yml` keeps the old snapshot extension associated.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const root = process.cwd();

const PATTERNS = [
  ["legacy product name", /beyond[ _-]?compare/i],
  ["legacy vendor name", /scooter\s*software|scootersoftware/i],
  ["legacy binary name", /\b(bcomp|bcompare)\b/i],
  ["legacy token prefix", /(?<![A-Za-z0-9_])(bc|dv)-[a-z][a-z0-9-]*/],
  ["legacy desktop bridge", /\b(bcDesktop|divergeDesktop)\b/],
  ["legacy IPC channel", /(?<![A-Za-z0-9_])bc:[a-zA-Z]/],
  // "diverge" is also an English verb, so match only identifier-like uses.
  ["previous product name", /\bDiverge\b(?![a-z])|\bdiverge[.:/_-]|\bDIVERGE_|\.diverge\b|\bdvgsnap\b/],
];

/** Files where specific patterns are allowed. */
const ALLOW = new Map([
  ["scripts/check-legacy-names.mjs", "*"],
  ["src/lib/sessions/legacyStorage.ts", ["legacy product name"]],
  ["src/lib/legacyNames.ts", ["previous product name"]],
  ["electron-builder.yml", ["previous product name"]],
  ["docs/NAMING.md", ["previous product name", "legacy desktop bridge"]],
  ["src/lib/__tests__/legacyNames.test.ts", ["previous product name", "legacy product name"]],
  ["src/lib/sessions/__tests__/legacyStorage.test.ts", ["previous product name", "legacy product name"]],
]);
const SKIP_DIR = /^(\.git|\.codegraph|\.projectmem|\.playwright-mcp|node_modules|dist|dist-cli|release|playwright-report|test-results)\//;
const SKIP_FILE = /(^|\/)pnpm-lock\.yaml$|\.(png|jpe?g|gif|webp|ico|icns|svg|woff2?|ttf|zip|gz|tgz)$/i;

function trackedFiles() {
  return execFileSync("git", ["ls-files", "-z"], { encoding: "utf8", cwd: root })
    .split("\0")
    .filter(Boolean)
    .filter((f) => !SKIP_DIR.test(f) && !SKIP_FILE.test(f));
}

function scanText(file, text, hits) {
  const allowed = ALLOW.get(file);
  if (allowed === "*") return;
  text.split("\n").forEach((line, i) => {
    for (const [name, re] of PATTERNS) {
      if (Array.isArray(allowed) && allowed.includes(name)) continue;
      if (re.test(line)) hits.push(`${file}:${i + 1}: ${name}: ${line.trim().slice(0, 100)}`);
    }
  });
}

export function scanFiles(files) {
  const hits = [];
  for (const f of files) {
    let text;
    try {
      text = fs.readFileSync(path.join(root, f), "utf8");
    } catch {
      continue;
    }
    if (text.includes("\u0000")) continue;
    scanText(f, text, hits);
  }
  return hits;
}

function builtFiles() {
  const out = [];
  for (const dir of ["dist/assets", "dist-cli"]) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const name of fs.readdirSync(abs)) {
      if (/\.(js|mjs|css)$/.test(name)) out.push(`${dir}/${name}`);
    }
  }
  return out;
}

function main() {
  const hits = scanFiles(trackedFiles());
  if (process.argv.includes("--built")) {
    const built = builtFiles();
    if (built.length === 0) hits.push("--built: no build output found (run pnpm build first)");
    for (const f of built) {
      const text = fs.readFileSync(path.join(root, f), "utf8");
      for (const [name, re] of PATTERNS) {
        // Bundles legitimately carry the legacy keys and format ids (legacyStorage.ts, legacyNames.ts).
        if (name === "legacy product name" || name === "previous product name") continue;
        if (re.test(text)) hits.push(`${f}: ${name}`);
      }
    }
  }
  if (hits.length > 0) {
    console.error(hits.join("\n"));
    console.error(`\ncheck-legacy-names: ${hits.length} legacy reference(s). See docs/NAMING.md.`);
    process.exit(1);
  }
  console.log("check-legacy-names: clean");
}

if (import.meta.url === `file://${process.argv[1]}`) main();
