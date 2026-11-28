import { CliError, ExitCode } from "../exit";

/**
 * `twincraft integrate <target>` prints config for other tools. It never writes
 * outside stdout: you redirect or paste it yourself, so nothing is installed
 * silently.
 */
export const INTEGRATION_TARGETS = ["git", "nautilus", "dolphin", "thunar"] as const;
export type IntegrationTarget = (typeof INTEGRATION_TARGETS)[number];

export interface IntegrationFile {
  /** Where the content belongs. */
  path: string;
  /** True for files that must be executable (`chmod +x`). */
  executable?: boolean;
  content: string;
}

export function isIntegrationTarget(value: string): value is IntegrationTarget {
  return (INTEGRATION_TARGETS as readonly string[]).includes(value);
}

/** Quote for a POSIX shell: safe for any path. */
function sh(value: string): string {
  return /^[A-Za-z0-9_./:@%+=-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

function xml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const STATE_DIR = '"${XDG_STATE_HOME:-$HOME/.local/state}/twincraft"';

function nautilus(bin: string): IntegrationFile[] {
  return [
    {
      path: "~/.local/share/nautilus/scripts/TwinCraft - Select as left",
      executable: true,
      content: `#!/bin/sh
# Remember the selected item as the left side of the next comparison.
dir=${STATE_DIR}
mkdir -p "$dir" && printf '%s\\n' "$1" > "$dir/left"
`,
    },
    {
      path: "~/.local/share/nautilus/scripts/TwinCraft - Compare",
      executable: true,
      content: `#!/bin/sh
# Two items selected: compare them. One item selected: compare it with the saved left side.
if [ "$#" -ge 2 ]; then exec ${sh(bin)} "$1" "$2"; fi
state=${STATE_DIR}/left
[ -r "$state" ] || { echo "Select a left item first." >&2; exit 1; }
exec ${sh(bin)} "$(cat "$state")" "$1"
`,
    },
  ];
}

function dolphin(bin: string): IntegrationFile[] {
  return [
    {
      path: "~/.local/share/kio/servicemenus/twincraft.desktop",
      content: `[Desktop Entry]
Type=Service
MimeType=application/octet-stream;inode/directory;text/plain;
Actions=compare;
X-KDE-Submenu=TwinCraft

[Desktop Action compare]
Name=Compare selected items
Icon=twincraft
Exec=${bin.replace(/%/g, "%%")} %F
`,
    },
  ];
}

function thunar(bin: string): IntegrationFile[] {
  return [
    {
      path: "~/.config/Thunar/uca.xml (add inside <actions>)",
      content: `<action>
  <icon>twincraft</icon>
  <name>Compare with TwinCraft</name>
  <unique-id>twincraft-compare</unique-id>
  <command>${xml(bin)} %F</command>
  <description>Compare the two selected files or folders</description>
  <patterns>*</patterns>
  <directories/>
  <audio-files/>
  <image-files/>
  <other-files/>
  <text-files/>
  <video-files/>
</action>
`,
    },
  ];
}

function git(bin: string): IntegrationFile[] {
  const b = sh(bin);
  return [
    {
      path: "~/.gitconfig (or run `git config --global` for each line)",
      content: `[merge]
\ttool = twincraft
[mergetool "twincraft"]
\t# Headless auto-merge: exits 0 when it merges cleanly, 3 and writes conflict markers otherwise.
\tcmd = ${b} merge "$LOCAL" "$BASE" "$REMOTE" --output "$MERGED" --force --no-backup
\ttrustExitCode = true
[diff]
\ttool = twincraft
[difftool "twincraft"]
\t# Prints a text diff report to the terminal.
\tcmd = ${b} report "$LOCAL" "$REMOTE" --format txt
\tprompt = false
`,
    },
  ];
}

export function renderIntegration(target: IntegrationTarget, bin = "twincraft"): IntegrationFile[] {
  switch (target) {
    case "git":
      return git(bin);
    case "nautilus":
      return nautilus(bin);
    case "dolphin":
      return dolphin(bin);
    case "thunar":
      return thunar(bin);
  }
}

export function runIntegrateCommand(target: string | undefined, bin: string | undefined): {
  exitCode: 0;
  summary: Record<string, number | string | boolean>;
  result: Record<string, unknown>;
  warnings: string[];
  rawStdout?: string;
} {
  if (!target || !isIntegrationTarget(target)) {
    throw new CliError(
      ExitCode.USAGE,
      "ERR_USAGE",
      `Usage: twincraft integrate <${INTEGRATION_TARGETS.join("|")}> [--bin <path>]`
    );
  }
  if (bin !== undefined && /[\u0000-\u001f]/.test(bin)) {
    throw new CliError(ExitCode.USAGE, "ERR_USAGE", "--bin contains control characters.");
  }
  const files = renderIntegration(target, bin);
  const text = files
    .map((f) => `# ${f.path}${f.executable ? " (chmod +x)" : ""}\n${f.content}`)
    .join("\n");
  return {
    exitCode: 0,
    summary: { target, files: files.length },
    result: { target, files },
    warnings: [],
    rawStdout: text,
  };
}
