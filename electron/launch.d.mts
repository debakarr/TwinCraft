export const MAX_LAUNCH_INPUTS: number;
export const PROTOCOL: string;

export interface LaunchOptions {
  view?: string;
  formatId?: string;
  readOnly?: boolean;
}

export interface LaunchPayload extends LaunchOptions {
  source: "argv" | "open-file" | "url" | "drop";
  inputs: Array<{ rootId: string; name: string; kind: "file" | "dir" }>;
  sessionId?: string;
  /** Present (possibly empty) for `twincraft://help` links. */
  helpTopic?: string;
  helpView?: string;
  errors: string[];
}

export function parseLaunchArgv(
  argv: readonly string[],
  opts?: { defaultApp?: boolean }
): { paths: string[]; urls: string[]; options: LaunchOptions; errors: string[] };

export type ParsedTwinCraftUrl =
  | { ok: true; action: "open" | "compare"; paths: string[]; options: LaunchOptions }
  | { ok: true; action: "session"; sessionId: string }
  | { ok: true; action: "help"; topic?: string; view?: string }
  | { ok: false; error: string };

export function parseTwinCraftUrl(raw: string): ParsedTwinCraftUrl;
export function toAbsolutePath(raw: string, cwd: string): string | null;

export function buildLaunchPayload(args: {
  source: LaunchPayload["source"];
  paths?: readonly string[];
  urls?: readonly string[];
  options?: LaunchOptions;
  cwd: string;
  registerRoot: (
    absPath: string,
    kind?: "file" | "dir",
    opts?: { readOnly?: boolean }
  ) => Promise<{ rootId: string; name: string; kind: "file" | "dir" }>;
  errors?: readonly string[];
}): Promise<LaunchPayload | null>;
