# TwinCraft Automation Recipes

Declarative, versioned JSON/YAML pipelines (`version: 1`) that chain TwinCraft comparisons, filters, safe folder operations, sync plans, merges, snapshots, patches, and reports without arbitrary shell or code execution.

## CLI Usage

```sh
# Validate recipe schema, step DAG, and expressions (exit 0 valid, 6 invalid)
twincraft validate recipe.json [--json]

# Simulate without touching disk
twincraft run recipe.json --dry-run [--json]

# Print resolved step plan without running
twincraft run recipe.json --list-steps

# Execute mutating steps in non-interactive mode
twincraft run recipe.json --yes --json --set env=prod --set run.date=2026-05-01
```

## Structure compare (JSON, YAML and TOML)

```sh
# List data changes by key path; exit 0 equal, 1 different, 6 parse error
twincraft compare old.json new.yaml --view structure
twincraft compare a.json b.json --view structure --array-match key --array-key id \
  --ignore-key updatedAt --tolerance 0.001 --json

# Folder compare: JSON/YAML/TOML files are equal when their data matches
twincraft compare ./config-a ./config-b --quick structure

# Report of structural changes (txt, md, html, csv, json, xml)
twincraft report a.json b.json --view structure -o changes.html
```

`--array-match` is `index` (default), `unordered`, or `key`. In recipes, a compare step accepts `content: "structure"`.

## Duplicate files in folder compare

```sh
# Also list files whose content appears on both sides at different paths
# (moved, renamed or copied). JSON output gets a "duplicates" array.
twincraft compare ./release-1 ./release-2 --duplicates
```

## Command scripts

For quick chains of CLI commands, a script file is simpler than a recipe. It holds one command per line and runs them in order. Unlike recipes, scripts have no safety model of their own: each line is a normal CLI call, so the usual flags (`--yes`, `--dry-run`, `--fail-on`) apply to it.

```text
# nightly.txt
compare "%1" "%2" --fail-on=different --quiet
report "%1" "%2" --format html &
  --output "${REPORT_DIR}/diff.html"
```

```sh
twincraft script nightly.txt left/ right/ --stop-on-error
twincraft @nightly.txt left/ right/        # same thing
```

- `#` starts a comment. A trailing ` &` continues the command on the next line.
- `%1` to `%9` are the arguments after the script path (`%%` is a literal `%`). `${NAME}` is an environment variable. A missing parameter or variable is a usage error (exit `2`).
- Quotes group words. Backslashes are literal, so Windows paths work.
- The script exits with the highest exit code of its commands, so one difference gives `1` and any failure gives its own code. Without `--stop-on-error` it keeps going after a failure; with it, it stops at the first code above `1`.
- A script that cannot be read exits `5`. Scripts cannot run other scripts.

## Safety Model

- **No shell or `eval`:** Only declarative actions (`compare`, `filter`, `copy`, `move`, `delete`, `sync`, `merge`, `snapshot`, `patch`, `report`) are permitted. `exec`, `shell`, `script`, `eval`, and `plugin` actions are rejected at validation time.
- **Two-key destructive confirmations:** Mutating/destructive steps require explicit confirmation flags in the recipe (`confirmMove`, `confirmOverwrite`, `confirmDelete`, `confirmPermanent`, `confirmSync`, `confirmPatch`) **and** runtime confirmation (`--yes` in CLI or explicit confirmation in UI). `sync` defaults to plan-only (`execute: false`). `delete` defaults to reversible trash (`toTrash: true`).
- **Path confinement:** Relative paths resolve against the recipe file's directory and cannot escape (`..`) unless `allowOutsideRoot: true`. All filesystem mutations execute through the `#20` operation layer (lock guard, root confinement, atomic staging, undo journal).
- **Allowlisted env & redacted logs:** Environment variables are only accessible via `env.<NAME>` when listed in `envAllowlist`. Secret-like env values are redacted from logs and errors.
- **Concurrent run lock:** Live CLI runs create `.twincraft/run.lock` with TTL expiry to prevent concurrent runs on the same root.

## Exit Codes

- `0` OK
- `1` Differences or drift found (`--fail-on different`)
- `2` Usage error or missing `--yes` confirmation
- `3` Merge/sync conflict or rejected patch hunk
- `4` Cancelled (`SIGINT`, `SIGTERM`, `--timeout`)
- `5` I/O, permission, path escape, or active run lock error
- `6` Parse, schema, cycle, or expression validation error

## OS Scheduler Examples

### macOS (`launchd`)

Save to `~/Library/LaunchAgents/com.twincraft.nightly-sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.twincraft.nightly-sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/twincraft</string>
    <string>run</string>
    <string>/Users/alice/recipes/nightly-docs.json</string>
    <string>--yes</string>
    <string>--json</string>
  </array>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key><integer>2</integer>
    <key>Minute</key><integer>0</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>/tmp/twincraft-nightly.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/twincraft-nightly.err</string>
</dict>
</plist>
```

### Linux (`systemd` timer)

`~/.config/systemd/user/twincraft-nightly.service`:

```ini
[Unit]
Description=TwinCraft nightly docs recipe

[Service]
Type=oneshot
ExecStart=/usr/local/bin/twincraft run /home/alice/recipes/nightly-docs.json --yes --json
```

`~/.config/systemd/user/twincraft-nightly.timer`:

```ini
[Unit]
Description=Run TwinCraft nightly docs recipe at 02:00

[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

### Windows Task Scheduler

```powershell
$action = New-ScheduledTaskAction -Execute "twincraft.exe" -Argument "run C:\recipes\nightly-docs.json --yes --json"
$trigger = New-ScheduledTaskTrigger -Daily -At 2:00AM
Register-ScheduledTask -TaskName "TwinCraftNightlyDocs" -Action $action -Trigger $trigger
```
