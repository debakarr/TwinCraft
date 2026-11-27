import { DefaultProviderRegistry } from "@/lib/fs/registry";
import type { ProviderRegistry } from "@/lib/fs/types";
import { registerArchiveProviders } from "@/lib/fs/archive";
import { NodeFsProvider } from "@/lib/fs/nodeProvider";
import { JobManager } from "@/lib/jobs/manager";
import { registerSnapshotProvider } from "@/lib/snapshot/provider";
import type { FailOnCondition } from "./exit";
import type { CliOutputWriter } from "./output";

export interface CliRuntime {
  registry: ProviderRegistry;
  nodeProvider: NodeFsProvider;
  jobManager: JobManager;
  signal: AbortSignal;
  output: CliOutputWriter;
  maxEntries: number;
  timeoutMs?: number;
  failOn?: FailOnCondition;
  verbose: boolean;
  quiet: boolean;
  json: boolean;
}

export function createCliRuntime(opts: {
  signal: AbortSignal;
  output: CliOutputWriter;
  maxEntries: number;
  timeoutMs?: number;
  failOn?: FailOnCondition;
  verbose: boolean;
  quiet: boolean;
  json: boolean;
}): CliRuntime {
  const registry = new DefaultProviderRegistry();
  const nodeProvider = new NodeFsProvider();
  registry.register(nodeProvider);
  registerArchiveProviders(registry);
  registerSnapshotProvider(registry);

  const jobManager = new JobManager({ forceInline: true });

  return {
    registry,
    nodeProvider,
    jobManager,
    signal: opts.signal,
    output: opts.output,
    maxEntries: opts.maxEntries,
    timeoutMs: opts.timeoutMs,
    failOn: opts.failOn,
    verbose: opts.verbose,
    quiet: opts.quiet,
    json: opts.json,
  };
}
