#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const earlyAbort = new AbortController();
let cliStarted = false;
const onEarlySignal = (sig) => {
  if (!cliStarted) {
    process.exit(4);
  }
  earlyAbort.abort(new Error(`Interrupted by ${sig}.`));
};
process.on("SIGINT", onEarlySignal);
process.on("SIGTERM", onEarlySignal);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const entryPath = path.resolve(__dirname, "../dist-cli/index.mjs");

if (!fs.existsSync(entryPath)) {
  process.stderr.write(
    "TwinCraft CLI build not found at dist-cli/index.mjs. Run `pnpm build:cli` first.\n"
  );
  process.exit(2);
}

const { runCli } = await import(pathToFileURL(entryPath).href);
cliStarted = true;
const code = await runCli(process.argv.slice(2), {
  installSignalHandlers: true,
  externalSignal: earlyAbort.signal,
});
process.off("SIGINT", onEarlySignal);
process.off("SIGTERM", onEarlySignal);
process.exitCode = code;
