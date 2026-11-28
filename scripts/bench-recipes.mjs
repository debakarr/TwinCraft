#!/usr/bin/env node
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const CLI_BUNDLE = path.resolve(process.cwd(), "dist-cli/index.mjs");
const { runCli } = await import(pathToFileURL(CLI_BUNDLE).href);

const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "twincraft-bench-recipe-"));
try {
  const leftDir = path.join(tmpDir, "left");
  const rightDir = path.join(tmpDir, "right");
  await fsp.mkdir(leftDir, { recursive: true });
  await fsp.mkdir(rightDir, { recursive: true });

  const dirs = 50;
  const perDir = 20;
  const fileCount = dirs * perDir;
  for (let d = 0; d < dirs; d++) {
    const subL = path.join(leftDir, `pkg_${d}`);
    const subR = path.join(rightDir, `pkg_${d}`);
    await fsp.mkdir(subL, { recursive: true });
    await fsp.mkdir(subR, { recursive: true });
    for (let i = 0; i < perDir; i++) {
      const name = `doc-${String(i).padStart(3, "0")}.md`;
      await fsp.writeFile(path.join(subL, name), `# Doc ${d}-${i}\ncontent-left\n`);
      if (!(d % 5 === 0 && i === 0)) {
        await fsp.writeFile(
          path.join(subR, name),
          d % 2 === 0 && i === 1 ? `# Doc ${d}-${i}\ncontent-right\n` : `# Doc ${d}-${i}\ncontent-left\n`
        );
      }
    }
  }

  const recipeFile = path.join(tmpDir, "bench-recipe.json");
  await fsp.writeFile(
    recipeFile,
    JSON.stringify({
      version: 1,
      name: "bench-pipeline",
      defaults: { left: "./left", right: "./right" },
      onError: "stop",
      steps: [
        { id: "scan", action: "compare", content: "crc32", filters: { include: ["*.md"] } },
        { id: "changed", action: "filter", from: "scan", status: ["different", "left-only"] },
        {
          id: "copy",
          action: "copy",
          from: "changed",
          direction: "left-to-right",
          overwrite: "if-newer",
          dryRun: true,
        },
        { id: "report", action: "report", from: "changed", format: "json", include: "differences" },
      ],
    })
  );

  let stdout = "";
  let stderr = "";
  const t0 = performance.now();
  const code = await runCli(["run", recipeFile, "--dry-run", "--json"], {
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
  });
  const elapsedMs = performance.now() - t0;
  const envelope = JSON.parse(stdout);
  console.log(
    JSON.stringify({
      exitCode: code,
      fileCount,
      elapsedMs: Number(elapsedMs.toFixed(2)),
      stepsCompleted: envelope.summary?.completed,
      stepTimingsMs: (envelope.result?.steps ?? []).map((s) => ({
        id: s.id,
        action: s.action,
        durationMs: s.durationMs,
      })),
      stderrProgressLines: stderr.trim().split("\n").filter(Boolean).length,
    })
  );
} finally {
  await fsp.rm(tmpDir, { recursive: true, force: true });
}
