#!/usr/bin/env node
/**
 * TwinCraft i18n catalog validation & extraction CLI (#33).
 *
 * Usage:
 *   node scripts/i18n.mjs check    # CI validator (missing/stale keys, placeholders, ICU, HTML)
 *   node scripts/i18n.mjs extract  # Scan src/ for message keys and report new/unused keys
 *
 * Zero external dependencies — pure Node 22 ESM.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const LOCALES_DIR = path.join(ROOT, "src", "locales");
const SRC_DIR = path.join(ROOT, "src");

/** Locales declared as complete (must contain every English key). */
const COMPLETE_LOCALES = new Set(["en", "de"]);

const ALLOWED_RICH_TEXT_TAGS = new Set([
  "accent",
  "strong",
  "em",
  "code",
  "kbd",
  "link",
  "bdi",
]);

const VALID_PLURAL_KEYS = new Set(["zero", "one", "two", "few", "many", "other"]);
const IDENT_RE = /^[a-zA-Z0-9_]+$/;
const EXACT_NUMBER_RE = /^=\d+$/;

function containsRawHtml(pattern) {
  if (/<!--|-->/.test(pattern)) return true;
  if (
    /<\s*(script|style|iframe|object|embed|svg|img|a|div|span|p|br|hr|input|button|form|table|tr|td|th|ul|ol|li|h[1-6])\b/i.test(
      pattern
    )
  ) {
    return true;
  }
  const tagRe = /<\s*(\/?)\s*([a-zA-Z][a-zA-Z0-9_-]*)([^>]*)>/g;
  let match;
  while ((match = tagRe.exec(pattern)) !== null) {
    if (!ALLOWED_RICH_TEXT_TAGS.has(match[2])) return true;
    if (match[3].trim().length > 0) return true;
  }
  return false;
}

/**
 * Validate ICU MessageFormat syntax and return a Map<placeholderName, kind>.
 */
function parseAndExtractPlaceholders(input) {
  let pos = 0;
  const placeholders = new Map();

  const skipWs = () => {
    while (pos < input.length && /\s/.test(input[pos])) pos += 1;
  };

  const readUntilDelimiter = () => {
    const start = pos;
    while (
      pos < input.length &&
      input[pos] !== "," &&
      input[pos] !== "}" &&
      input[pos] !== "{"
    ) {
      pos += 1;
    }
    return input.slice(start, pos).trim();
  };

  const parseSegment = (depth, inPlural, stopAtClose) => {
    if (depth > 12) throw new Error("ICU nesting depth exceeded");
    while (pos < input.length) {
      const ch = input[pos];
      if (ch === "'") {
        const next = input[pos + 1];
        if (next === "'") {
          pos += 2;
          continue;
        }
        if (next === "{" || next === "}" || (inPlural && next === "#")) {
          pos += 1;
          while (pos < input.length) {
            if (input[pos] === "'") {
              if (input[pos + 1] === "'") {
                pos += 2;
                continue;
              }
              pos += 1;
              break;
            }
            pos += 1;
          }
          continue;
        }
        pos += 1;
        continue;
      }
      if (ch === "}") {
        if (stopAtClose) return;
        throw new Error(`Unmatched '}' at offset ${pos}`);
      }
      if (ch === "{") {
        parseArg(depth);
        continue;
      }
      pos += 1;
    }
    if (stopAtClose) throw new Error(`Unclosed '{' at offset ${pos}`);
  };

  const parseArg = (depth) => {
    const start = pos;
    pos += 1;
    skipWs();
    const name = readUntilDelimiter();
    if (!name || !IDENT_RE.test(name)) {
      throw new Error(`Invalid placeholder name "${name}" at offset ${start}`);
    }
    if (pos >= input.length) throw new Error(`Unclosed placeholder "{${name}"`);
    if (input[pos] === "}") {
      pos += 1;
      placeholders.set(name, "simple");
      return;
    }
    if (input[pos] !== ",") throw new Error(`Expected ',' after "${name}"`);
    pos += 1;
    skipWs();
    const argType = readUntilDelimiter();
    if (argType === "number" || argType === "date" || argType === "time") {
      if (input[pos] === ",") {
        pos += 1;
        skipWs();
        readUntilDelimiter();
      }
      if (input[pos] !== "}") throw new Error(`Expected '}' closing "${name}"`);
      pos += 1;
      placeholders.set(name, argType);
      return;
    }
    if (argType === "plural" || argType === "selectordinal" || argType === "select") {
      if (input[pos] !== ",") throw new Error(`Expected ',' after "${argType}"`);
      pos += 1;
      skipWs();
      const isPlural = argType === "plural" || argType === "selectordinal";
      if (isPlural && input.slice(pos).startsWith("offset:")) {
        pos += "offset:".length;
        const numStart = pos;
        while (pos < input.length && /[0-9]/.test(input[pos])) pos += 1;
        if (pos === numStart) throw new Error("Invalid plural offset");
        skipWs();
      }
      const seenSelectors = new Set();
      let closed = false;
      while (pos < input.length) {
        skipWs();
        if (input[pos] === "}") {
          pos += 1;
          closed = true;
          break;
        }
        const kStart = pos;
        while (pos < input.length && !/[\s{}]/.test(input[pos])) pos += 1;
        const selector = input.slice(kStart, pos);
        if (!selector) throw new Error(`Missing selector in ${argType}`);
        if (isPlural && !VALID_PLURAL_KEYS.has(selector) && !EXACT_NUMBER_RE.test(selector)) {
          throw new Error(`Invalid plural selector "${selector}"`);
        }
        skipWs();
        if (input[pos] !== "{") throw new Error(`Expected '{' after "${selector}"`);
        pos += 1;
        parseSegment(depth + 1, isPlural, true);
        if (input[pos] !== "}") throw new Error(`Unclosed branch "${selector}"`);
        pos += 1;
        seenSelectors.add(selector);
      }
      if (!closed) throw new Error(`Unclosed ${argType} block for "${name}"`);
      if (!seenSelectors.has("other")) {
        throw new Error(`Missing required "other" branch in ${argType} for "${name}"`);
      }
      placeholders.set(name, argType);
      return;
    }
    throw new Error(`Unsupported ICU argument type "${argType}"`);
  };

  parseSegment(0, false, false);
  return placeholders;
}

function loadLocaleCatalog(localeCode) {
  const dir = path.join(LOCALES_DIR, localeCode);
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const entries = new Map();
  const errors = [];

  for (const file of files) {
    const full = path.join(dir, file);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(full, "utf8"));
    } catch (err) {
      errors.push(`${localeCode}/${file}: invalid JSON (${err.message})`);
      continue;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      errors.push(`${localeCode}/${file}: root must be a JSON object`);
      continue;
    }
    for (const [key, val] of Object.entries(parsed)) {
      if (entries.has(key)) {
        errors.push(`${localeCode}/${file}: duplicate key "${key}"`);
      }
      entries.set(key, { file, entry: val });
    }
  }
  return { entries, errors };
}

function walkSourceFiles(dir, out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === "node_modules" || ent.name === "dist" || ent.name === "__tests__") continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(ent.name) && !ent.name.endsWith(".test.ts") && !ent.name.endsWith(".test.tsx")) {
      out.push(full);
    }
  }
  return out;
}

function extractUsedKeys() {
  const files = walkSourceFiles(SRC_DIR);
  const used = new Set();
  const patterns = [
    /\b(?:t|tr|tc|tDynamic)\(\s*["']([a-zA-Z0-9_.-]+)["']/g,
    /<FormattedMessage\b[^>]*\bid=["']([a-zA-Z0-9_.-]+)["']/g,
    /\b(?:labelKey|descriptionKey|subsectionKey|unitKey|titleKey|messageKey)\s*:\s*["']([a-zA-Z0-9_.-]+)["']/g,
  ];
  for (const file of files) {
    const content = fs.readFileSync(file, "utf8");
    for (const re of patterns) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(content)) !== null) {
        used.add(m[1]);
      }
    }
  }
  return used;
}

export function runCheck() {
  const errors = [];
  const localeDirs = fs
    .readdirSync(LOCALES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  if (!localeDirs.includes("en")) {
    errors.push('Missing source-of-truth English catalog directory "src/locales/en"');
    return { ok: false, errors, stats: { locales: 0, keys: 0 } };
  }

  const en = loadLocaleCatalog("en");
  errors.push(...en.errors);

  const enPlaceholders = new Map();

  for (const [key, { file, entry }] of en.entries) {
    if (!entry || typeof entry !== "object" || typeof entry.message !== "string") {
      errors.push(`en/${file}: key "${key}" must have a string "message"`);
      continue;
    }
    if (typeof entry.description !== "string" || entry.description.trim().length === 0) {
      errors.push(`en/${file}: key "${key}" is missing a translator "description"`);
    }
    if (containsRawHtml(entry.message)) {
      errors.push(`en/${file}: key "${key}" contains disallowed raw HTML`);
    }
    try {
      enPlaceholders.set(key, parseAndExtractPlaceholders(entry.message));
    } catch (err) {
      errors.push(`en/${file}: key "${key}" invalid ICU syntax: ${err.message}`);
    }
  }

  for (const loc of localeDirs) {
    if (loc === "en") continue;
    const cat = loadLocaleCatalog(loc);
    errors.push(...cat.errors);

    // Check stale keys
    for (const [key, { file, entry }] of cat.entries) {
      if (!en.entries.has(key)) {
        errors.push(`${loc}/${file}: stale key "${key}" does not exist in English catalog`);
        continue;
      }
      if (!entry || typeof entry !== "object" || typeof entry.message !== "string") {
        errors.push(`${loc}/${file}: key "${key}" must have a string "message"`);
        continue;
      }
      if (containsRawHtml(entry.message)) {
        errors.push(`${loc}/${file}: key "${key}" contains disallowed raw HTML`);
      }
      let locPh;
      try {
        locPh = parseAndExtractPlaceholders(entry.message);
      } catch (err) {
        errors.push(`${loc}/${file}: key "${key}" invalid ICU syntax: ${err.message}`);
        continue;
      }
      const refPh = enPlaceholders.get(key);
      if (refPh) {
        for (const [phName, refKind] of refPh) {
          if (!locPh.has(phName)) {
            errors.push(`${loc}/${file}: key "${key}" missing placeholder "{${phName}}"`);
          } else if (locPh.get(phName) !== refKind) {
            errors.push(
              `${loc}/${file}: key "${key}" placeholder "{${phName}}" kind mismatch (expected ${refKind}, got ${locPh.get(phName)})`
            );
          }
        }
        for (const phName of locPh.keys()) {
          if (!refPh.has(phName)) {
            errors.push(`${loc}/${file}: key "${key}" has extra placeholder "{${phName}}"`);
          }
        }
      }
    }

    // Check missing keys for complete locales
    if (COMPLETE_LOCALES.has(loc)) {
      for (const key of en.entries.keys()) {
        if (!cat.entries.has(key)) {
          errors.push(`${loc}: missing required key "${key}" (marked complete)`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    stats: { locales: localeDirs.length, keys: en.entries.size },
  };
}

function runExtract() {
  const en = loadLocaleCatalog("en");
  const used = extractUsedKeys();

  const missingInEn = [];
  for (const key of used) {
    if (!en.entries.has(key) && !key.startsWith("settings.") && !key.startsWith("commands.")) {
      missingInEn.push(key);
    }
  }

  const unusedInSource = [];
  for (const key of en.entries.keys()) {
    if (
      !used.has(key) &&
      !key.startsWith("settings.") &&
      !key.startsWith("commands.") &&
      !key.startsWith("errors.") &&
      !key.startsWith("text.") &&
      !key.startsWith("folder.") &&
      !key.startsWith("merge.")
    ) {
      unusedInSource.push(key);
    }
  }

  console.log(`English catalog keys: ${en.entries.size}`);
  console.log(`Static keys referenced in src/: ${used.size}`);
  if (missingInEn.length > 0) {
    console.log(`New/missing keys not yet in src/locales/en/ (${missingInEn.length}):`);
    for (const k of missingInEn.sort()) console.log(`  + ${k}`);
  } else {
    console.log("No missing keys found in src/locales/en/.");
  }
  if (unusedInSource.length > 0) {
    console.log(`Potentially unused keys in common.json (${unusedInSource.length}):`);
    for (const k of unusedInSource.sort()) console.log(`  ? ${k}`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cmd = process.argv[2] ?? "check";
  if (cmd === "check") {
    const res = runCheck();
    if (!res.ok) {
      console.error(`i18n:check failed with ${res.errors.length} error(s):`);
      for (const e of res.errors) console.error(`  - ${e}`);
      process.exit(1);
    }
    console.log(`i18n:check passed (${res.stats.locales} locales, ${res.stats.keys} English keys).`);
  } else if (cmd === "extract") {
    runExtract();
  } else {
    console.error(`Unknown subcommand "${cmd}". Use "check" or "extract".`);
    process.exit(2);
  }
}
