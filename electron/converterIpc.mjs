// @ts-check
/**
 * Safe Electron main-process external converter runner (issue #17).
 *
 * Security invariants:
 * - Always spawns with `shell: false`; file paths are never interpolated into a shell string.
 * - Creates an isolated temp directory inside `os.tmpdir()` (or configured `tempBaseDir`)
 *   and always removes it in `finally`, even on failure or timeout.
 * - Requires exit code 0 and a non-empty output file for success.
 * - Enforces timeout by killing the child process and returns truncated stderr.
 */
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_STDERR_BYTES = 16_384;
const MAX_INPUT_BYTES = 200 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_TIMEOUT_MS = 120_000;
const MIN_TIMEOUT_MS = 100;

/**
 * @typedef {{
 *   id: string;
 *   command: string;
 *   args: string[];
 *   timeoutMs: number;
 *   inputEncoding?: string;
 *   outputEncoding?: string;
 * }} ExternalConverterSpec
 */

/**
 * @typedef {{
 *   converter: ExternalConverterSpec;
 *   inputBytes: Uint8Array;
 *   inputName: string;
 *   tempBaseDir?: string;
 * }} ExternalConverterRequest
 */

/**
 * @typedef {{
 *   ok: boolean;
 *   text?: string;
 *   exitCode?: number | null;
 *   stderr?: string;
 *   timedOut?: boolean;
 *   error?: string;
 * }} ExternalConverterResponse
 */

/**
 * Sanitize an input filename to a safe basename with alphanumeric/dot/dash/underscore only.
 * @param {string} rawName
 */
function safeInputFilename(rawName) {
  const base = path.basename(String(rawName || "input.bin"));
  const ext = path.extname(base).replace(/[^a-zA-Z0-9.]/g, "").slice(0, 16);
  return `input${ext || ".bin"}`;
}

/**
 * Substitute `%s`, `%t`, `%o` tokens into an argv array without any shell expansion.
 * @param {readonly string[]} args
 * @param {{ source: string; tempDir: string; output: string }} vars
 * @returns {string[]}
 */
export function substituteConverterArgs(args, vars) {
  return args.map((arg) =>
    String(arg)
      .replaceAll("%s", vars.source)
      .replaceAll("%t", vars.tempDir)
      .replaceAll("%o", vars.output)
  );
}

/**
 * Execute an external converter process safely inside an isolated temp directory.
 * @param {ExternalConverterRequest} req
 * @returns {Promise<ExternalConverterResponse>}
 */
export async function runExternalConverterProcess(req) {
  const converter = req?.converter;
  if (!converter || typeof converter.command !== "string" || converter.command.trim().length === 0) {
    return { ok: false, error: "External converter command is required." };
  }
  if (!Array.isArray(converter.args)) {
    return { ok: false, error: "External converter args must be an array." };
  }

  const rawInput = /** @type {unknown} */ (req.inputBytes);
  const bytes =
    rawInput instanceof Uint8Array
      ? rawInput
      : ArrayBuffer.isView(rawInput)
        ? new Uint8Array(rawInput.buffer, rawInput.byteOffset, rawInput.byteLength)
        : null;
  if (!bytes) {
    return { ok: false, error: "Invalid input bytes for external converter." };
  }
  if (bytes.byteLength > MAX_INPUT_BYTES) {
    return {
      ok: false,
      error: `Input exceeds maximum external converter size (${MAX_INPUT_BYTES} bytes).`,
    };
  }

  const timeoutMs = Math.max(
    MIN_TIMEOUT_MS,
    Math.min(
      MAX_TIMEOUT_MS,
      typeof converter.timeoutMs === "number" && Number.isFinite(converter.timeoutMs)
        ? converter.timeoutMs
        : 15_000
    )
  );

  const baseTemp = req.tempBaseDir || os.tmpdir();
  const tempDir = await fs.mkdtemp(path.join(baseTemp, "twincraft-conv-"));
  const sourcePath = path.join(tempDir, safeInputFilename(req.inputName));
  const outputPath = path.join(tempDir, "output.txt");

  try {
    await fs.writeFile(sourcePath, bytes);
    const resolvedArgs = substituteConverterArgs(converter.args, {
      source: sourcePath,
      tempDir,
      output: outputPath,
    });

    const procResult = await new Promise((resolve) => {
      /** @type {Buffer[]} */
      const stderrChunks = [];
      let stderrLen = 0;
      let timedOut = false;
      let settled = false;

      /** @param {ExternalConverterResponse} res */
      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      };

      const child = spawn(converter.command, resolvedArgs, {
        cwd: tempDir,
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });

      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill("SIGTERM");
        } catch {
          // Ignore if already exited.
        }
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // Ignore.
          }
        }, 500).unref();
      }, timeoutMs);

      child.stderr?.on("data", (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (stderrLen < MAX_STDERR_BYTES) {
          const take = Math.min(buf.byteLength, MAX_STDERR_BYTES - stderrLen);
          stderrChunks.push(buf.subarray(0, take));
          stderrLen += take;
        }
      });

      child.on("error", (err) => {
        finish({
          ok: false,
          exitCode: null,
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
          timedOut,
          error: `Failed to launch converter "${converter.command}": ${err.message}`,
        });
      });

      child.on("close", (code) => {
        const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
        if (timedOut) {
          finish({
            ok: false,
            exitCode: code,
            stderr,
            timedOut: true,
            error: `External converter timed out after ${timeoutMs} ms.${stderr ? ` stderr: ${stderr}` : ""}`,
          });
          return;
        }
        if (code !== 0) {
          finish({
            ok: false,
            exitCode: code,
            stderr,
            timedOut: false,
            error: `External converter exited with code ${code}.${stderr ? ` stderr: ${stderr}` : ""}`,
          });
          return;
        }
        finish({
          ok: true,
          exitCode: 0,
          stderr,
          timedOut: false,
        });
      });
    });

    if (!procResult.ok) {
      return procResult;
    }

    let stat;
    try {
      stat = await fs.stat(outputPath);
    } catch {
      return {
        ok: false,
        exitCode: 0,
        stderr: procResult.stderr,
        error: "External converter exited cleanly but did not produce an output file.",
      };
    }

    if (!stat.isFile() || stat.size === 0) {
      return {
        ok: false,
        exitCode: 0,
        stderr: procResult.stderr,
        error: "External converter produced an empty output file.",
      };
    }

    if (stat.size > MAX_OUTPUT_BYTES) {
      return {
        ok: false,
        exitCode: 0,
        stderr: procResult.stderr,
        error: `External converter output exceeds ${MAX_OUTPUT_BYTES} byte safety limit.`,
      };
    }

    const outBytes = await fs.readFile(outputPath);
    const outEnc =
      typeof converter.outputEncoding === "string" && converter.outputEncoding.trim()
        ? converter.outputEncoding.trim().toLowerCase()
        : "utf-8";
    let text;
    try {
      text = new TextDecoder(outEnc, { fatal: false }).decode(outBytes);
    } catch {
      text = new TextDecoder("utf-8", { fatal: false }).decode(outBytes);
    }

    return {
      ok: true,
      text,
      exitCode: 0,
      stderr: procResult.stderr,
    };
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}
