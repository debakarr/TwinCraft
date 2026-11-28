import fsp from "node:fs/promises";
import path from "node:path";
import type { CliRuntime } from "../context";
import { CliError, ExitCode, type ExitCodeValue } from "../exit";

/**
 * Script files: one CLI invocation per line, run in order.
 *
 *   # comment
 *   compare "%1" "%2" --fail-on=different
 *   report %1 %2 --format html &
 *     --output "${REPORT_DIR}/diff.html"
 *
 * - `#` starts a comment line, blank lines are skipped.
 * - A trailing ` &` continues the command on the next line.
 * - `%1`..`%9` are the arguments after the script path, `%%` is a literal `%`.
 * - `${NAME}` is an environment variable.
 * - Single or double quotes group words (backslashes are literal, so Windows
 *   paths work). A leading `twincraft` is ignored so lines can be pasted as is.
 */
export interface ScriptLine {
  /** 1-based line number where the command starts. */
  line: number;
  argv: string[];
}

export interface ScriptStepResult {
  line: number;
  argv: string[];
  exitCode: number;
}

function usage(message: string): CliError {
  return new CliError(ExitCode.USAGE, "ERR_SCRIPT", message);
}

function expand(raw: string, lineNo: number, params: readonly string[], env: NodeJS.ProcessEnv): string {
  return raw
    .replace(/%(%|[1-9])/g, (_m, tok: string) => {
      if (tok === "%") return "%";
      const value = params[Number(tok) - 1];
      if (value === undefined) {
        throw usage(`Line ${lineNo}: script parameter %${tok} was not provided.`);
      }
      return value;
    })
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, name: string) => {
      const value = env[name];
      if (value === undefined) throw usage(`Line ${lineNo}: environment variable ${name} is not set.`);
      return value;
    });
}

function tokenize(text: string, lineNo: number): string[] {
  const out: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) out.push(cur);
      cur = "";
      inToken = false;
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (quote) throw usage(`Line ${lineNo}: unterminated ${quote} quote.`);
  if (inToken) out.push(cur);
  return out;
}

export function parseScript(
  text: string,
  params: readonly string[] = [],
  env: NodeJS.ProcessEnv = process.env
): ScriptLine[] {
  const lines: ScriptLine[] = [];
  const physical = text.replace(/^﻿/, "").split(/\r?\n/);
  for (let i = 0; i < physical.length; i++) {
    const startLine = i + 1;
    let joined = physical[i].trim();
    if (joined === "" || joined.startsWith("#")) continue;
    while (/\s&$/.test(joined) || joined === "&") {
      i++;
      if (i >= physical.length) throw usage(`Line ${startLine}: continuation "&" at end of file.`);
      joined = joined.replace(/\s*&$/, "") + " " + physical[i].trim();
    }
    // Expand inside tokens so a parameter holding spaces stays one argument.
    const argv = tokenize(joined, startLine).map((t) => expand(t, startLine, params, env));
    if (argv[0] === "twincraft") argv.shift();
    if (argv.length === 0) continue;
    lines.push({ line: startLine, argv });
  }
  return lines;
}

export interface ScriptCommandOptions {
  scriptFile: string;
  params: string[];
  stopOnError: boolean;
}

/** Runs each line through `runLine` (the CLI itself) and reports the worst exit code. */
export async function runScriptCommand(
  opts: ScriptCommandOptions,
  runtime: CliRuntime,
  runLine: (argv: string[]) => Promise<ExitCodeValue>
): Promise<{
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
}> {
  const resolved = path.resolve(opts.scriptFile);
  let text: string;
  try {
    text = await fsp.readFile(resolved, "utf8");
  } catch (err) {
    throw new CliError(
      ExitCode.IO_ERROR,
      (err as { code?: string })?.code ?? "ENOENT",
      `Could not read script "${opts.scriptFile}": ${err instanceof Error ? err.message : String(err)}`,
      { path: opts.scriptFile, cause: err }
    );
  }

  const lines = parseScript(text, opts.params);
  for (const l of lines) {
    if (l.argv[0] === "script" || l.argv[0]?.startsWith("@")) {
      throw usage(`Line ${l.line}: scripts cannot run other scripts.`);
    }
  }

  const steps: ScriptStepResult[] = [];
  let worst: number = ExitCode.OK;
  for (const l of lines) {
    if (runtime.signal.aborted) {
      worst = Math.max(worst, ExitCode.CANCELLED);
      break;
    }
    const exitCode = await runLine(l.argv);
    steps.push({ line: l.line, argv: l.argv, exitCode });
    worst = Math.max(worst, exitCode);
    // 0 and 1 (differences) are verdicts; anything else is a failure.
    if (exitCode > ExitCode.DIFFERENT && opts.stopOnError) break;
  }

  const failed = steps.filter((s) => s.exitCode > ExitCode.DIFFERENT).length;
  if (!runtime.json && !runtime.quiet) {
    runtime.output.info(
      `Script ${path.basename(resolved)}: ran ${steps.length}/${lines.length} command(s), ${failed} failed, exit ${worst}`
    );
  }
  return {
    exitCode: worst as ExitCodeValue,
    summary: { commands: lines.length, ran: steps.length, failed, worstExitCode: worst },
    result: { file: resolved, steps },
    warnings: [],
  };
}
