import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tc } from "@/lib/commands";
import { FsError } from "@/lib/fs/errors";
import { WritePermissionDeniedError } from "@/lib/permissions";
import {
  SettingsScopeError,
  SettingsValidationError,
  t as tSettings,
} from "@/lib/settings";
import {
  buildFallbackChain,
  canonicalizeLocaleTag,
  connectI18nSeams,
  containsRawHtml,
  createDisplayCollator,
  createI18nRuntime,
  extractPlaceholders,
  formatBytes,
  formatDate,
  formatDuration,
  formatIcuMessage,
  formatList,
  formatNumber,
  formatOrdinal,
  formatPercent,
  formatRelativeTime,
  formatTimestamp,
  FSI,
  getDirection,
  getLocale,
  IcuSyntaxError,
  isolateBidi,
  isolatePath,
  LRI,
  parseIcuMessage,
  parseRichText,
  PDI,
  pseudoLocalizeMessage,
  registerLocale,
  resolveLocale,
  RLI,
  setLocale,
  stripBidiIsolates,
  t,
  toUserMessage,
  UNTRANSLATED_TERMS,
  unregisterLocale,
  validateCatalogData,
  type LocaleDefinition,
} from "@/lib/i18n";

describe("Internationalization & Localization (#33)", () => {
  afterEach(async () => {
    unregisterLocale("fr");
    unregisterLocale("zh-Hant");
    unregisterLocale("zh");
    unregisterLocale("pt-BR");
    await setLocale("en");
  });

  describe("Core hygiene (zero eval/DOM in pure modules)", () => {
    it("keeps pure i18n core modules free of DOM, localStorage, eval, and new Function", () => {
      const pureFiles = [
        "types.ts",
        "untranslated.ts",
        "bidi.ts",
        "icu.ts",
        "pseudo.ts",
        "richText.ts",
        "locale.ts",
        "format.ts",
        "errors.ts",
        "runtime.ts",
      ];
      const forbidden = [
        /\bwindow\./,
        /typeof\s+window\b/,
        /\bdocument\./,
        /typeof\s+document\b/,
        /\blocalStorage\b/,
        /\beval\s*\(/,
        /\bnew\s+Function\b/,
      ];
      for (const file of pureFiles) {
        const full = path.resolve(__dirname, "..", file);
        const src = readFileSync(full, "utf8");
        for (const re of forbidden) {
          expect(src, `${file} should not match ${re}`).not.toMatch(re);
        }
      }
    });

    it("maintains an explicit list of intentionally untranslated technical terms", () => {
      expect(UNTRANSLATED_TERMS).toContain("UTF-8");
      expect(UNTRANSLATED_TERMS).toContain("SHA-256");
      expect(UNTRANSLATED_TERMS).toContain("CRC-32");
      expect(UNTRANSLATED_TERMS).toContain("TwinCraft");
    });
  });

  describe("Locale canonicalization, fallback chains, and resolution", () => {
    it("canonicalizes BCP 47 tags and walks subtag fallback chains", () => {
      expect(canonicalizeLocaleTag("pt_br")).toBe("pt-BR");
      expect(canonicalizeLocaleTag("zh_hant_hk")).toBe("zh-Hant-HK");
      expect(canonicalizeLocaleTag("  de-AT  ")).toBe("de-AT");
      expect(canonicalizeLocaleTag("invalid tag!")).toBe("");

      expect(buildFallbackChain("fr-CA")).toEqual(["fr-CA", "fr", "en"]);
      expect(buildFallbackChain("zh-Hant-HK")).toEqual(["zh-Hant-HK", "zh-Hant", "zh", "en"]);
      expect(buildFallbackChain("en")).toEqual(["en"]);
    });

    it("resolves user setting -> system locales -> en using fallback chains", () => {
      const makeLocale = (code: string, dir: "ltr" | "rtl" = "ltr"): LocaleDefinition => ({
        code,
        nativeName: code,
        englishName: code,
        direction: dir,
        status: "partial",
        fallback: buildFallbackChain(code),
        load: async () => ({}),
      });
      const supported = [
        makeLocale("en"),
        makeLocale("de"),
        makeLocale("fr"),
        makeLocale("zh-Hant"),
        makeLocale("zh"),
      ];

      // Explicit user setting wins over system locales
      expect(
        resolveLocale({ userSetting: "de-CH", systemLocales: ["fr-FR"], supported })
      ).toBe("de");

      // System setting walks fallback chain: fr-CA -> fr
      expect(
        resolveLocale({ userSetting: "system", systemLocales: ["fr-CA", "de"], supported })
      ).toBe("fr");

      // zh-Hant-HK -> zh-Hant -> zh
      expect(
        resolveLocale({ userSetting: "system", systemLocales: ["zh-Hant-HK"], supported })
      ).toBe("zh-Hant");
      expect(
        resolveLocale({ userSetting: "system", systemLocales: ["zh-Hans-SG"], supported })
      ).toBe("zh");

      // Unsupported primary falls through to next system locale before falling back to en
      expect(
        resolveLocale({ userSetting: "system", systemLocales: ["ko-KR", "de-DE"], supported })
      ).toBe("de");
      expect(
        resolveLocale({ userSetting: "system", systemLocales: ["ko-KR", "it-IT"], supported })
      ).toBe("en");
    });

    it("allows registering a new locale purely as data without component changes", async () => {
      registerLocale({
        code: "fr",
        nativeName: "Français",
        englishName: "French",
        direction: "ltr",
        status: "partial",
        fallback: ["fr", "en"],
        load: async () => ({
          "home.topBar.compare": "Comparer…",
        }),
      });

      await setLocale("fr-CA");
      expect(getLocale()).toBe("fr");
      expect(t("home.topBar.compare")).toBe("Comparer…");
      // Keys absent in partial locale fall back to English cleanly
      expect(t("home.topBar.sessions")).toBe("Sessions");
    });
  });

  describe("ICU MessageFormat, plurals (en/de/ru/ar/ja/fr), and validation", () => {
    it("formats simple placeholders, number, select, plural with offset, and selectordinal", () => {
      expect(
        formatIcuMessage(
          "{current, number} of {total, plural, one {# difference} other {# differences}}",
          "en",
          { current: 1200, total: 1 }
        ).text
      ).toBe("1,200 of 1 difference");

      expect(
        formatIcuMessage(
          "{current, number} of {total, plural, one {# difference} other {# differences}}",
          "de",
          { current: 1200, total: 5 }
        ).text
      ).toBe("1.200 of 5 differences");

      expect(
        formatIcuMessage(
          "{side, select, left {Left pane} right {Right pane} other {Other}}",
          "en",
          { side: "right" }
        ).text
      ).toBe("Right pane");

      expect(
        formatIcuMessage(
          "{count, plural, offset:1 =0 {Nobody} =1 {Just you} one {You and # other} other {You and # others}}",
          "en",
          { count: 2 }
        ).text
      ).toBe("You and 1 other");

      expect(
        formatIcuMessage(
          "{n, selectordinal, one {#st} two {#nd} few {#rd} other {#th}}",
          "en",
          { n: 3 }
        ).text
      ).toBe("3rd");

      expect(formatIcuMessage("It''s '{escaped}'", "en").text).toBe("It's {escaped}");
    });

    it("supports Intl.PluralRules categories across en, de, ru, ar, ja, and fr", () => {
      // English (one, other)
      const enPat = "{n, plural, one {# file} other {# files}}";
      expect(formatIcuMessage(enPat, "en", { n: 1 }).text).toBe("1 file");
      expect(formatIcuMessage(enPat, "en", { n: 2 }).text).toBe("2 files");

      // German (one, other)
      const dePat = "{n, plural, one {# Datei} other {# Dateien}}";
      expect(formatIcuMessage(dePat, "de", { n: 1 }).text).toBe("1 Datei");
      expect(formatIcuMessage(dePat, "de", { n: 0 }).text).toBe("0 Dateien");

      // Russian (one: 1/21, few: 2-4/22-24, many: 0/5-20/25, other)
      const ruPat = "{n, plural, one {# файл} few {# файла} many {# файлов} other {# файла}}";
      expect(formatIcuMessage(ruPat, "ru", { n: 1 }).text).toBe("1 файл");
      expect(formatIcuMessage(ruPat, "ru", { n: 2 }).text).toBe("2 файла");
      expect(formatIcuMessage(ruPat, "ru", { n: 5 }).text).toBe("5 файлов");
      expect(formatIcuMessage(ruPat, "ru", { n: 21 }).text).toBe("21 файл");
      expect(formatIcuMessage(ruPat, "ru", { n: 23 }).text).toBe("23 файла");
      expect(formatIcuMessage(ruPat, "ru", { n: 25 }).text).toBe("25 файлов");

      // Arabic (zero: 0, one: 1, two: 2, few: 3-10, many: 11-99, other: 100+)
      const arPat =
        "{n, plural, zero {لا ملفات} one {ملف واحد} two {ملفان} few {# ملفات} many {# ملفًا} other {# ملف}}";
      expect(formatIcuMessage(arPat, "ar", { n: 0 }).text).toBe("لا ملفات");
      expect(formatIcuMessage(arPat, "ar", { n: 1 }).text).toBe("ملف واحد");
      expect(formatIcuMessage(arPat, "ar", { n: 2 }).text).toBe("ملفان");
      expect(formatIcuMessage(arPat, "ar", { n: 5 }).text).toContain("ملفات");
      expect(formatIcuMessage(arPat, "ar", { n: 15 }).text).toContain("ملفًا");
      expect(formatIcuMessage(arPat, "ar", { n: 100 }).text).toContain("ملف");

      // Japanese (other only)
      const jaPat = "{n, plural, other {# 件のファイル}}";
      expect(formatIcuMessage(jaPat, "ja", { n: 0 }).text).toBe("0 件のファイル");
      expect(formatIcuMessage(jaPat, "ja", { n: 1 }).text).toBe("1 件のファイル");
      expect(formatIcuMessage(jaPat, "ja", { n: 42 }).text).toBe("42 件のファイル");

      // French (one: 0 and 1, many: 1_000_000, other: 2+)
      const frPat = "{n, plural, one {# fichier} many {# de fichiers} other {# fichiers}}";
      expect(formatIcuMessage(frPat, "fr", { n: 0 }).text).toBe("0 fichier");
      expect(formatIcuMessage(frPat, "fr", { n: 1 }).text).toBe("1 fichier");
      expect(formatIcuMessage(frPat, "fr", { n: 2 }).text).toBe("2 fichiers");
      expect(formatIcuMessage(frPat, "fr", { n: 1_000_000 }).text).toContain("de fichiers");
    });

    it("rejects invalid ICU syntax, extracts placeholders, and blocks raw HTML", () => {
      expect(() => parseIcuMessage("Unclosed {name")).toThrow(IcuSyntaxError);
      expect(() => parseIcuMessage("Extra closing }")).toThrow(IcuSyntaxError);
      expect(() => parseIcuMessage("{n, plural, one {# item}}")).toThrow(IcuSyntaxError);
      expect(() => parseIcuMessage("{n, unknownType}")).toThrow(IcuSyntaxError);

      const ph = extractPlaceholders(
        "Delete {count, plural, one {# item} other {# items}} from {side}"
      );
      expect(ph.get("count")).toBe("plural");
      expect(ph.get("side")).toBe("simple");

      expect(containsRawHtml("New <accent>Comparison</accent>")).toBe(false);
      expect(containsRawHtml("Last: <strong>{name}</strong>")).toBe(false);
      expect(containsRawHtml('<script>alert(1)</script>')).toBe(true);
      expect(containsRawHtml('<a href="https://evil">click</a>')).toBe(true);
      expect(containsRawHtml('<accent onclick="x()">bad</accent>')).toBe(true);
      expect(containsRawHtml("<div>raw html</div>")).toBe(true);
    });
  });

  describe("Runtime fallback, catalog validation, and caching", () => {
    it("falls back to English on missing keys, missing placeholders, and failed catalog loads", async () => {
      const warnings: string[] = [];
      const locales: LocaleDefinition[] = [
        {
          code: "en",
          nativeName: "English",
          englishName: "English",
          direction: "ltr",
          status: "complete",
          fallback: ["en"],
          load: async () => ({}),
        },
        {
          code: "xx",
          nativeName: "Test",
          englishName: "Test",
          direction: "ltr",
          status: "partial",
          fallback: ["xx", "en"],
          load: async () => ({
            "home.topBar.compare": "TestCompare",
            // Broken placeholder name in translation: should fall back to English!
            "pathPicker.selectTitle": "Wähle {wrongPlaceholder}",
          }),
        },
        {
          code: "broken",
          nativeName: "Broken",
          englishName: "Broken",
          direction: "ltr",
          status: "experimental",
          fallback: ["broken", "en"],
          load: async () => {
            throw new Error("network/disk load failure");
          },
        },
      ];

      const rt = createI18nRuntime({
        supportedLocales: () => locales,
        onWarn: (m) => warnings.push(m),
      });

      await rt.setLocale("xx");
      expect(rt.getLocale()).toBe("xx");
      expect(rt.t("home.topBar.compare")).toBe("TestCompare");
      // Missing key in xx falls back to English
      expect(rt.t("home.topBar.sessions")).toBe("Sessions");
      // Missing placeholder in xx falls back to English rather than rendering {wrongPlaceholder}
      expect(rt.t("pathPicker.selectTitle", { target: "Left" })).toBe("Select Left");
      expect(warnings.some((w) => w.includes("Missing placeholder"))).toBe(true);

      // Failed loader falls back cleanly to English without throwing
      await rt.setLocale("broken");
      expect(rt.getLocale()).toBe("en");
      expect(rt.t("home.topBar.compare")).toBe("Compare…");
    });

    it("strips invalid/HTML catalog entries during validation", () => {
      const res = validateCatalogData({
        good: "Hello {name}",
        badHtml: "<img src=x onerror=alert(1)>",
        badIcu: "Broken {count, plural, one {x}}",
        nonString: 123,
      });
      expect(res.messages).toEqual({ good: "Hello {name}" });
      expect(res.invalidKeys.sort()).toEqual(["badHtml", "badIcu", "nonString"]);
    });
  });

  describe("Pseudo-localization and bidi isolation", () => {
    it("expands text in en-XA while preserving ICU syntax, placeholders, and rich-text tags", () => {
      const label = "Next difference";
      const expandedLabel = pseudoLocalizeMessage(label, "expanded");
      expect(expandedLabel.length).toBeGreaterThanOrEqual(Math.ceil(label.length * 1.3));

      const src = "Delete {count, plural, one {# item} other {# items}} from {side}";
      const expanded = pseudoLocalizeMessage(src, "expanded");
      expect(extractPlaceholders(expanded)).toEqual(extractPlaceholders(src));
      const baseFormatted = formatIcuMessage(src, "en", { count: 3, side: "Left" }).text;
      const formatted = formatIcuMessage(expanded, "en", { count: 3, side: "Left" }).text;
      expect(formatted.length).toBeGreaterThan(baseFormatted.length * 1.3);
      expect(formatted).toContain("3");
      expect(formatted).toContain("Left");

      const rich = "New <accent>Comparison</accent>";
      const richPseudo = pseudoLocalizeMessage(rich, "expanded");
      const segments = parseRichText(richPseudo);
      expect(segments.some((s) => s.type === "tag" && s.tag === "accent")).toBe(true);
    });

    it("sets RTL direction for ar-XB and isolates bidi file paths", async () => {
      await setLocale("ar-XB");
      expect(getLocale()).toBe("ar-XB");
      expect(getDirection()).toBe("rtl");

      const hebrewPath = "/Users/docs/שלום_עולם/report.txt";
      const isolated = isolatePath(hebrewPath);
      expect(isolated.startsWith(LRI)).toBe(true);
      expect(isolated.endsWith(PDI)).toBe(true);
      expect(stripBidiIsolates(isolated)).toBe(hebrewPath);

      expect(isolateBidi("hello", "auto")).toBe(`${FSI}hello${PDI}`);
      expect(isolateBidi("שלום", "rtl")).toBe(`${RLI}שלום${PDI}`);
    });
  });

  describe("Locale-aware formatting with fixed timezone and locale", () => {
    it("formats numbers, percentages, file sizes, dates, relative times, durations, lists, and ordinals", () => {
      expect(formatNumber(1234567.89, undefined, "en")).toBe("1,234,567.89");
      expect(formatNumber(1234567.89, undefined, "de")).toBe("1.234.567,89");

      expect(formatPercent(0.75, undefined, "en")).toBe("75%");
      expect(formatPercent(0.75, undefined, "de")).toMatch(/75\s*%/);

      // File sizes: explicit binary (1024) vs decimal (1000) and localized decimal separator
      expect(formatBytes(null)).toBe("");
      expect(formatBytes(1536, { binary: true, locale: "en" })).toMatch(/1\.5/);
      expect(formatBytes(1536, { binary: true, locale: "de" })).toMatch(/1,5/);
      expect(formatBytes(1_500_000, { binary: false, locale: "en" })).toMatch(/1\.5/);
      expect(formatBytes(1_500_000, { binary: true, locale: "en" })).toMatch(/1\.4/);
      expect(formatBytes(1_500_000, { binary: true, locale: "en" })).not.toBe(
        formatBytes(1_500_000, { binary: false, locale: "en" })
      );

      // Fixed UTC timestamp snapshot
      const utcMs = Date.UTC(2025, 0, 15, 14, 30, 0);
      expect(
        formatDate(utcMs, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }, "en")
      ).toContain("Jan 15, 2025");
      expect(
        formatDate(utcMs, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" }, "de")
      ).toContain("15.01.2025");
      expect(formatTimestamp(null)).toBe("");
      expect(
        formatTimestamp(utcMs, { dateStyle: "short", timeStyle: "short", timeZone: "UTC", locale: "de" })
      ).toContain("15.01.25");

      // Relative time
      expect(formatRelativeTime(-2, "minute", undefined, "en")).toBe("2 minutes ago");
      expect(formatRelativeTime(-2, "minute", undefined, "de")).toBe("vor 2 Minuten");

      // Lists
      expect(formatList(["Left", "Right", "Base"], "conjunction", "en")).toBe(
        "Left, Right, and Base"
      );
      expect(formatList(["Links", "Rechts", "Basis"], "conjunction", "de")).toBe(
        "Links, Rechts und Basis"
      );

      // Durations (localized via Intl, never concatenated by hand)
      expect(formatDuration(192_000, "en")).toContain("3");
      expect(formatDuration(192_000, "en")).toContain("12");
      expect(formatDuration(450, "de")).toContain("450");

      // Ordinals
      expect(formatOrdinal(1, "en")).toBe("1st");
      expect(formatOrdinal(2, "en")).toBe("2nd");
      expect(formatOrdinal(3, "en")).toBe("3rd");
      expect(formatOrdinal(4, "en")).toBe("4th");
      expect(formatOrdinal(2, "de")).toBe("2.");

      // Display collator sorts numerically without affecting equality semantics
      const col = createDisplayCollator("en");
      expect(["file10.txt", "file2.txt", "file1.txt"].sort(col.compare)).toEqual([
        "file1.txt",
        "file2.txt",
        "file10.txt",
      ]);
    });
  });

  describe("Structured error localization and connected seams", () => {
    it("maps FsError, permission, settings, and unknown errors without leaking stack traces", async () => {
      const enoent = new FsError("ENOENT", "raw fs detail", { path: "/tmp/שלום.txt" });
      const enMsg = toUserMessage(enoent);
      expect(enMsg.code).toBe("ENOENT");
      expect(enMsg.message).toContain(isolatePath("/tmp/שלום.txt"));
      expect(enMsg.message).toContain("was not found");

      await setLocale("de");
      const deMsg = toUserMessage(enoent);
      expect(deMsg.message).toContain("wurde nicht gefunden");

      const permMsg = toUserMessage(new WritePermissionDeniedError("notes.txt"));
      expect(permMsg.code).toBe("EACCES");
      expect(permMsg.message).toContain("Schreibberechtigung");

      const valErr = new SettingsValidationError("settings.validation.numberMin", {
        params: { min: 8 },
      });
      expect(toUserMessage(valErr).message).toContain("8");

      const scopeErr = new SettingsScopeError("appearance.theme", "view");
      expect(toUserMessage(scopeErr).code).toBe("global_scope_only");

      const unknown = new Error("first diagnostic line\n    at secretStackFrame.ts:99");
      const unknownMsg = toUserMessage(unknown);
      expect(unknownMsg.message).toContain("unerwarteter Fehler");
      expect(unknownMsg.technicalDetail).toBe("first diagnostic line");
      expect(unknownMsg.technicalDetail).not.toContain("secretStackFrame");
    });

    it("connects Settings (#30) and Command System (#31) seams to active locale", async () => {
      connectI18nSeams();

      await setLocale("en");
      expect(tSettings("settings.ui.title")).toBe("Settings");
      expect(tc("commands.menu.file")).toBe("File");

      await setLocale("de");
      expect(tSettings("settings.ui.title")).toBe("Einstellungen");
      expect(tSettings("settings.item.appearance.language.label")).toBe("Sprache");
      expect(tc("commands.menu.file")).toBe("Datei");
      expect(tc("commands.palette.placeholder")).toBe("Befehl eingeben oder suchen…");
      // Untranslated secondary setting key falls back gracefully to default English catalog
      expect(tSettings("settings.item.archives.maxExtractMb.label")).toBe(
        "Maximum archive extraction size"
      );

      // Pseudo-locale covers 100% of settings & commands seams too
      await setLocale("en-XA");
      expect(tSettings("settings.ui.title")).toMatch(/^\[.*\]$/);
      expect(tc("commands.menu.file")).toMatch(/^\[.*\]$/);
    });
  });

  describe("Catalog CI validator", () => {
    it("passes pnpm i18n:check against shipped English and German catalogs", async () => {
      const scriptPath = path.resolve(__dirname, "../../../../scripts/i18n.mjs");
      const mod = (await import(scriptPath)) as {
        runCheck: () => { ok: boolean; errors: string[]; stats: { locales: number; keys: number } };
      };
      const result = mod.runCheck();
      expect(result.errors).toEqual([]);
      expect(result.ok).toBe(true);
      expect(result.stats.locales).toBeGreaterThanOrEqual(2);
      expect(result.stats.keys).toBeGreaterThan(100);
    });
  });
});
