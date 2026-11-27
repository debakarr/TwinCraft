import { afterEach, describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveFormat, getFormat } from "@/lib/formats";
import {
  BUILTIN_VIEWS,
  InvalidSessionUrlError,
  ViewResolutionError,
  createSession,
  getView,
  isSessionUrl,
  listCompatibleViews,
  listViews,
  makeSessionInput,
  parseSessionUrl,
  registerView,
  resetViews,
  resolveView,
  serializeSessionUrl,
  unregisterView,
  type ViewDefinition,
} from "../index";

const enc = (s: string) => new TextEncoder().encode(s);
const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const ZIP_MAGIC = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);
const ELF_BINARY = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x02, 0x01, 0x01]);

afterEach(() => {
  resetViews();
});

describe("view registry", () => {
  it("seeds built-in views, filters showOnHome, and hides disabled views", () => {
    const home = listViews({ showOnHome: true });
    expect(home.map((v) => v.kind)).toEqual(["folder", "text", "merge"]);

    // Disabled stubs are hidden by default.
    expect(getView("folder-merge")).toBeUndefined();
    expect(getView("sync")?.enabled).toBe(true);
    expect(listViews().map((v) => v.kind)).not.toContain("folder-merge");
    expect(listViews().map((v) => v.kind)).toContain("sync");

    // Still discoverable with includeDisabled.
    expect(getView("folder-merge", { includeDisabled: true })?.label).toBe("Folder Merge");
    expect(listViews({ includeDisabled: true }).length).toBe(BUILTIN_VIEWS.length);
  });

  it("supports registering and unregistering a view dynamically", () => {
    const custom: ViewDefinition = {
      kind: "sync",
      label: "Custom Sync",
      description: "Custom sync view",
      icon: "RefreshCw",
      showOnHome: true,
      enabled: true,
      inputs: [
        { slot: "left", label: "Left", kind: "folder", required: true },
        { slot: "right", label: "Right", kind: "folder", required: true },
      ],
      accepts: () => true,
      load: () => import("@/views/FolderCompareView"),
    };
    registerView(custom);
    expect(getView("sync")?.label).toBe("Custom Sync");
    expect(listViews({ showOnHome: true }).map((v) => v.kind)).toContain("sync");
    expect(unregisterView("sync")).toBe(true);
    expect(getView("sync")).toBeUndefined();
  });

  it("lists compatible views for Open-in submenu without offering Text for binaries", () => {
    const candidates = ["text", "hex", "table", "picture", "patch", "archive"] as const;

    const csvFmt = resolveFormat({ path: "data.csv" });
    const csvViews = listCompatibleViews(
      {
        inputs: {
          left: makeSessionInput("left", "mem://f1/data.csv", "data.csv", "file"),
          right: makeSessionInput("right", "mem://f2/data.csv", "data.csv", "file"),
        },
        formats: { left: csvFmt, right: csvFmt },
      },
      candidates
    ).map((v) => v.kind);
    expect(csvViews).toContain("table");
    expect(csvViews).toContain("text");
    expect(csvViews).toContain("hex");
    expect(csvViews).not.toContain("picture");

    const pngFmt = resolveFormat({ path: "logo.png", sample: PNG_MAGIC });
    const pngViews = listCompatibleViews(
      {
        inputs: {
          left: makeSessionInput("left", "mem://f1/logo.png", "logo.png", "file"),
          right: makeSessionInput("right", "mem://f2/logo.png", "logo.png", "file"),
        },
        formats: { left: pngFmt, right: pngFmt },
        sample: PNG_MAGIC,
      },
      candidates
    ).map((v) => v.kind);
    expect(pngViews).toEqual(["hex", "picture"]);
    expect(pngViews).not.toContain("text");

    const binFmt = resolveFormat({ path: "blob.bin", sample: ELF_BINARY });
    const binViews = listCompatibleViews(
      {
        inputs: {
          left: makeSessionInput("left", "mem://f1/blob.bin", "blob.bin", "file"),
        },
        formats: { left: binFmt },
        sample: ELF_BINARY,
      },
      candidates
    ).map((v) => v.kind);
    expect(binViews).toEqual(["hex"]);
  });
});

describe("resolveView precedence matrix", () => {
  it("1. explicit user choice overrides detected format for compatible inputs", () => {
    const csv = resolveFormat({ path: "report.csv" });
    const view = resolveView({
      inputs: {
        left: makeSessionInput("left", "/a/report.csv", "report.csv", "file"),
        right: makeSessionInput("right", "/b/report.csv", "report.csv", "file"),
      },
      formats: { left: csv, right: csv },
      explicitView: "text",
    });
    expect(view).toBe("text");
  });

  it("1. rejects explicit Text view on binary input instead of rendering mojibake", () => {
    const bin = resolveFormat({ path: "blob.bin", sample: ELF_BINARY });
    expect(() =>
      resolveView({
        inputs: {
          left: makeSessionInput("left", "/a/blob.bin", "blob.bin", "file"),
          right: makeSessionInput("right", "/b/blob.bin", "blob.bin", "file"),
        },
        formats: { left: bin, right: bin },
        sample: ELF_BINARY,
        explicitView: "text",
      })
    ).toThrow(ViewResolutionError);
  });

  it("2. routes detected formats: png->picture, csv->table, zip->archive, NUL->hex, diff->patch, ts->text", () => {
    const cases: Array<{ name: string; sample?: Uint8Array; expected: string }> = [
      { name: "photo.png", sample: PNG_MAGIC, expected: "picture" },
      { name: "sales.csv", sample: enc("a,b\n1,2\n"), expected: "table" },
      { name: "release.zip", sample: ZIP_MAGIC, expected: "archive" },
      { name: "firmware.bin", sample: ELF_BINARY, expected: "hex" },
      { name: "changes.diff", sample: enc("--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n"), expected: "patch" },
      { name: "index.ts", sample: enc("export const x = 1;\n"), expected: "text" },
    ];

    for (const tc of cases) {
      const fmt = resolveFormat({ path: tc.name, sample: tc.sample });
      const view = resolveView({
        inputs: {
          left: makeSessionInput("left", `/l/${tc.name}`, tc.name, "file"),
          right: makeSessionInput("right", `/r/${tc.name}`, tc.name, "file"),
        },
        formats: { left: fmt, right: fmt },
        sample: tc.sample,
      });
      expect(view, tc.name).toBe(tc.expected);
    }
  });

  it("2. never opens a binary side as text when the other side is text", () => {
    const view = resolveView({
      inputs: {
        left: makeSessionInput("left", "/l/a.txt", "a.txt", "file"),
        right: makeSessionInput("right", "/r/b.bin", "b.bin", "file"),
      },
      formats: {
        left: getFormat("text.plain")!,
        right: getFormat("hex.binary")!,
      },
    });
    expect(view).toBe("hex");
  });

  it("3. routes by input shape: 2 folders, folder+base, 3 files, 4 inputs, folder+3 files", () => {
    expect(
      resolveView({
        inputs: {
          left: makeSessionInput("left", "mem://d1/left", "left", "folder"),
          right: makeSessionInput("right", "mem://d2/right", "right", "folder"),
        },
        formats: {},
      })
    ).toBe("folder");

    expect(
      resolveView({
        inputs: {
          left: makeSessionInput("left", "mem://d1/left", "left", "folder"),
          base: makeSessionInput("base", "mem://d2/base", "base", "folder"),
        },
        formats: {},
      })
    ).toBe("folder-merge");

    expect(
      resolveView({
        inputs: {
          left: makeSessionInput("left", "/a.ts", "a.ts", "file"),
          base: makeSessionInput("base", "/base.ts", "base.ts", "file"),
          right: makeSessionInput("right", "/b.ts", "b.ts", "file"),
        },
        formats: { left: getFormat("text.typescript")! },
      })
    ).toBe("merge");

    expect(
      resolveView({
        inputs: {
          left: makeSessionInput("left", "/a.txt", "a.txt", "file"),
          base: makeSessionInput("base", "/base.txt", "base.txt", "file"),
          right: makeSessionInput("right", "/b.txt", "b.txt", "file"),
          output: makeSessionInput("output", "/out.txt", "out.txt", "file"),
        },
        formats: {},
      })
    ).toBe("merge");

    expect(
      resolveView({
        inputs: {
          center: makeSessionInput("center", "mem://d1/root", "root", "folder"),
          left: makeSessionInput("left", "/a.txt", "a.txt", "file"),
          base: makeSessionInput("base", "/base.txt", "base.txt", "file"),
          right: makeSessionInput("right", "/b.txt", "b.txt", "file"),
        },
        formats: {},
      })
    ).toBe("merge");
  });

  it("4. content fallback routes extensionless image->picture, archive->archive, binary->hex, text->text", () => {
    const bare = { left: makeSessionInput("left", "/tmp/mystery", "mystery", "file") };
    expect(resolveView({ inputs: bare, formats: {}, sample: PNG_MAGIC })).toBe("picture");
    expect(resolveView({ inputs: bare, formats: {}, sample: ZIP_MAGIC })).toBe("archive");
    expect(resolveView({ inputs: bare, formats: {}, sample: ELF_BINARY })).toBe("hex");
    expect(resolveView({ inputs: bare, formats: {}, sample: enc("plain utf-8 text\n") })).toBe(
      "text"
    );
  });

  it("5. rejects mixed file/folder inputs and empty inputs with actionable messages", () => {
    try {
      resolveView({
        inputs: {
          left: makeSessionInput("left", "mem://f1/a.txt", "a.txt", "file"),
          right: makeSessionInput("right", "mem://d2/dir", "dir", "folder"),
        },
        formats: {},
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(ViewResolutionError);
      expect((err as ViewResolutionError).code).toBe("MIXED_INPUTS");
      expect((err as Error).message).toMatch(/file and a folder/i);
    }

    expect(() => resolveView({ inputs: {}, formats: {} })).toThrow(ViewResolutionError);
  });
});

describe("createSession", () => {
  it("produces JSON-serializable descriptors with resolved formatId", () => {
    const sess = createSession(
      {
        left: makeSessionInput("left", "mem://f1/app.ts", "app.ts", "file"),
        right: makeSessionInput("right", "mem://f2/app.ts", "app.ts", "file"),
      },
      { options: { scrollTop: 120, wordWrap: true }, rules: { case: "insensitive" } }
    );
    expect(sess.view).toBe("text");
    expect(sess.formatId).toBe("text.typescript");
    expect(sess.options).toEqual({ scrollTop: 120, wordWrap: true });
    expect(JSON.parse(JSON.stringify(sess))).toEqual(sess);
  });

  it("honors formatId override from FolderCompareView contract", () => {
    const format = resolveFormat({ path: "chart.png", sample: PNG_MAGIC });
    const sess = createSession(
      {
        left: makeSessionInput("left", "mem://f1/chart.png", "chart.png", "file"),
        right: makeSessionInput("right", "mem://f2/chart.png", "chart.png", "file"),
      },
      { formatId: format.id }
    );
    expect(sess.view).toBe("picture");
    expect(sess.formatId).toBe("picture.image");
  });
});

describe("deep-link URL serialization and parsing", () => {
  it("round-trips view, inputs, format, readOnly, and title", () => {
    const original = createSession(
      {
        left: makeSessionInput("left", "local:///Users/me/a.ts", "a.ts", "file"),
        right: makeSessionInput("right", "local:///Users/me/b.ts", "b.ts", "file"),
      },
      { view: "text", formatId: "text.typescript", readOnly: true, title: "Review PR" }
    );

    const url = serializeSessionUrl(original);
    expect(isSessionUrl(url)).toBe(true);
    expect(url).toContain("diverge://open?");
    expect(url).toContain("view=text");
    expect(url).toContain("format=text.typescript");

    const parsed = parseSessionUrl(url);
    expect(parsed.view).toBe("text");
    expect(parsed.formatId).toBe("text.typescript");
    expect(parsed.readOnly).toBe(true);
    expect(parsed.title).toBe("Review PR");
    expect(parsed.inputs.left?.path).toBe("local:///Users/me/a.ts");
    expect(parsed.inputs.right?.path).toBe("local:///Users/me/b.ts");
  });

  it("parses format-detected URLs when view param is omitted", () => {
    const parsed = parseSessionUrl(
      "diverge://open?left=local:///tmp/data.csv&right=local:///tmp/data2.csv"
    );
    expect(parsed.view).toBe("table");
    expect(parsed.formatId).toBe("table.csv");
  });

  it("rejects malformed URLs, wrong schemes, unknown actions, unknown views, and control chars", () => {
    expect(isSessionUrl("https://example.com")).toBe(false);
    expect(() => parseSessionUrl("not a url")).toThrow(InvalidSessionUrlError);
    expect(() => parseSessionUrl("https://open?left=/a")).toThrow(InvalidSessionUrlError);
    expect(() => parseSessionUrl("diverge://delete?left=/a")).toThrow(InvalidSessionUrlError);
    expect(() => parseSessionUrl("diverge://open?view=bogus&left=/a")).toThrow(
      InvalidSessionUrlError
    );
    expect(() => parseSessionUrl("diverge://open?view=text&left=/a%00b")).toThrow(
      InvalidSessionUrlError
    );
  });
});

describe("architectural constraints", () => {
  function listTsFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (entry === "__tests__") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
      else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) out.push(full);
    }
    return out;
  }

  it("keeps src/lib/views/ import-safe (no window, document, localStorage, or electron refs)", () => {
    const files = listTsFiles(join(__dirname, ".."));
    expect(files.length).toBeGreaterThanOrEqual(4);
    const forbidden = [/\bwindow\b/, /\bdocument\b/, /\blocalStorage\b/, /from\s+["']electron["']/];
    for (const file of files) {
      const code = readFileSync(file, "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      for (const re of forbidden) {
        expect(code, `${file} matched ${re}`).not.toMatch(re);
      }
    }
  });

  it("ensures no view in src/views/ imports another view", () => {
    const viewsDir = join(__dirname, "../../../views");
    const files = listTsFiles(viewsDir);
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const file of files) {
      const code = readFileSync(file, "utf8");
      expect(code, `${file} must not import another view`).not.toMatch(
        /from\s+["'](?:@\/views\/|\.\/[A-Z])/
      );
    }
  });

  it("ensures all lazy imports in registry.ts are statically analyzable string literals", () => {
    const registrySrc = readFileSync(join(__dirname, "../registry.ts"), "utf8");
    const dynamicImports = [...registrySrc.matchAll(/import\(([^)]+)\)/g)];
    expect(dynamicImports.length).toBeGreaterThanOrEqual(3);
    for (const m of dynamicImports) {
      expect(m[1].trim()).toMatch(/^["']@\/views\/[A-Za-z0-9_-]+["']$/);
    }
  });
});
