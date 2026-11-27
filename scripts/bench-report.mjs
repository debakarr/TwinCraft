/**
 * Performance & memory benchmark for report generation and streaming renderers (#25).
 *
 * Run with:
 *   node scripts/bench-report.mjs
 */
import { performance } from "node:perf_hooks";
import { createServer } from "vite";

const server = await createServer({
  server: { middlewareMode: true },
  appType: "custom",
  logLevel: "error",
});

try {
  const {
    buildFolderReport,
    buildFolderReportStream,
    buildTextReport,
    renderHtmlToBlob,
    streamCsvChunks,
    streamJsonChunks,
    streamMarkdownChunks,
    streamPlainTextChunks,
  } = await server.ssrLoadModule("/src/lib/report/pure.ts");

  function makeSyntheticFolderResult(count) {
    const entries = new Array(count);
    for (let i = 0; i < count; i++) {
      const mod = i % 5;
      const status =
        mod === 0
          ? "equal"
          : mod === 1
            ? "different"
            : mod === 2
              ? "left_only"
              : mod === 3
                ? "right_only"
                : "different";
      entries[i] = {
        name: `item_${i}.ts`,
        relative_path: `dir_${Math.floor(i / 100)}/item_${i}.ts`,
        is_directory: false,
        status,
        left_size: status === "right_only" ? null : 1024 + i,
        right_size: status === "left_only" ? null : 2048 + i,
        left_modified: 1700000000000 + i,
        right_modified: 1700000500000 + i,
        children: [],
      };
    }
    return {
      entries,
      stats: {
        equal: Math.floor(count / 5),
        different: Math.floor((count * 2) / 5),
        left_only: Math.floor(count / 5),
        right_only: Math.floor(count / 5),
        folders_compared: Math.floor(count / 100),
      },
    };
  }

  function makeSyntheticTextResult(count) {
    const lines = new Array(count);
    for (let i = 0; i < count; i++) {
      const diff = i % 10 === 0;
      lines[i] = {
        line_number_left: i + 1,
        line_number_right: i + 1,
        left_content: `const item_${i} = ${i};`,
        right_content: diff ? `const item_${i} = ${i + 1};` : `const item_${i} = ${i};`,
        content: `const item_${i} = ${i};`,
        change_type: diff ? "modified" : "equal",
        inline_diffs: [],
      };
    }
    return {
      lines,
      stats: {
        equal_lines: count - Math.floor(count / 10),
        inserted_lines: 0,
        deleted_lines: 0,
        modified_lines: Math.floor(count / 10),
        total_left: count,
        total_right: count,
      },
    };
  }

  async function measure(label, fn) {
    const mem0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const bytes = await fn();
    const ms = Number((performance.now() - t0).toFixed(2));
    const memDeltaMb = Number(((process.memoryUsage().heapUsed - mem0) / (1024 * 1024)).toFixed(2));
    return { label, ms, bytes, memDeltaMb };
  }

  async function countStreamBytes(gen) {
    let total = 0;
    for await (const chunk of gen) total += Buffer.byteLength(chunk, "utf8");
    return total;
  }

  const folder100k = makeSyntheticFolderResult(100_000);
  const text50k = makeSyntheticTextResult(50_000);
  const results = [];

  results.push(
    await measure("Folder 100k -> cap 50k -> stream HTML Blob", async () => {
      const streamDoc = buildFolderReportStream(
        { result: folder100k, leftPath: "left", rightPath: "right" },
        { include: "all", maxRowsPerSection: 50_000 }
      );
      const blob = await renderHtmlToBlob(streamDoc);
      return blob.size;
    })
  );

  const folderDoc50k = buildFolderReport(
    { result: folder100k, leftPath: "left", rightPath: "right" },
    { include: "all", maxRowsPerSection: 50_000 }
  );

  results.push(
    await measure("Folder 50k -> stream JSON", () => countStreamBytes(streamJsonChunks(folderDoc50k)))
  );
  results.push(
    await measure("Folder 50k -> stream CSV", () => countStreamBytes(streamCsvChunks(folderDoc50k)))
  );
  results.push(
    await measure("Folder 50k -> stream Markdown", () =>
      countStreamBytes(streamMarkdownChunks(folderDoc50k))
    )
  );
  results.push(
    await measure("Folder 50k -> stream Plain Text", () =>
      countStreamBytes(streamPlainTextChunks(folderDoc50k))
    )
  );

  results.push(
    await measure("Text 50k lines -> build + stream HTML Blob", async () => {
      const doc = buildTextReport(
        { result: text50k, leftPath: "a.ts", rightPath: "b.ts" },
        { include: "differences", maxRowsPerSection: 50_000 }
      );
      const blob = await renderHtmlToBlob(doc);
      return blob.size;
    })
  );

  console.log("\n=== Report Engine Benchmark ===");
  for (const r of results) {
    console.log(
      `${r.label.padEnd(46)} ${String(r.ms).padStart(8)} ms   ${(r.bytes / 1024).toFixed(1).padStart(9)} KiB   heapΔ ${r.memDeltaMb} MiB`
    );
  }
} finally {
  await server.close();
}
