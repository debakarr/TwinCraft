/**
 * External converter argument substitution and renderer bridge (issue #17).
 *
 * Security: arguments are substituted as discrete argv elements — file paths
 * are never interpolated into a shell command string (`shell: false` in Electron).
 */
import type {
  ExternalConverter,
  ExternalConverterRunResult,
} from "./types";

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

/** True when running in Electron with the external converter IPC bridge exposed. */
export function isExternalConverterAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.bcDesktop?.convert?.run === "function"
  );
}

/** Invoke a configured external converter via Electron main-process IPC (`shell: false`). */
export async function runExternalConverter(
  converter: ExternalConverter,
  inputBytes: Uint8Array,
  inputName: string
): Promise<ExternalConverterRunResult> {
  if (!isExternalConverterAvailable()) {
    return {
      ok: false,
      error: "External converters are only available in the Electron desktop app.",
    };
  }
  return window.bcDesktop!.convert!.run({
    converter,
    inputBytes,
    inputName,
  });
}
