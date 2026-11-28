import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsError, joinFsPath, readStreamBytes, readStreamText } from "../index";
import { NodeFsProvider, NodeHexSource, detectPathCaseSensitivity } from "../nodeProvider";
import { runProviderConformanceSuite } from "./conformance";

runProviderConformanceSuite({
  name: "NodeFsProvider",
  async setup() {
    const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-node-conformance-"));
    const provider = new NodeFsProvider();
    const reg = await provider.registerRoot(tmpDir, "dir");
    return {
      provider,
      root: reg.fsPath,
      async teardown() {
        provider.clearRoots();
        await fsp.rm(tmpDir, { recursive: true, force: true });
      },
    };
  },
});

describe("NodeFsProvider security, symlinks, and NodeHexSource", () => {
  let tmpBase: string;
  let insideDir: string;
  let outsideDir: string;
  let provider: NodeFsProvider;

  beforeEach(async () => {
    tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-node-sec-"));
    insideDir = path.join(tmpBase, "inside");
    outsideDir = path.join(tmpBase, "outside");
    await fsp.mkdir(insideDir, { recursive: true });
    await fsp.mkdir(outsideDir, { recursive: true });
    await fsp.writeFile(path.join(insideDir, "safe.txt"), "safe-content");
    await fsp.writeFile(path.join(outsideDir, "secret.txt"), "top-secret");
    provider = new NodeFsProvider();
  });

  afterEach(async () => {
    provider.clearRoots();
    await fsp.rm(tmpBase, { recursive: true, force: true });
  });

  it("never follows symlinks escaping the registered root", async () => {
    await fsp.symlink(path.join(outsideDir, "secret.txt"), path.join(insideDir, "escape-file.txt"));
    await fsp.symlink(outsideDir, path.join(insideDir, "escape-dir"));

    const root = await provider.registerRoot(insideDir, "dir");
    const fileLink = joinFsPath(root.fsPath, "escape-file.txt");
    const dirLinkChild = joinFsPath(root.fsPath, "escape-dir", "secret.txt");

    // lstat / list see the symlink without leaking external path
    const lst = await provider.stat(fileLink, { followSymlinks: false });
    expect(lst.kind).toBe("symlink");
    expect(lst.linkTarget).toBeUndefined();

    // Following or reading escaping symlinks fails with EACCES
    await expect(provider.stat(fileLink, { followSymlinks: true })).rejects.toMatchObject({
      name: "FsError",
      code: "EACCES",
    });
    await expect(provider.read(fileLink)).rejects.toMatchObject({
      name: "FsError",
      code: "EACCES",
    });
    await expect(provider.read(dirLinkChild)).rejects.toMatchObject({
      name: "FsError",
      code: "EACCES",
    });
    await expect(
      provider.write(fileLink, new TextEncoder().encode("pwned"))
    ).rejects.toMatchObject({
      name: "FsError",
      code: "EACCES",
    });

    // External secret file remains untouched
    expect(await fsp.readFile(path.join(outsideDir, "secret.txt"), "utf8")).toBe("top-secret");
  });

  it("allows symlinks that stay strictly within the registered root", async () => {
    await fsp.symlink(path.join(insideDir, "safe.txt"), path.join(insideDir, "local-link.txt"));
    const root = await provider.registerRoot(insideDir, "dir");
    const linkPath = joinFsPath(root.fsPath, "local-link.txt");

    const lst = await provider.stat(linkPath, { followSymlinks: false });
    expect(lst.kind).toBe("symlink");
    expect(lst.linkTarget).toBe(joinFsPath(root.fsPath, "safe.txt"));

    const followed = await provider.stat(linkPath, { followSymlinks: true });
    expect(followed.kind).toBe("file");
    expect(await readStreamText(await provider.read(linkPath))).toBe("safe-content");
  });

  it("clamps .. traversal and rejects cross-root path spoofing", async () => {
    const root = await provider.registerRoot(insideDir, "dir");
    const clamped = joinFsPath(root.fsPath, "..", "..", "outside", "secret.txt");
    // joinFsPath clamps at node://<id>/<name>/outside/secret.txt -> ENOENT inside root
    await expect(provider.stat(clamped)).rejects.toBeInstanceOf(FsError);
    // Spoofed root name in URL is rejected with EACCES
    const parsedId = root.rootId;
    await expect(provider.stat(`node://${parsedId}/other/safe.txt`)).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("detects filesystem case sensitivity without writing files", async () => {
    const cs = await detectPathCaseSensitivity(insideDir);
    expect(typeof cs).toBe("boolean");
  });

  it("streams arbitrary byte windows via NodeHexSource without loading entire file", async () => {
    const binPath = path.join(insideDir, "data.bin");
    await fsp.writeFile(binPath, Buffer.from([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]));
    const src = new NodeHexSource(binPath, 10, { keepOpen: true });
    try {
      expect(Array.from(await src.read(2, 4))).toEqual([2, 3, 4, 5]);
      expect(Array.from(await src.read(8, 10))).toEqual([8, 9]);
      expect(Array.from(await src.read(50, 4))).toEqual([]);
    } finally {
      await src.close();
    }
    const streamSlice = await readStreamBytes(
      await provider.read((await provider.registerRoot(binPath, "file")).fsPath, {
        offset: 3,
        length: 3,
      })
    );
    expect(Array.from(streamSlice)).toEqual([3, 4, 5]);
  });
});
