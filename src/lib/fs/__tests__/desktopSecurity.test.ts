/**
 * Electron IPC security and metadata tests for `createDesktopFsHandler` and
 * `DesktopFsProvider` (issue #15).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDesktopFsHandler, MAX_IPC_CHUNK_BYTES } from "../../../../electron/fsIpc.mjs";
import {
  DesktopFsProvider,
  FsError,
  joinFsPath,
  readStreamText,
  type DesktopFsBridge,
  type FsIpcRequest,
  type FsIpcResponse,
} from "../index";

describe("DesktopFsProvider Electron IPC security", () => {
  let baseTmp: string;
  let rootDir: string;
  let outsideDir: string;
  let outsideSecretFile: string;
  let handler: ReturnType<typeof createDesktopFsHandler>;
  let rootId: string;
  let provider: DesktopFsProvider;
  let rootPath: string;

  beforeEach(async () => {
    baseTmp = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-ipc-sec-"));
    rootDir = path.join(baseTmp, "authorized-root");
    outsideDir = path.join(baseTmp, "outside-secret");
    await fsp.mkdir(rootDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });

    outsideSecretFile = path.join(outsideDir, "secret.txt");
    await fsp.writeFile(outsideSecretFile, "TOP-SECRET-OUTSIDE");
    await fsp.writeFile(path.join(rootDir, "inside.txt"), "safe-inside", { mode: 0o640 });
    await fsp.mkdir(path.join(rootDir, "sub"), { recursive: true });

    // Symlink inside root pointing to a file OUTSIDE root
    await fsp.symlink(outsideSecretFile, path.join(rootDir, "escape-file-link"));
    // Symlink inside root pointing to a directory OUTSIDE root
    await fsp.symlink(outsideDir, path.join(rootDir, "escape-dir-link"));
    // Valid symlink inside root pointing to a file INSIDE root
    await fsp.symlink(path.join(rootDir, "inside.txt"), path.join(rootDir, "valid-link"));
    // Symlink loop
    await fsp.symlink(path.join(rootDir, "loop-b"), path.join(rootDir, "loop-a"));
    await fsp.symlink(path.join(rootDir, "loop-a"), path.join(rootDir, "loop-b"));

    handler = createDesktopFsHandler();
    const pick = await handler.registerRoot(rootDir, "dir");
    rootId = pick.rootId;

    const bridge: DesktopFsBridge = {
      pickFile: async () => null,
      pickFolder: async () => pick,
      request: async <T = unknown>(req: FsIpcRequest) =>
        (await handler.handleRequest(req as unknown as Record<string, unknown>)) as FsIpcResponse<T>,
    };
    provider = new DesktopFsProvider({ bridge });
    rootPath = provider.registerPick(pick);
  });

  afterEach(async () => {
    await handler.dispose();
    await fsp.rm(baseTmp, { recursive: true, force: true });
  });

  it("never exposes raw native paths in pick results, stat, list, or errors", async () => {
    expect(rootPath).not.toContain(baseTmp);
    expect(rootPath).not.toContain(os.tmpdir());

    const st = await provider.stat(joinFsPath(rootPath, "inside.txt"));
    expect(st.path).not.toContain(baseTmp);
    expect(st.size).toBe(11);
    expect(st.mode).toBe(0o640);
    expect(typeof st.uid).toBe("number");
    expect(typeof st.gid).toBe("number");
    expect(typeof st.ctimeMs).toBe("number");

    const listed = await provider.list(rootPath);
    for (const entry of listed) {
      expect(entry.path).not.toContain(baseTmp);
      if (entry.linkTarget) expect(entry.linkTarget).not.toContain(baseTmp);
    }

    const missingRes = await handler.handleRequest({ op: "stat", rootId, path: "does-not-exist" });
    expect(missingRes.ok).toBe(false);
    if (!missingRes.ok) {
      expect(missingRes.error.code).toBe("ENOENT");
      expect(missingRes.error.message).not.toContain(rootDir);
    }
  });

  it("rejects '../' path traversal across every op", async () => {
    for (const bad of ["../outside-secret/secret.txt", "sub/../../outside-secret/secret.txt", ".."]) {
      const r1 = await handler.handleRequest({ op: "stat", rootId, path: bad });
      expect(r1.ok).toBe(false);
      if (!r1.ok) expect(r1.error.code).toBe("EACCES");

      const r2 = await handler.handleRequest({ op: "read", rootId, path: bad });
      expect(r2.ok).toBe(false);
      if (!r2.ok) expect(r2.error.code).toBe("EACCES");

      const r3 = await handler.handleRequest({
        op: "write",
        rootId,
        path: bad,
        data: new Uint8Array([1, 2, 3]),
      });
      expect(r3.ok).toBe(false);
      if (!r3.ok) expect(r3.error.code).toBe("EACCES");
    }
  });

  it("rejects absolute paths and NUL bytes", async () => {
    for (const bad of [outsideSecretFile, "/etc/passwd", "C:\\Windows\\win.ini", "inside.txt\0.jpg"]) {
      const res = await handler.handleRequest({ op: "read", rootId, path: bad });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.code).toBe("EACCES");
    }
  });

  it("rejects symlinks that escape the authorized root while permitting in-root symlinks", async () => {
    // Valid in-root symlink: lstat shows kind=symlink with sanitized provider linkTarget
    const validLstat = await provider.stat(joinFsPath(rootPath, "valid-link"));
    expect(validLstat.kind).toBe("symlink");
    expect(validLstat.linkTarget).toBe(joinFsPath(rootPath, "inside.txt"));
    expect(await readStreamText(await provider.read(joinFsPath(rootPath, "valid-link")))).toBe(
      "safe-inside"
    );

    // Escaping file symlink: lstat reports symlink with no leaked host linkTarget; read/follow blocked
    const escLstat = await provider.stat(joinFsPath(rootPath, "escape-file-link"));
    expect(escLstat.kind).toBe("symlink");
    expect(escLstat.linkTarget).toBeUndefined();

    await expect(
      provider.stat(joinFsPath(rootPath, "escape-file-link"), { followSymlinks: true })
    ).rejects.toMatchObject({ code: "EACCES" });
    await expect(provider.read(joinFsPath(rootPath, "escape-file-link"))).rejects.toMatchObject({
      code: "EACCES",
    });

    // Escaping directory symlink: traversal through it blocked
    const rList = await handler.handleRequest({ op: "list", rootId, path: "escape-dir-link" });
    expect(rList.ok).toBe(false);
    if (!rList.ok) expect(rList.error.code).toBe("EACCES");

    const rNested = await handler.handleRequest({
      op: "read",
      rootId,
      path: "escape-dir-link/secret.txt",
    });
    expect(rNested.ok).toBe(false);
    if (!rNested.ok) expect(rNested.error.code).toBe("EACCES");

    // Symlink loop -> ELOOP
    const rLoop = await handler.handleRequest({ op: "read", rootId, path: "loop-a" });
    expect(rLoop.ok).toBe(false);
    if (!rLoop.ok) expect(rLoop.error.code).toBe("ELOOP");
  });

  it("rejects oversized read and write IPC payloads (> 16 MiB)", async () => {
    const oversizedRead = await handler.handleRequest({
      op: "read",
      rootId,
      path: "inside.txt",
      offset: 0,
      length: MAX_IPC_CHUNK_BYTES + 1,
    });
    expect(oversizedRead.ok).toBe(false);
    if (!oversizedRead.ok) expect(oversizedRead.error.code).toBe("EPERM");

    const oversizedWrite = await handler.handleRequest({
      op: "write",
      rootId,
      path: "big.bin",
      data: new Uint8Array(MAX_IPC_CHUNK_BYTES + 1),
    });
    expect(oversizedWrite.ok).toBe(false);
    if (!oversizedWrite.ok) expect(oversizedWrite.error.code).toBe("EPERM");
  });

  it("rejects unknown or fabricated root IDs", async () => {
    const res = await handler.handleRequest({
      op: "stat",
      rootId: "d_fabricated_999",
      path: "inside.txt",
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.error.code).toBe("ENOENT");
  });

  it("cleans up staged temp files on write abort with zero partial target left on disk", async () => {
    const ctrl = new AbortController();
    let count = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (count === 1) ctrl.abort();
        if (count >= 3) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024).fill(65 + count++));
      },
    });

    await expect(
      provider.write(joinFsPath(rootPath, "inside.txt"), stream, { signal: ctrl.signal })
    ).rejects.toBeInstanceOf(FsError);

    // Original file untouched and no `.twincraft-tmp-*` staging file left behind.
    expect(await fsp.readFile(path.join(rootDir, "inside.txt"), "utf8")).toBe("safe-inside");
    const filesOnDisk = await fsp.readdir(rootDir);
    expect(filesOnDisk.some((f) => f.startsWith(".twincraft-tmp-"))).toBe(false);
  });
});
