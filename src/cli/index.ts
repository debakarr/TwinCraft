import { parseArgs } from "node:util";
import { runCompareCommand, type CompareViewOption, type ContentOption, type QuickOption } from "./commands/compare";
import { runMergeCommand } from "./commands/merge";
import { runPatchCommand } from "./commands/patch";
import { runRecipeCommand, runValidateRecipeCommand } from "./commands/recipe";
import { isReportFormat, runReportCommand, type ReportFormat, type ReportInclude } from "./commands/report";
import { runIntegrateCommand } from "./commands/integrate";
import { runRulesValidateCommand } from "./commands/rules";
import { runScriptCommand } from "./commands/script";
import { runSnapshotCreateCommand, runSnapshotVerifyCommand } from "./commands/snapshot";
import { isSyncModePreset, runSyncCommand } from "./commands/sync";
import { createCliRuntime } from "./context";
import {
  CliError,
  ExitCode,
  formatStructuredError,
  isFailOnCondition,
  mapErrorToCliError,
  type ExitCodeValue,
  type FailOnCondition,
} from "./exit";
import {
  CLI_VERSION,
  CliOutputWriter,
  DEFAULT_CLI_STREAMS,
  DEFAULT_MAX_ENTRIES,
  type CliIoStreams,
  type CliJsonEnvelope,
  type ColorMode,
} from "./output";
import { loadCliConfigFile, type CliPolicyConfig } from "./rulesConfig";
import type { ArrayMatchMode } from "@/lib/structure";

declare const __APP_VERSION__: string | undefined;

export const CLI_APP_VERSION = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "1.3.0";

const VALID_VIEWS = new Set<CompareViewOption>([
  "auto",
  "text",
  "hex",
  "table",
  "picture",
  "folder",
  "merge",
  "patch",
  "structure",
]);
const VALID_ARRAY_MATCH = new Set<ArrayMatchMode>(["index", "unordered", "key"]);
const VALID_QUICK = new Set<QuickOption>(["size", "crc32", "binary", "rules", "structure", "auto"]);
const VALID_CONTENT = new Set<ContentOption>(["always", "if-quick-same", "never"]);
const VALID_COLORS = new Set<ColorMode>(["auto", "always", "never"]);

export const HELP_TEXT = `TwinCraft CLI v${CLI_APP_VERSION} — headless comparison, merge, sync, patch, snapshot & report tool

Usage:
  twincraft compare <left> <right> [options]
  twincraft merge <left> <base> <right> --output <path> [options]
  twincraft sync <left> <right> --mode <preset> [options]
  twincraft patch <patch-file> --root <dir> [options]
  twincraft snapshot create <root> --output <file> [options]
  twincraft snapshot verify <snapshot> --root <dir> [options]
  twincraft report <left> <right> [options]
  twincraft rules validate <file>
  twincraft run <recipe-file> [options]
  twincraft validate <recipe-file>
  twincraft integrate <git|nautilus|dolphin|thunar> [--bin <path>]
  twincraft script <script-file> [args...] [--stop-on-error]    (alias: twincraft @script.txt [args...])

Global / Common Options:
  -h, --help                         Show help text and exit 0
  -V, --version                      Print version and exit 0
  --view <type>                      View: text|hex|table|picture|folder|merge|patch|structure|auto
  --format <id>                      Format override (compare) or html|md|txt|csv|json|xml (report)
  --rules <file.json>                Comparison rules JSON (validated against #1)
  --ignore <pattern>                 Exclude glob pattern (repeatable)
  --exclude <pattern>                Exclude glob pattern (repeatable)
  --json                             Emit stable JSON envelope (v${CLI_VERSION}) on stdout
  -q, --quiet                        Suppress progress and non-error prose
  --verbose                          Verbose diagnostics (include stack on internal errors)
  --color <auto|always|never>        ANSI color mode (default: auto)
  --fail-on <cond>                   Exit condition: same|different|error|conflict
  --timeout <seconds>                Cancel operation after N seconds
  --config <file>                    JSON policy/config file with defaults
  --max-entries <n>                  Cap JSON/report entries (default: ${DEFAULT_MAX_ENTRIES})

Compare Options:
  --quick <size|crc32|binary|rules|structure|auto>
  --content <always|if-quick-same|never>
  --ignore-whitespace                Ignore whitespace differences
  --ignore-case                      Ignore character / filename case
  --ignore-blank-lines               Ignore blank lines
  --ignore-comments                  Ignore comments

Structure Options (--view structure, JSON/JSONC/YAML/TOML files):
  --array-match <index|unordered|key> How arrays are compared (default: index)
  --array-key <name>                 Item property for --array-match key (default: id)
  --ignore-key <name>                Skip a property wherever it appears (repeatable)
  --tolerance <n>                    Treat numbers within n as equal
  --recursive / --no-recursive       Recurse into subfolders (default: on)
  --baseline <snapshot>              Compare <left> folder against a snapshot baseline
  --duplicates                       Folder compare: also list files with identical content
                                     at different paths (moved, renamed or copied)

Merge Options:
  -o, --output <path>                Output file path (required unless --dry-run)
  --favor <left|right>               Auto-resolve conflicts in favor of side
  --force                            Write conflict markers when conflicts remain
  --no-backup                        Skip creating <output>.bak before overwriting
  --dry-run                          Simulate merge without writing files

Sync Options:
  --mode <preset>                    update-left|update-right|update-both|mirror-left|mirror-right
  --dry-run                          Preview operations without modifying disk
  --yes                              Confirm destructive overwrites/deletes (non-TTY safe)
  --delete-to-trash                  Move deletions to .twincraft-trash instead of permanent delete
  --verify                           Re-scan after sync to confirm convergence

Patch Options:
  --root <dir>                       Target root directory (required)
  --strip <n>                        Strip N leading path components
  --offset <n>                       Max line offset search window
  --fuzz                             Enable whitespace fuzz matching
  --reverse                          Apply patch in reverse
  --dry-run                          Preview patch without writing files
  --keep-going / --no-keep-going     Continue after rejected hunk (default: on)

Snapshot Options:
  -o, --output <file>                Snapshot output file (.twincraft-snap) for create
  --root <dir>                       Target live directory for verify
  --crc32                            Compute/verify CRC-32 content digests
  --follow-symlinks                  Follow symlinks (strictly confined within root)
  --empty-dirs                       Include empty directories

Report Options:
  --format <html|md|txt|csv|json|xml> Report output format (default: inferred or txt)
  --include <all|differences>        Entries to include (default: all)
  --context <n>                      Context lines around text differences (default: 3)
  -o, --output <file>                Write report to file instead of stdout

Recipe Options:
  --dry-run                          Validate and simulate steps without mutating disk
  --yes                              Confirm mutating/destructive steps in non-interactive mode
  --set <key=value>                  Override recipe variable or run.date (repeatable)
  --list-steps                       Validate recipe and print step plan without executing
  --trust                            Acknowledge running a recipe from an external source

Integrate Options:
  --bin <path>                       Program the generated config should run (default: twincraft)
  Prints config for git difftool/mergetool or a file-manager menu. Nothing is written for you.

Script Options:
  --stop-on-error                    Stop at the first command that fails (exit code above 1)
  Script files hold one command per line: # comments, a trailing "&" continues a line,
  %1..%9 are the script arguments, \${NAME} is an environment variable. The script exits
  with the highest exit code of its commands.

Exit Codes:
  0   OK          Success and no differences (or differences not selected by --fail-on)
  1   DIFFERENT   Differences or drift found (default for compare and snapshot verify)
  2   USAGE       Invalid arguments or unknown command
  3   CONFLICT    Unresolved merge/sync conflicts or rejected patch hunks
  4   CANCELLED   Interrupted by SIGINT/SIGTERM or --timeout
  5   IO_ERROR    Filesystem, permission, or symlink-escape error
  6   PARSE_ERROR Malformed JSON, rules, patch, or snapshot file
  70  INTERNAL    Unexpected internal error
`;

export interface ParsedCliInvocation {
  help: boolean;
  version: boolean;
  command: string;
  subcommand?: string;
  positionals: string[];
  json: boolean;
  quiet: boolean;
  verbose: boolean;
  color: ColorMode;
  failOn?: FailOnCondition;
  timeoutSeconds?: number;
  configFile?: string;
  maxEntries: number;
  view?: CompareViewOption;
  format?: string;
  rulesFile?: string;
  ignore: string[];
  exclude: string[];
  arrayMatch?: ArrayMatchMode;
  arrayKey?: string;
  ignoreKeys: string[];
  tolerance?: number;
  quick?: QuickOption;
  content?: ContentOption;
  ignoreWhitespace: boolean;
  ignoreCase: boolean;
  ignoreBlankLines: boolean;
  ignoreComments: boolean;
  recursive: boolean;
  duplicates: boolean;
  baselineSnapshot?: string;
  output?: string;
  favor?: "left" | "right";
  force: boolean;
  noBackup: boolean;
  dryRun: boolean;
  mode?: string;
  yes: boolean;
  deleteToTrash: boolean;
  verify: boolean;
  root?: string;
  strip?: number;
  offset?: number;
  fuzz: boolean;
  reverse: boolean;
  keepGoing: boolean;
  crc32?: boolean;
  followSymlinks?: boolean;
  emptyDirs?: boolean;
  include?: ReportInclude;
  context?: number;
  setVars: string[];
  listSteps: boolean;
  trust: boolean;
  bin?: string;
  stopOnError: boolean;
  policyConfig?: CliPolicyConfig;
}

function parseIntOption(raw: string | undefined, name: string, min = 0): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", `Option ${name} must be an integer (got "${raw}").`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", `Option ${name} must be >= ${min} (got "${raw}").`);
  }
  return n;
}

function parseFloatOption(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", `Option ${name} must be a positive number (got "${raw}").`);
  }
  return n;
}

function preprocessNegatedFlags(argv: string[]): {
  cleaned: string[];
  negated: { recursive?: boolean; keepGoing?: boolean; backup?: boolean; crc32?: boolean };
} {
  const cleaned: string[] = [];
  const negated: { recursive?: boolean; keepGoing?: boolean; backup?: boolean; crc32?: boolean } = {};
  for (const arg of argv) {
    if (arg === "--no-recursive") {
      negated.recursive = false;
    } else if (arg === "--no-keep-going") {
      negated.keepGoing = false;
    } else if (arg === "--no-backup") {
      negated.backup = false;
    } else if (arg === "--backup") {
      negated.backup = true;
    } else if (arg === "--no-crc32") {
      negated.crc32 = false;
    } else {
      cleaned.push(arg);
    }
  }
  return { cleaned, negated };
}

export async function parseCliArgs(argv: string[]): Promise<ParsedCliInvocation> {
  const { cleaned, negated } = preprocessNegatedFlags(argv);

  let parsed;
  try {
    parsed = parseArgs({
      args: cleaned,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
        view: { type: "string" },
        format: { type: "string" },
        rules: { type: "string" },
        ignore: { type: "string", multiple: true },
        exclude: { type: "string", multiple: true },
        json: { type: "boolean" },
        quiet: { type: "boolean", short: "q" },
        verbose: { type: "boolean" },
        color: { type: "string" },
        "fail-on": { type: "string" },
        timeout: { type: "string" },
        config: { type: "string" },
        "max-entries": { type: "string" },
        quick: { type: "string" },
        content: { type: "string" },
        "ignore-whitespace": { type: "boolean" },
        "ignore-case": { type: "boolean" },
        "ignore-blank-lines": { type: "boolean" },
        "ignore-comments": { type: "boolean" },
        recursive: { type: "boolean" },
        baseline: { type: "string" },
        duplicates: { type: "boolean" },
        output: { type: "string", short: "o" },
        favor: { type: "string" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
        mode: { type: "string" },
        yes: { type: "boolean", short: "y" },
        "delete-to-trash": { type: "boolean" },
        verify: { type: "boolean" },
        root: { type: "string" },
        strip: { type: "string" },
        offset: { type: "string" },
        fuzz: { type: "boolean" },
        reverse: { type: "boolean" },
        "keep-going": { type: "boolean" },
        crc32: { type: "boolean" },
        "follow-symlinks": { type: "boolean" },
        "empty-dirs": { type: "boolean" },
        include: { type: "string" },
        context: { type: "string" },
        set: { type: "string", multiple: true },
        "list-steps": { type: "boolean" },
        trust: { type: "boolean" },
        bin: { type: "string" },
        "stop-on-error": { type: "boolean" },
        "array-match": { type: "string" },
        "array-key": { type: "string" },
        "ignore-key": { type: "string", multiple: true },
        tolerance: { type: "string" },
      },
    });
  } catch (err) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      err instanceof Error ? err.message : "Invalid command-line arguments.",
      { cause: err }
    );
  }

  const v = parsed.values;
  const pos = parsed.positionals;

  let policyConfig: CliPolicyConfig | undefined;
  if (v.config !== undefined) {
    policyConfig = await loadCliConfigFile(v.config);
  }

  const help = Boolean(v.help);
  const version = Boolean(v.version);

  const rawColor = (v.color ?? policyConfig?.color ?? "auto") as string;
  if (!VALID_COLORS.has(rawColor as ColorMode)) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", `Invalid --color "${rawColor}". Expected auto|always|never.`);
  }

  const rawFailOn = v["fail-on"] ?? policyConfig?.failOn;
  if (rawFailOn !== undefined && !isFailOnCondition(rawFailOn)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --fail-on "${rawFailOn}". Expected same|different|error|conflict.`
    );
  }

  const rawView = (v.view ?? policyConfig?.view) as string | undefined;
  if (rawView !== undefined && !VALID_VIEWS.has(rawView as CompareViewOption)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --view "${rawView}". Expected text|hex|table|picture|folder|merge|patch|structure|auto.`
    );
  }

  const rawQuick = (v.quick ?? policyConfig?.quick) as string | undefined;
  if (rawQuick !== undefined && !VALID_QUICK.has(rawQuick as QuickOption)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --quick "${rawQuick}". Expected size|crc32|binary|rules|structure|auto.`
    );
  }

  const rawArrayMatch = v["array-match"] as string | undefined;
  if (rawArrayMatch !== undefined && !VALID_ARRAY_MATCH.has(rawArrayMatch as ArrayMatchMode)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --array-match "${rawArrayMatch}". Expected index|unordered|key.`
    );
  }
  const tolerance = v.tolerance !== undefined ? parseFloatOption(v.tolerance, "--tolerance") : undefined;

  const rawContent = (v.content ?? policyConfig?.content) as string | undefined;
  if (rawContent !== undefined && !VALID_CONTENT.has(rawContent as ContentOption)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --content "${rawContent}". Expected always|if-quick-same|never.`
    );
  }

  if (v.favor !== undefined && v.favor !== "left" && v.favor !== "right") {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", `Invalid --favor "${v.favor}". Expected left|right.`);
  }

  if (v.include !== undefined && v.include !== "all" && v.include !== "differences") {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Invalid --include "${v.include}". Expected all|differences.`
    );
  }

  const timeoutSeconds =
    v.timeout !== undefined ? parseFloatOption(v.timeout, "--timeout") : policyConfig?.timeout;
  const maxEntries =
    v["max-entries"] !== undefined
      ? parseIntOption(v["max-entries"], "--max-entries", 0)!
      : (policyConfig?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const strip = parseIntOption(v.strip, "--strip", 0);
  const offset = parseIntOption(v.offset, "--offset", 0);
  const context = parseIntOption(v.context, "--context", 0);

  const command = pos[0] ?? "";
  let subcommand: string | undefined;
  let restPositionals = pos.slice(1);
  if (command === "snapshot" || command === "rules") {
    subcommand = pos[1];
    restPositionals = pos.slice(2);
  }

  const recursive =
    negated.recursive !== undefined
      ? negated.recursive
      : v.recursive !== undefined
        ? v.recursive
        : (policyConfig?.recursive ?? true);
  const keepGoing =
    negated.keepGoing !== undefined
      ? negated.keepGoing
      : v["keep-going"] !== undefined
        ? v["keep-going"]
        : true;
  const noBackup = negated.backup !== undefined ? !negated.backup : false;
  const crc32 = negated.crc32 !== undefined ? negated.crc32 : v.crc32;

  return {
    help,
    version,
    command,
    subcommand,
    positionals: restPositionals,
    json: Boolean(v.json ?? policyConfig?.json),
    quiet: Boolean(v.quiet ?? policyConfig?.quiet),
    verbose: Boolean(v.verbose ?? policyConfig?.verbose),
    color: rawColor as ColorMode,
    failOn: rawFailOn,
    timeoutSeconds,
    configFile: v.config,
    maxEntries,
    view: rawView as CompareViewOption | undefined,
    format: v.format ?? policyConfig?.format,
    rulesFile: v.rules ?? policyConfig?.rulesFile,
    ignore: [...(policyConfig?.ignore ?? []), ...(v.ignore ?? [])],
    arrayMatch: rawArrayMatch as ArrayMatchMode | undefined,
    arrayKey: v["array-key"],
    ignoreKeys: v["ignore-key"] ?? [],
    tolerance,
    exclude: [...(policyConfig?.exclude ?? []), ...(v.exclude ?? [])],
    quick: rawQuick as QuickOption | undefined,
    content: rawContent as ContentOption | undefined,
    ignoreWhitespace: Boolean(v["ignore-whitespace"] ?? policyConfig?.ignoreWhitespace),
    ignoreCase: Boolean(v["ignore-case"] ?? policyConfig?.ignoreCase),
    ignoreBlankLines: Boolean(v["ignore-blank-lines"] ?? policyConfig?.ignoreBlankLines),
    ignoreComments: Boolean(v["ignore-comments"] ?? policyConfig?.ignoreComments),
    recursive,
    duplicates: Boolean(v.duplicates),
    baselineSnapshot: v.baseline,
    output: v.output,
    favor: v.favor as "left" | "right" | undefined,
    force: Boolean(v.force),
    noBackup,
    dryRun: Boolean(v["dry-run"]),
    mode: v.mode,
    yes: Boolean(v.yes),
    deleteToTrash: Boolean(v["delete-to-trash"]),
    verify: Boolean(v.verify),
    root: v.root,
    strip,
    offset,
    fuzz: Boolean(v.fuzz),
    reverse: Boolean(v.reverse),
    keepGoing,
    crc32,
    followSymlinks: v["follow-symlinks"],
    emptyDirs: v["empty-dirs"],
    include: v.include as ReportInclude | undefined,
    context,
    setVars: v.set ?? [],
    listSteps: Boolean(v["list-steps"]),
    trust: Boolean(v.trust),
    bin: v.bin,
    stopOnError: Boolean(v["stop-on-error"]),
    policyConfig,
  };
}

export interface RunCliOptions {
  streams?: CliIoStreams;
  installSignalHandlers?: boolean;
  externalSignal?: AbortSignal;
}

export async function runCli(
  argv: string[],
  options?: RunCliOptions
): Promise<ExitCodeValue> {
  // `twincraft @script.txt a b` is shorthand for `twincraft script script.txt a b`.
  if (argv[0]?.startsWith("@") && argv[0].length > 1) {
    argv = ["script", argv[0].slice(1), ...argv.slice(1)];
  }
  const startedAt = Date.now();
  const streams = options?.streams ?? DEFAULT_CLI_STREAMS;
  const installSignals = options?.installSignalHandlers ?? false;

  // Quick pre-scan for --json / --verbose / --color in case parseCliArgs throws USAGE.
  const preJson = argv.includes("--json");
  const preVerbose = argv.includes("--verbose");
  const preQuiet = argv.includes("--quiet") || argv.includes("-q");

  let parsed: ParsedCliInvocation;
  try {
    parsed = await parseCliArgs(argv);
  } catch (err) {
    const cliErr = mapErrorToCliError(err);
    const out = new CliOutputWriter({
      json: preJson,
      quiet: preQuiet,
      verbose: preVerbose,
      colorMode: "auto",
      streams,
    });
    const structured = formatStructuredError(cliErr, preVerbose);
    if (preJson) {
      out.writeJson({
        cliVersion: CLI_VERSION,
        command: argv[0] && !argv[0].startsWith("-") ? argv[0] : "cli",
        ok: false,
        exitCode: cliErr.exitCode,
        summary: { errors: 1 },
        result: {},
        warnings: [],
        error: structured,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } else {
      out.writeErrorText(structured);
    }
    return cliErr.exitCode;
  }

  const output = new CliOutputWriter({
    json: parsed.json,
    quiet: parsed.quiet,
    verbose: parsed.verbose,
    colorMode: parsed.color,
    streams,
  });

  if (parsed.version) {
    if (parsed.json) {
      output.writeJson({
        cliVersion: CLI_VERSION,
        command: "version",
        ok: true,
        exitCode: ExitCode.OK,
        summary: {},
        result: { version: CLI_APP_VERSION },
        warnings: [],
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } else {
      output.writeRawStdout(`twincraft ${CLI_APP_VERSION}\n`);
    }
    return ExitCode.OK;
  }

  if (parsed.help || !parsed.command) {
    if (!parsed.command && !parsed.help) {
      if (parsed.json) {
        output.writeJson({
          cliVersion: CLI_VERSION,
          command: "help",
          ok: false,
          exitCode: ExitCode.USAGE,
          summary: { errors: 1 },
          result: {},
          warnings: [],
          error: { code: "ERR_USAGE", message: "No command specified. Run `twincraft --help` for usage." },
          durationMs: Math.max(0, Date.now() - startedAt),
        });
      } else {
        output.streams.stderr(HELP_TEXT);
      }
      return ExitCode.USAGE;
    }
    if (parsed.json) {
      output.writeJson({
        cliVersion: CLI_VERSION,
        command: "help",
        ok: true,
        exitCode: ExitCode.OK,
        summary: {},
        result: { help: HELP_TEXT },
        warnings: [],
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } else {
      output.writeRawStdout(HELP_TEXT);
    }
    return ExitCode.OK;
  }

  const abortCtrl = new AbortController();
  const timeoutMs =
    parsed.timeoutSeconds !== undefined ? Math.round(parsed.timeoutSeconds * 1000) : undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  if (timeoutMs !== undefined) {
    timeoutTimer = setTimeout(() => {
      abortCtrl.abort(new CliError(ExitCode.CANCELLED, "ECANCELED", `Timed out after ${parsed.timeoutSeconds}s.`));
    }, timeoutMs);
  }

  const onExternalAbort = () => {
    const reason = options?.externalSignal?.reason;
    const msg = reason instanceof Error ? reason.message : "Operation cancelled.";
    abortCtrl.abort(
      reason instanceof CliError
        ? reason
        : new CliError(ExitCode.CANCELLED, "ECANCELED", msg, { cause: reason })
    );
  };
  if (options?.externalSignal) {
    if (options.externalSignal.aborted) {
      onExternalAbort();
    } else {
      options.externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const onSignal = (sig: NodeJS.Signals) => {
    abortCtrl.abort(new CliError(ExitCode.CANCELLED, "ECANCELED", `Interrupted by ${sig}.`));
  };
  if (installSignals) {
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  const runtime = createCliRuntime({
    signal: abortCtrl.signal,
    output,
    maxEntries: parsed.maxEntries,
    timeoutMs,
    failOn: parsed.failOn,
    verbose: parsed.verbose,
    quiet: parsed.quiet,
    json: parsed.json,
  });

  const commandName = parsed.subcommand ? `${parsed.command} ${parsed.subcommand}` : parsed.command;

  try {
    let outcome: {
      exitCode: ExitCodeValue;
      summary: Record<string, number | string | boolean>;
      result: Record<string, unknown>;
      warnings: string[];
      truncated?: boolean;
      rawStdout?: string;
    };

    switch (parsed.command) {
      case "compare": {
        if (parsed.positionals.length < 2 && !(parsed.positionals.length === 1 && parsed.baselineSnapshot)) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft compare <left> <right> [options]"
          );
        }
        outcome = await runCompareCommand(
          {
            left: parsed.positionals[0],
            right: parsed.positionals[1] ?? parsed.positionals[0],
            view: parsed.view,
            formatId: parsed.format,
            rulesFile: parsed.rulesFile,
            baseRules: parsed.policyConfig?.rules,
            ignore: parsed.ignore,
            exclude: parsed.exclude,
            quick: parsed.quick,
            content: parsed.content,
            ignoreWhitespace: parsed.ignoreWhitespace,
            ignoreCase: parsed.ignoreCase,
            ignoreBlankLines: parsed.ignoreBlankLines,
            ignoreComments: parsed.ignoreComments,
            recursive: parsed.recursive,
            duplicates: parsed.duplicates,
            baselineSnapshot: parsed.baselineSnapshot,
            arrayMatch: parsed.arrayMatch,
            arrayKey: parsed.arrayKey,
            ignoreKeys: parsed.ignoreKeys,
            tolerance: parsed.tolerance,
          },
          runtime
        );
        break;
      }

      case "merge": {
        if (parsed.positionals.length < 3) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft merge <left> <base> <right> --output <path> [options]"
          );
        }
        outcome = await runMergeCommand(
          {
            left: parsed.positionals[0],
            base: parsed.positionals[1],
            right: parsed.positionals[2],
            output: parsed.output,
            favor: parsed.favor,
            force: parsed.force,
            noBackup: parsed.noBackup,
            dryRun: parsed.dryRun,
            rulesFile: parsed.rulesFile,
            baseRules: parsed.policyConfig?.rules,
          },
          runtime
        );
        break;
      }

      case "sync": {
        if (parsed.positionals.length < 2) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft sync <left> <right> --mode <preset> [options]"
          );
        }
        if (!parsed.mode || !isSyncModePreset(parsed.mode)) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Missing or invalid --mode <update-left|update-right|update-both|mirror-left|mirror-right>."
          );
        }
        outcome = await runSyncCommand(
          {
            left: parsed.positionals[0],
            right: parsed.positionals[1],
            mode: parsed.mode,
            dryRun: parsed.dryRun,
            yes: parsed.yes,
            deleteToTrash: parsed.deleteToTrash,
            verify: parsed.verify,
            rulesFile: parsed.rulesFile,
            baseRules: parsed.policyConfig?.rules,
            ignore: parsed.ignore,
            exclude: parsed.exclude,
            quick: parsed.quick,
            content: parsed.content,
            ignoreWhitespace: parsed.ignoreWhitespace,
            ignoreCase: parsed.ignoreCase,
            ignoreBlankLines: parsed.ignoreBlankLines,
            ignoreComments: parsed.ignoreComments,
            recursive: parsed.recursive,
          },
          runtime
        );
        break;
      }

      case "patch": {
        if (parsed.positionals.length < 1) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft patch <patch-file> --root <dir> [options]"
          );
        }
        if (!parsed.root) {
          throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required --root <dir> option for `patch`.");
        }
        outcome = await runPatchCommand(
          {
            patchFile: parsed.positionals[0],
            root: parsed.root,
            strip: parsed.strip,
            offset: parsed.offset,
            fuzz: parsed.fuzz,
            reverse: parsed.reverse,
            dryRun: parsed.dryRun,
            keepGoing: parsed.keepGoing,
          },
          runtime
        );
        break;
      }

      case "snapshot": {
        if (parsed.subcommand === "create") {
          if (parsed.positionals.length < 1) {
            throw new CliError(
              ExitCode.USAGE,
              "ERR_USAGE",
              "Usage: twincraft snapshot create <root> --output <file> [options]"
            );
          }
          if (!parsed.output) {
            throw new CliError(
              ExitCode.USAGE,
              "ERR_USAGE",
              "Missing required --output <file> for `snapshot create`."
            );
          }
          outcome = await runSnapshotCreateCommand(
            {
              root: parsed.positionals[0],
              output: parsed.output,
              crc32: parsed.crc32,
              followSymlinks: parsed.followSymlinks,
              emptyDirs: parsed.emptyDirs,
            },
            runtime
          );
        } else if (parsed.subcommand === "verify") {
          if (parsed.positionals.length < 1) {
            throw new CliError(
              ExitCode.USAGE,
              "ERR_USAGE",
              "Usage: twincraft snapshot verify <snapshot> --root <dir> [options]"
            );
          }
          if (!parsed.root) {
            throw new CliError(
              ExitCode.USAGE,
              "ERR_USAGE",
              "Missing required --root <dir> for `snapshot verify`."
            );
          }
          outcome = await runSnapshotVerifyCommand(
            {
              snapshot: parsed.positionals[0],
              root: parsed.root,
              crc32: parsed.crc32,
              followSymlinks: parsed.followSymlinks,
              emptyDirs: parsed.emptyDirs,
            },
            runtime
          );
        } else {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            `Unknown snapshot subcommand "${parsed.subcommand ?? ""}". Expected "create" or "verify".`
          );
        }
        break;
      }

      case "report": {
        if (parsed.positionals.length < 2) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft report <left> <right> [--format html|md|txt|csv|json|xml] [--output <file>]"
          );
        }
        let reportFormat: ReportFormat | undefined;
        if (parsed.format !== undefined) {
          if (!isReportFormat(parsed.format)) {
            throw new CliError(
              ExitCode.USAGE,
              "ERR_USAGE",
              `Invalid report --format "${parsed.format}". Expected html|md|txt|csv|json|xml.`
            );
          }
          reportFormat = parsed.format;
        }
        outcome = await runReportCommand(
          {
            left: parsed.positionals[0],
            right: parsed.positionals[1],
            format: reportFormat,
            arrayMatch: parsed.arrayMatch,
            arrayKey: parsed.arrayKey,
            ignoreKeys: parsed.ignoreKeys,
            tolerance: parsed.tolerance,
            include: parsed.include,
            context: parsed.context,
            output: parsed.output,
            view: parsed.view,
            rulesFile: parsed.rulesFile,
            baseRules: parsed.policyConfig?.rules,
            ignore: parsed.ignore,
            exclude: parsed.exclude,
            quick: parsed.quick,
            content: parsed.content,
            ignoreWhitespace: parsed.ignoreWhitespace,
            ignoreCase: parsed.ignoreCase,
            ignoreBlankLines: parsed.ignoreBlankLines,
            ignoreComments: parsed.ignoreComments,
            recursive: parsed.recursive,
          },
          runtime
        );
        break;
      }

      case "rules": {
        if (parsed.subcommand !== "validate") {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            `Unknown rules subcommand "${parsed.subcommand ?? ""}". Expected "validate".`
          );
        }
        outcome = await runRulesValidateCommand(parsed.positionals[0], runtime);
        break;
      }

      case "validate": {
        if (parsed.positionals.length < 1) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft validate <recipe-file> [--json]"
          );
        }
        outcome = await runValidateRecipeCommand(parsed.positionals[0], runtime);
        break;
      }

      case "integrate": {
        outcome = runIntegrateCommand(parsed.positionals[0], parsed.bin);
        break;
      }

      case "run": {
        if (parsed.positionals.length < 1) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft run <recipe-file> [--dry-run] [--yes] [--json] [--set key=value] [--list-steps]"
          );
        }
        outcome = await runRecipeCommand(
          {
            recipeFile: parsed.positionals[0],
            dryRun: parsed.dryRun,
            yes: parsed.yes,
            trust: parsed.trust,
            listSteps: parsed.listSteps,
            setVars: parsed.setVars,
          },
          runtime
        );
        break;
      }

      case "script": {
        if (parsed.positionals.length < 1) {
          throw new CliError(
            ExitCode.USAGE,
            "ERR_USAGE",
            "Usage: twincraft script <script-file> [args...] [--stop-on-error]"
          );
        }
        outcome = await runScriptCommand(
          {
            scriptFile: parsed.positionals[0],
            params: parsed.positionals.slice(1),
            stopOnError: parsed.stopOnError,
          },
          runtime,
          (lineArgv) => runCli(lineArgv, { streams, externalSignal: abortCtrl.signal })
        );
        break;
      }

      default:
        throw new CliError(
          ExitCode.USAGE,
          "ERR_UNKNOWN_COMMAND",
          `Unknown command "${parsed.command}". Run \`twincraft --help\` for available commands.`
        );
    }

    if (parsed.json) {
      const envelope: CliJsonEnvelope = {
        cliVersion: CLI_VERSION,
        command: commandName,
        ok: outcome.exitCode === ExitCode.OK,
        exitCode: outcome.exitCode,
        summary: outcome.summary,
        result: outcome.result,
        warnings: outcome.warnings,
        ...(outcome.truncated ? { truncated: true } : {}),
        durationMs: Math.max(0, Date.now() - startedAt),
      };
      output.writeJson(envelope);
    } else if (outcome.rawStdout !== undefined) {
      output.writeRawStdout(outcome.rawStdout);
    }

    return outcome.exitCode;
  } catch (err) {
    const cliErr = abortCtrl.signal.aborted
      ? mapErrorToCliError(abortCtrl.signal.reason ?? err)
      : mapErrorToCliError(err);
    const structured = formatStructuredError(cliErr, parsed.verbose);
    if (parsed.json) {
      output.writeJson({
        cliVersion: CLI_VERSION,
        command: commandName,
        ok: false,
        exitCode: cliErr.exitCode,
        summary: { errors: 1 },
        result: {},
        warnings: [],
        error: structured,
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } else {
      output.writeErrorText(structured);
    }
    return cliErr.exitCode;
  } finally {
    if (timeoutTimer !== null) clearTimeout(timeoutTimer);
    options?.externalSignal?.removeEventListener("abort", onExternalAbort);
    if (installSignals) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    runtime.jobManager.dispose();
  }
}

export { ExitCode, type ExitCodeValue };
