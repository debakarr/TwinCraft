import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildLaunchPayload,
  parseTwinCraftUrl,
  parseLaunchArgv,
  toAbsolutePath,
} from "../../../../electron/launch.mjs";
import { createDesktopFsHandler } from "../../../../electron/fsIpc.mjs";
import { routeLaunch, toLaunchRequest, type LaunchDeps, type LaunchPayload } from "../index";

describe("parseLaunchArgv", () => {
  it("skips the executable and app path and ignores Chromium switches", () => {
    const r = parseLaunchArgv(
      ["/app/TwinCraft", "--no-sandbox", "--inspect=9229", "a.txt", "b.txt", "--view=text", "--read-only"],
      {}
    );
    expect(r.paths).toEqual(["a.txt", "b.txt"]);
    expect(r.options).toEqual({ view: "text", readOnly: true });
    expect(parseLaunchArgv(["electron", ".", "x"], { defaultApp: true }).paths).toEqual(["x"]);
    // Switches may precede the app path in development runs.
    expect(
      parseLaunchArgv(["electron", "--user-data-dir=/tmp/u", "/repo", "x", "y"], { defaultApp: true }).paths
    ).toEqual(["x", "y"]);
  });

  it("rejects unknown views, bad format ids and control characters, and honors --", () => {
    const r = parseLaunchArgv(["x", "--view=evil", "--format=../../etc", "a\u0000b", "--", "--weird-file"]);
    expect(r.options).toEqual({});
    expect(r.errors.length).toBe(3);
    expect(r.paths).toEqual(["--weird-file"]);
  });

  it("collects twincraft:// urls separately", () => {
    const r = parseLaunchArgv(["x", "twincraft://compare?left=/a&right=/b"]);
    expect(r.urls).toHaveLength(1);
    expect(r.paths).toEqual([]);
  });
});

describe("parseTwinCraftUrl", () => {
  it("parses compare, open and session links", () => {
    expect(parseTwinCraftUrl("twincraft://compare?left=%2Fa&right=%2Fb&format=text.typescript")).toEqual({
      ok: true,
      action: "compare",
      paths: ["/a", "/b"],
      options: { formatId: "text.typescript" },
    });
    expect(parseTwinCraftUrl("twincraft://compare?left=/a&base=/m&right=/b")).toMatchObject({
      paths: ["/a", "/m", "/b"],
    });
    expect(parseTwinCraftUrl("twincraft://help/three-way-merge")).toEqual({ ok: true, action: "help", topic: "three-way-merge" });
    expect(parseTwinCraftUrl("twincraft://help?view=folder")).toEqual({ ok: true, action: "help", view: "folder" });
    // Invalid topic or view is not an error; the Help Center falls back to its index.
    expect(parseTwinCraftUrl("twincraft://help/Bad%20Topic?view=nope")).toEqual({ ok: true, action: "help" });
    expect(parseTwinCraftUrl("twincraft://session/abc-123")).toEqual({ ok: true, action: "session", sessionId: "abc-123" });
  });

  it("rejects unknown actions, schemes, views and malformed input", () => {
    for (const bad of [
      "twincraft://run?cmd=rm",
      "https://example.com",
      "twincraft://compare?view=nope&left=/a",
      "twincraft://session/..%2Fx",
      "twincraft://compare?left=/a%00b",
      "not a url",
      `twincraft://compare?left=${"a".repeat(9000)}`,
    ]) {
      expect(parseTwinCraftUrl(bad).ok, bad).toBe(false);
    }
  });
});

describe("toAbsolutePath", () => {
  it("resolves relative paths and file urls, rejects remote schemes and NUL", () => {
    expect(toAbsolutePath("a.txt", "/work")).toBe(path.resolve("/work", "a.txt"));
    expect(toAbsolutePath("file:///tmp/a%20b.txt", "/work")).toBe("/tmp/a b.txt");
    expect(toAbsolutePath("file://evil-host/share/a", "/work")).toBeNull();
    expect(toAbsolutePath("https://example.com/a", "/work")).toBeNull();
    expect(toAbsolutePath("a\u0000", "/work")).toBeNull();
  });
});

describe("buildLaunchPayload with a real root registry", () => {
  let dir: string;
  let handler: ReturnType<typeof createDesktopFsHandler>;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-launch-"));
    await fsp.writeFile(path.join(dir, "a.txt"), "a");
    await fsp.writeFile(path.join(dir, "b.txt"), "b");
    handler = createDesktopFsHandler({ trashItem: async () => {} });
  });
  afterEach(async () => {
    await handler.dispose();
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("registers existing paths, reports missing ones, and caps inputs", async () => {
    const payload = await buildLaunchPayload({
      source: "argv",
      paths: ["a.txt", "missing.txt", "b.txt", "a.txt", "b.txt", "a.txt"],
      cwd: dir,
      registerRoot: handler.registerRoot,
    });
    expect(payload?.inputs.map((i) => i.name)).toEqual(["a.txt", "b.txt", "a.txt"]);
    expect(payload?.errors.some((e) => e.includes("missing.txt"))).toBe(true);
    expect(payload?.errors.some((e) => e.includes("At most 4"))).toBe(true);
    expect(JSON.stringify(payload)).not.toContain(dir);
  });

  it("returns null when there is nothing to do", async () => {
    expect(await buildLaunchPayload({ source: "argv", cwd: dir, registerRoot: handler.registerRoot })).toBeNull();
  });

  it("registers link paths read-only so a link can never write", async () => {
    const url = `twincraft://compare?left=${encodeURIComponent(path.join(dir, "a.txt"))}&right=${encodeURIComponent(path.join(dir, "b.txt"))}`;
    const payload = await buildLaunchPayload({ source: "argv", urls: [url], cwd: "/", registerRoot: handler.registerRoot });
    expect(payload?.source).toBe("url");
    expect(payload?.readOnly).toBe(true);
    const root = payload!.inputs[0];
    const read = await handler.handleRequest({ op: "stat", rootId: root.rootId, path: "" } as never);
    expect(read.ok).toBe(true);
    const write = await handler.handleRequest({
      op: "write",
      rootId: root.rootId,
      path: "",
      data: new Uint8Array([1]),
    } as never);
    expect(write.ok).toBe(false);
    expect((write as { error: { code: string } }).error.code).toBe("EACCES");
    expect(await fsp.readFile(path.join(dir, "a.txt"), "utf8")).toBe("a");
  });

  it("reports malformed links without throwing", async () => {
    const payload = await buildLaunchPayload({
      source: "url",
      urls: ["twincraft://run?x=1"],
      cwd: dir,
      registerRoot: handler.registerRoot,
    });
    expect(payload?.inputs).toEqual([]);
    expect(payload?.errors[0]).toContain("Unsupported link action");
  });
});

describe("routeLaunch", () => {
  const pick = (p: { rootId: string; name: string; kind: "file" | "dir" }) =>
    `desktop://${p.rootId}/${p.name}` as never;
  const make = (inputs: LaunchPayload["inputs"], extra: Partial<LaunchPayload> = {}) =>
    toLaunchRequest({ source: "argv", inputs, errors: [], ...extra }, pick);
  const f = (id: string, name: string) => ({ rootId: id, name, kind: "file" as const });
  const d = (id: string, name: string) => ({ rootId: id, name, kind: "dir" as const });

  let deps: LaunchDeps;
  beforeEach(() => {
    deps = {
      openTab: vi.fn(),
      openCompareDialog: vi.fn(),
      openSavedSession: vi.fn(() => true),
      openHelp: vi.fn(),
      report: vi.fn(),
    };
  });

  it("maps 1/2/3/4 inputs", () => {
    routeLaunch(make([f("f1", "a.txt")]), deps);
    expect(deps.openCompareDialog).toHaveBeenCalledTimes(1);

    routeLaunch(make([f("f1", "a.txt"), f("f2", "b.txt")]), deps);
    expect(deps.openTab).toHaveBeenCalledTimes(1);
    const two = vi.mocked(deps.openTab).mock.calls[0][0];
    expect(two.inputs.left?.path).toBe("desktop://f1/a.txt");
    expect(two.inputs.right?.path).toBe("desktop://f2/b.txt");

    routeLaunch(make([d("d1", "x"), d("d2", "y")]), deps);
    expect(vi.mocked(deps.openTab).mock.calls[1][0].view).toBe("folder");

    routeLaunch(make([f("f1", "l"), f("f2", "m"), f("f3", "r")]), deps);
    const merge = vi.mocked(deps.openTab).mock.calls[2][0];
    expect(merge.view).toBe("merge");
    expect(merge.inputs.base?.path).toBe("desktop://f2/m");

    routeLaunch(make([f("f1", "l"), f("f2", "m"), f("f3", "r"), f("f4", "out")]), deps);
    expect(vi.mocked(deps.openTab).mock.calls[3][0].inputs.output?.path).toBe("desktop://f4/out");
  });

  it("opens patch files in the patch view", () => {
    routeLaunch(make([f("f1", "fix.PATCH")]), deps);
    expect(vi.mocked(deps.openTab).mock.calls[0][0].view).toBe("patch");
  });

  it("explains a folder and file mismatch and falls back to the launcher", () => {
    routeLaunch(make([d("d1", "x"), f("f1", "a.txt")]), deps);
    expect(deps.report).toHaveBeenCalledWith(expect.stringContaining("folder with a file"));
    expect(deps.openTab).not.toHaveBeenCalled();
    expect(deps.openCompareDialog).toHaveBeenCalled();
  });

  it("never opens link requests directly and keeps them read-only", () => {
    routeLaunch(make([f("f1", "a.txt"), f("f2", "b.txt")], { source: "url", readOnly: true }), deps);
    expect(deps.openTab).not.toHaveBeenCalled();
    expect(deps.openCompareDialog).toHaveBeenCalledTimes(1);
    routeLaunch(make([f("f1", "fix.patch")], { source: "url", readOnly: true }), deps);
    expect(deps.openTab).not.toHaveBeenCalled();
  });

  it("marks sessions read-only for read-only launches and reports payload errors", () => {
    routeLaunch(make([f("f1", "a"), f("f2", "b")], { readOnly: true, errors: ["boom"] }), deps);
    expect(deps.report).toHaveBeenCalledWith("boom");
    expect(vi.mocked(deps.openTab).mock.calls[0][0].readOnly).toBe(true);
  });

  it("routes help links, passing unknown topics through for the viewer to resolve", () => {
    routeLaunch(make([], { helpTopic: "three-way-merge" }), deps);
    expect(deps.openHelp).toHaveBeenLastCalledWith("three-way-merge", null);
    routeLaunch(make([], { helpTopic: "", helpView: "folder" }), deps);
    expect(deps.openHelp).toHaveBeenLastCalledWith(null, "folder");
  });

  it("opens saved sessions and reports unknown ones", () => {
    routeLaunch(make([], { sessionId: "s1" }), deps);
    expect(deps.openSavedSession).toHaveBeenCalledWith("s1");
    vi.mocked(deps.openSavedSession).mockReturnValueOnce(null);
    routeLaunch(make([], { sessionId: "nope" }), deps);
    expect(deps.report).toHaveBeenCalledWith(expect.stringContaining("not found"));
  });
});
