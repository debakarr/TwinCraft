import type { CliStructuredError, ExitCodeValue } from "./exit";

export const CLI_VERSION = 1 as const;
export const DEFAULT_MAX_ENTRIES = 100_000;

export type ColorMode = "auto" | "always" | "never";

export interface CliJsonEnvelope {
  cliVersion: typeof CLI_VERSION;
  command: string;
  ok: boolean;
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  truncated?: boolean;
  error?: CliStructuredError;
  durationMs: number;
}

export interface CliIoStreams {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  isStdoutTty: boolean;
  isStderrTty: boolean;
}

export const DEFAULT_CLI_STREAMS: CliIoStreams = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  isStdoutTty: Boolean(process.stdout.isTTY),
  isStderrTty: Boolean(process.stderr.isTTY),
};

export interface Colorizer {
  enabled: boolean;
  red: (s: string) => string;
  green: (s: string) => string;
  yellow: (s: string) => string;
  cyan: (s: string) => string;
  dim: (s: string) => string;
  bold: (s: string) => string;
}

export function createColorizer(mode: ColorMode, isTty: boolean): Colorizer {
  const noColorEnv = typeof process !== "undefined" && process.env?.NO_COLOR !== undefined && process.env.NO_COLOR !== "";
  const forceColorEnv = typeof process !== "undefined" && process.env?.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== "0";
  const enabled =
    mode === "always" ? true : mode === "never" ? false : !noColorEnv && (forceColorEnv || isTty);

  const wrap = (code: string) => (s: string) => (enabled ? `\u001b[${code}m${s}\u001b[0m` : s);
  return {
    enabled,
    red: wrap("31"),
    green: wrap("32"),
    yellow: wrap("33"),
    cyan: wrap("36"),
    dim: wrap("2"),
    bold: wrap("1"),
  };
}

export function boundArray<T>(
  items: readonly T[],
  maxEntries: number
): { items: T[]; truncated: boolean; total: number } {
  const limit = Math.max(0, Math.floor(maxEntries));
  if (items.length <= limit) {
    return { items: [...items], truncated: false, total: items.length };
  }
  return { items: items.slice(0, limit), truncated: true, total: items.length };
}

export class CliOutputWriter {
  readonly json: boolean;
  readonly quiet: boolean;
  readonly verbose: boolean;
  readonly color: Colorizer;
  readonly streams: CliIoStreams;
  private lastProgressLen = 0;
  private wroteInlineProgress = false;

  constructor(opts: {
    json: boolean;
    quiet: boolean;
    verbose: boolean;
    colorMode: ColorMode;
    streams?: CliIoStreams;
  }) {
    this.json = opts.json;
    this.quiet = opts.quiet;
    this.verbose = opts.verbose;
    this.streams = opts.streams ?? DEFAULT_CLI_STREAMS;
    this.color = createColorizer(opts.colorMode, this.streams.isStdoutTty);
  }

  /**
   * Progress always goes to stderr (never stdout) so `--json` and stdout
   * reports remain strictly parseable.
   */
  progress(message: string): void {
    if (this.quiet) return;
    if (this.streams.isStderrTty) {
      const pad = Math.max(0, this.lastProgressLen - message.length);
      this.streams.stderr(`\r${message}${" ".repeat(pad)}`);
      this.lastProgressLen = message.length;
      this.wroteInlineProgress = true;
    } else if (this.verbose) {
      this.streams.stderr(`${message}\n`);
    }
  }

  clearProgress(): void {
    if (this.wroteInlineProgress && this.streams.isStderrTty) {
      this.streams.stderr(`\r${" ".repeat(this.lastProgressLen)}\r`);
      this.wroteInlineProgress = false;
      this.lastProgressLen = 0;
    }
  }

  warn(message: string): void {
    if (this.quiet || this.json) return;
    this.clearProgress();
    this.streams.stderr(`${this.color.yellow("warning:")} ${message}\n`);
  }

  info(message: string): void {
    if (this.quiet || this.json) return;
    this.clearProgress();
    this.streams.stdout(`${message}\n`);
  }

  writeRawStdout(text: string): void {
    this.clearProgress();
    this.streams.stdout(text);
  }

  writeJson(envelope: CliJsonEnvelope): void {
    this.clearProgress();
    this.streams.stdout(`${JSON.stringify(envelope, null, 2)}\n`);
  }

  writeErrorText(err: CliStructuredError): void {
    this.clearProgress();
    const pathPart = err.path ? ` (${err.path})` : "";
    this.streams.stderr(`${this.color.red("error")} [${err.code}]${pathPart}: ${err.message}\n`);
    if (this.verbose && err.stack) {
      this.streams.stderr(`${err.stack}\n`);
    }
  }
}
