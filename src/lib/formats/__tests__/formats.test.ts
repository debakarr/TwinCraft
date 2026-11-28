import { afterEach, describe, it, expect } from "vitest";
import {
  BUILTIN_FORMATS,
  detectBom,
  getFormat,
  isBinarySample,
  listFormats,
  registerFormat,
  resetFormats,
  resolveFormat,
  rulesFor,
  unregisterFormat,
  type FileFormat,
} from "../registry";
import { DEFAULT_RULES } from "@/lib/compare";

const enc = (s: string) => new TextEncoder().encode(s);

function encodeUtf16LeWithBom(text: string): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes[0] = 0xff;
  bytes[1] = 0xfe;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    bytes[2 + i * 2] = code & 0xff;
    bytes[2 + i * 2 + 1] = code >> 8;
  }
  return bytes;
}

function encodeUtf8WithBom(text: string): Uint8Array {
  const body = enc(text);
  const out = new Uint8Array(3 + body.byteLength);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(body, 3);
  return out;
}

afterEach(() => {
  resetFormats();
});

describe("built-in format seed set", () => {
  it("contains all expected built-in formats and round-trips cleanly through JSON", () => {
    const ids = listFormats().map((f) => f.id);
    for (const expected of [
      "text.plain",
      "text.typescript",
      "text.json",
      "text.xml",
      "text.css",
      "text.python",
      "text.shell",
      "text.sql",
      "text.markdown",
      "table.csv",
      "picture.image",
      "hex.binary",
      "patch.unified",
    ]) {
      expect(ids).toContain(expected);
    }
    expect(JSON.parse(JSON.stringify(BUILTIN_FORMATS))).toEqual(BUILTIN_FORMATS);
  });

  it("supports registering a new data-only format without touching any switch logic", () => {
    const rust: FileFormat = {
      id: "text.rust",
      label: "Rust",
      masks: ["*.rs"],
      view: "text",
      grammarId: "c-family",
      tabWidth: 4,
      rules: { comments: "ignore" },
      priority: 10,
      builtin: true,
      enabled: true,
    };
    registerFormat(rust);

    const resolved = resolveFormat({ path: "src/main.rs" });
    expect(resolved.id).toBe("text.rust");
    expect(rulesFor(resolved).comments).toBe("ignore");
    expect(unregisterFormat("text.rust")).toBe(true);
  });
});

describe("resolveFormat — precedence & mask specificity", () => {
  it("gives explicit session override highest precedence over masks and binary samples", () => {
    const binarySample = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
    const resolved = resolveFormat({
      path: "photo.png",
      sample: binarySample,
      override: { formatId: "text.python" },
    });
    expect(resolved.id).toBe("text.python");
  });

  it("prefers user-defined formats over built-in formats and respects priority", () => {
    registerFormat({
      id: "user.custom-ts",
      label: "Custom TS",
      masks: ["*.ts"],
      view: "text",
      grammarId: "c-family",
      rules: { whitespace: "ignore-trailing" },
      priority: 5,
      builtin: false,
      enabled: true,
    });
    expect(resolveFormat({ path: "app.ts" }).id).toBe("user.custom-ts");

    registerFormat({
      id: "user.higher-ts",
      label: "Higher Priority TS",
      masks: ["*.ts"],
      view: "text",
      grammarId: "c-family",
      rules: {},
      priority: 20,
      builtin: false,
      enabled: true,
    });
    expect(resolveFormat({ path: "app.ts" }).id).toBe("user.higher-ts");
  });

  it("prefers more specific masks (*.d.ts > *.ts, path masks > basename masks, exact > glob)", () => {
    registerFormat({
      id: "text.dts",
      label: "TS Declarations",
      masks: ["*.d.ts"],
      view: "text",
      grammarId: "c-family",
      rules: {},
      priority: 10,
      builtin: true,
      enabled: true,
    });
    registerFormat({
      id: "text.tsconfig",
      label: "TSConfig",
      masks: ["tsconfig.json"],
      view: "text",
      grammarId: "json",
      rules: { comments: "ignore" },
      priority: 10,
      builtin: true,
      enabled: true,
    });
    registerFormat({
      id: "text.src-ts",
      label: "Src TS",
      masks: ["src/**/*.ts"],
      view: "text",
      grammarId: "c-family",
      rules: {},
      priority: 10,
      builtin: true,
      enabled: true,
    });

    expect(resolveFormat({ path: "types/global.d.ts" }).id).toBe("text.dts");
    expect(resolveFormat({ path: "src/app.ts" }).id).toBe("text.src-ts");
    expect(resolveFormat({ path: "tsconfig.json" }).id).toBe("text.tsconfig");
    expect(resolveFormat({ path: "other.json" }).id).toBe("text.json");
  });

  it("skips disabled formats", () => {
    const xml = getFormat("text.xml")!;
    registerFormat({ ...xml, enabled: false });
    expect(resolveFormat({ path: "index.html" }).id).toBe("text.plain");
  });
});

describe("resolveFormat — content sniffing & fallbacks", () => {
  it("detects UTF-8, UTF-16LE, and UTF-16BE BOMs without misclassifying UTF-16 as binary", () => {
    const utf8Bom = encodeUtf8WithBom("hello world\n");
    const utf16Le = encodeUtf16LeWithBom("hello world\n");
    const utf16Be = new Uint8Array([0xfe, 0xff, 0x00, 0x68, 0x00, 0x69]);

    expect(detectBom(utf8Bom)).toEqual({ encoding: "utf-8", length: 3 });
    expect(detectBom(utf16Le)).toEqual({ encoding: "utf-16le", length: 2 });
    expect(detectBom(utf16Be)).toEqual({ encoding: "utf-16be", length: 2 });

    expect(isBinarySample(utf8Bom)).toBe(false);
    expect(isBinarySample(utf16Le)).toBe(false);
    expect(isBinarySample(utf16Be)).toBe(false);

    expect(resolveFormat({ path: "notes", sample: utf16Le }).id).toBe("text.plain");
    expect(resolveFormat({ path: "payload", sample: encodeUtf8WithBom('{"a": 1}') }).id).toBe(
      "text.json"
    );
  });

  it("detects NUL byte in first 8 KiB as binary (hex.binary)", () => {
    const bin = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02, 0x01]);
    expect(isBinarySample(bin)).toBe(true);
    expect(resolveFormat({ path: "a.out", sample: bin }).id).toBe("hex.binary");
    expect(resolveFormat({ path: "extensionless_bin", sample: bin }).view).toBe("hex");
  });

  it("falls back to hex.binary for invalid non-UTF-8 byte sequences", () => {
    const invalidUtf8 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x80, 0x99]);
    expect(resolveFormat({ path: "mystery", sample: invalidUtf8 }).id).toBe("hex.binary");
  });

  it("sniffs JSON, XML/HTML, and consistent CSV/TSV on unknown extensions", () => {
    expect(resolveFormat({ path: "data", sample: enc('{"name": "twincraft", "v": 1}') }).id).toBe(
      "text.json"
    );
    expect(resolveFormat({ path: "page", sample: enc("<!DOCTYPE html><html></html>") }).id).toBe(
      "text.xml"
    );
    expect(resolveFormat({ path: "feed", sample: enc('<?xml version="1.0"?><root/>') }).id).toBe(
      "text.xml"
    );
    expect(
      resolveFormat({
        path: "export",
        sample: enc('name,role,score\n"Alice, Jr",eng,99\nBob,pm,88\n'),
      }).id
    ).toBe("table.csv");
    expect(
      resolveFormat({
        path: "export_tsv",
        sample: enc("a\tb\tc\n1\t2\t3\n4\t5\t6\n"),
      }).id
    ).toBe("table.csv");
    // Inconsistent commas -> plain text, not CSV
    expect(
      resolveFormat({
        path: "prose",
        sample: enc("Hello, world\nThis has no comma\nOne, two, three\n"),
      }).id
    ).toBe("text.plain");
  });

  it("falls back to text.plain for unknown extensions without sample", () => {
    expect(resolveFormat({ path: "README" }).id).toBe("text.plain");
    expect(resolveFormat({ path: "archive.unknownext" }).id).toBe("text.plain");
  });
});

describe("rulesFor composition", () => {
  it("merges DEFAULT_RULES, format rules, and session override without mutating inputs", () => {
    const fmt = getFormat("text.typescript")!;
    fmt.rules = { comments: "ignore", whitespace: "ignore-trailing" };

    const composed = rulesFor(fmt, { rules: { case: "insensitive", whitespace: "ignore-all" } });
    expect(composed.comments).toBe("ignore");
    expect(composed.whitespace).toBe("ignore-all");
    expect(composed.case).toBe("insensitive");
    expect(DEFAULT_RULES.comments).toBe("compare");
    expect(DEFAULT_RULES.whitespace).toBe("exact");
  });
});

describe("integration: representative file set", () => {
  it("resolves .ts, .json, .csv, .png, extensionless binary, and BOM file accurately", () => {
    const pngHeader = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const elfBinary = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);

    expect(resolveFormat({ path: "src/index.ts", sample: enc("export const x = 1;\n") })).toMatchObject({
      id: "text.typescript",
      view: "text",
      grammarId: "c-family",
    });
    expect(resolveFormat({ path: "package.json", sample: enc('{"a":1}\n') })).toMatchObject({
      id: "text.json",
      view: "text",
      grammarId: "json",
    });
    expect(resolveFormat({ path: "metrics.csv", sample: enc("k,v\na,1\n") })).toMatchObject({
      id: "table.csv",
      view: "table",
    });
    expect(resolveFormat({ path: "logo.png", sample: pngHeader })).toMatchObject({
      id: "picture.image",
      view: "picture",
    });
    expect(resolveFormat({ path: "twincraft-bin", sample: elfBinary })).toMatchObject({
      id: "hex.binary",
      view: "hex",
    });
    expect(
      resolveFormat({ path: "bom-notes", sample: encodeUtf16LeWithBom("Line 1\r\nLine 2\r\n") })
    ).toMatchObject({
      id: "text.plain",
      view: "text",
    });
  });
});
