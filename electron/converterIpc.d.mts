export interface ExternalConverterSpec {
  id: string;
  command: string;
  args: string[];
  timeoutMs: number;
  inputEncoding?: string;
  outputEncoding?: string;
}

export interface ExternalConverterRequest {
  converter: ExternalConverterSpec;
  inputBytes: Uint8Array;
  inputName: string;
  tempBaseDir?: string;
}

export interface ExternalConverterResponse {
  ok: boolean;
  text?: string;
  exitCode?: number | null;
  stderr?: string;
  timedOut?: boolean;
  error?: string;
}

export function substituteConverterArgs(
  args: readonly string[],
  vars: { source: string; tempDir: string; output: string }
): string[];

export function runExternalConverterProcess(
  req: ExternalConverterRequest
): Promise<ExternalConverterResponse>;
