/**
 * External converter argument substitution (issue #17).
 *
 * The renderer must NOT be able to ask the main process to spawn an arbitrary
 * command, so no IPC for `electron/converterIpc.mjs` is registered. Wire it only
 * with a trusted, main-process-side converter allowlist (see #38).
 *
 * Security: arguments are substituted as discrete argv elements — file paths
 * are never interpolated into a shell command string (`shell: false` in Electron).
 */
/** Substitute `%s` (source), `%t` (temp dir), `%o` (output) tokens inside an argv array. */
export function buildConverterArgs(
  args: readonly string[],
  vars: { source: string; tempDir: string; output: string }
): string[] {
  return args.map((arg) =>
    arg
      .replaceAll("%s", vars.source)
      .replaceAll("%t", vars.tempDir)
      .replaceAll("%o", vars.output)
  );
}
