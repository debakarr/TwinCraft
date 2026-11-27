import type { CliRuntime } from "../context";
import { CliError, ExitCode, type ExitCodeValue } from "../exit";
import { readAndValidateRulesFile } from "../rulesConfig";

export interface RulesCommandResult {
  exitCode: ExitCodeValue;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
}

export async function runRulesValidateCommand(
  filePath: string | undefined,
  runtime: CliRuntime
): Promise<RulesCommandResult> {
  if (!filePath) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "Missing required <file> for `rules validate`.");
  }

  const outcome = await readAndValidateRulesFile(filePath);
  if (!outcome.valid) {
    throw new CliError(
      ExitCode.PARSE_ERROR,
      "ERR_INVALID_RULE",
      `Rules validation failed: ${outcome.errors.join("; ")}`,
      { path: filePath }
    );
  }

  const summary = {
    valid: true,
    replacements: outcome.rules.replacements.length,
    lineFilters: outcome.rules.lineFilters.length,
    errors: 0,
  };

  if (!runtime.json && !runtime.quiet) {
    runtime.output.info(
      runtime.output.color.green(`Valid rules file: ${filePath}`) +
        ` (whitespace=${outcome.rules.whitespace}, case=${outcome.rules.case}, replacements=${outcome.rules.replacements.length}, lineFilters=${outcome.rules.lineFilters.length})`
    );
  }

  return {
    exitCode: ExitCode.OK,
    summary,
    result: {
      file: filePath,
      valid: true,
      rules: outcome.rules,
      errors: outcome.errors,
    },
    warnings: outcome.warnings,
  };
}
