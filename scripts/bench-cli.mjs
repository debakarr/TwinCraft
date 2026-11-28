/**
 * Measurable performance benchmark for the headless CLI (#26):
 * 1) 100k-line text comparison through the CLI command engine.
 * 2) 5,000-file folder tree comparison + snapshot capture/verify via NodeFsProvider.
 *
 * Run with: node scripts/bench-cli.mjs
 */
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const cliBundle = path.resolve("dist-cli/index.mjs");
const { runCli } = await import(pathToFileURL(cliBundle).href);

function makeMemoryStreams() {
  let stdout = "";
  let stderr = "";
  return {
    streams: {
      stdout: (s) => {
        stdout += s;
      },
      stderr: (s) => {
        stderr += s;
      },
      isStdoutTty: false,
      isStderrTty: false,
    },
    getStdout: () => stdout,
    getStderr: () => stderr,
  };
}

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-cli-bench-"));
try {
  // 1. 100k-line text diff
  const leftLines = [];
  const rightLines = [];
  for (let i = 0; i < 100_000; i++) {
    const line = `line ${String(i).padStart(7, "0")}: const item_${i} = processValue(${i});`;
    leftLines.push(line);
    rightLines.push(i % 500 === 250 ? `${line} // changed` : line);
  }
  const f1 = path.join(tmpDir, "left-100k.ts");
  const f2 = path.join(tmpDir, "right-100k.ts");
  await fsp.writeFile(f1, leftLines.join("\n"));
  await fsp.writeFile(f2, rightLines.join("\n"));

  const t0 = performance.now();
  const ioText = makeMemoryStreams();
  const textCode = await runCli(["compare", f1, f2, "--json", "--quiet"], {
    streams: ioText.streams,
  });
  const textMs = Number((performance.now() - t0).toFixed(1));
  const textEnv = JSON.parse(ioText.getStdout());

  // 2. 5,000-file folder compare + snapshot create/verify
  const dirA = path.join(tmpDir, "treeA");
  const dirB = path.join(tmpDir, "treeB");
  await fsp.mkdir(dirA);
  await fsp.mkdir(dirB);
  for (let b = 0; b < 50; b++) {
    const subA = path.join(dirA, `pkg_${b}`);
    const subB = path.join(dirB, `pkg_${b}`);
    await fsp.mkdir(subA);
    await fsp.mkdir(subB);
    await Promise.all(
      Array.from({ length: 100 }, async (_, idx) => {
        const name = `mod_${idx}.txt`;
        await fsp.writeFile(path.join(subA, name), `payload-${b}-${idx}`);
        await fsp.writeFile(
          path.join(subB, name),
          b === 0 && idx === 0 ? `modified-${b}-${idx}` : `payload-${b}-${idx}`
        );
      })
    );
  }

  const t1 = performance.now();
  const ioFolder = makeMemoryStreams();
  const folderCode = await runCli(["compare", dirA, dirB, "--json", "--quiet"], {
    streams: ioFolder.streams,
  });
  const folderMs = Number((performance.now() - t1).toFixed(1));
  const folderEnv = JSON.parse(ioFolder.getStdout());

  const snapPath = path.join(tmpDir, "bench.twincraft-snap");
  const t2 = performance.now();
  const ioSnap = makeMemoryStreams();
  const snapCode = await runCli(
    ["snapshot", "create", dirA, "--output", snapPath, "--crc32", "--json", "--quiet"],
    { streams: ioSnap.streams }
  );
  const snapMs = Number((performance.now() - t2).toFixed(1));

  const mem = process.memoryUsage();
  console.log(
    JSON.stringify(
      {
        text100k: {
          exitCode: textCode,
          wallMs: textMs,
          equal: textEnv.summary.equal,
          different: textEnv.summary.different,
        },
        folder5k: {
          exitCode: folderCode,
          wallMs: folderMs,
          equal: folderEnv.summary.equal,
          different: folderEnv.summary.different,
        },
        snapshotCreate5kCrc32: {
          exitCode: snapCode,
          wallMs: snapMs,
        },
        memoryMB: {
          heapUsed: Number((mem.heapUsed / (1024 * 1024)).toFixed(1)),
          rss: Number((mem.rss / (1024 * 1024)).toFixed(1)),
        },
      },
      null,
      2
    )
  );
} finally {
  await fsp.rm(tmpDir, { recursive: true, force: true });
}
