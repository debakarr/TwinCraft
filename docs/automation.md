# Diverge Automation Recipes

Declarative, versioned JSON/YAML pipelines (`version: 1`) that chain Diverge comparisons, filters, safe folder operations, sync plans, merges, snapshots, patches, and reports without arbitrary shell or code execution.

## CLI Usage

```sh
# Validate recipe schema, step DAG, and expressions (exit 0 valid, 6 invalid)
diverge validate recipe.json [--json]

# Simulate without touching disk
diverge run recipe.json --dry-run [--json]

# Print resolved step plan without running
diverge run recipe.json --list-steps

# Execute mutating steps in non-interactive mode
diverge run recipe.json --yes --json --set env=prod --set run.date=2026-05-01
```

## Safety Model

- **No shell or `eval`:** Only declarative actions (`compare`, `filter`, `copy`, `move`, `delete`, `sync`, `merge`, `snapshot`, `patch`, `report`) are permitted. `exec`, `shell`, `script`, `eval`, and `plugin` actions are rejected at validation time.
- **Two-key destructive confirmations:** Mutating/destructive steps require explicit confirmation flags in the recipe (`confirmMove`, `confirmOverwrite`, `confirmDelete`, `confirmPermanent`, `confirmSync`, `confirmPatch`) **and** runtime confirmation (`--yes` in CLI or explicit confirmation in UI). `sync` defaults to plan-only (`execute: false`). `delete` defaults to reversible trash (`toTrash: true`).
- **Path confinement:** Relative paths resolve against the recipe file's directory and cannot escape (`..`) unless `allowOutsideRoot: true`. All filesystem mutations execute through the `#20` operation layer (lock guard, root confinement, atomic staging, undo journal).
- **Allowlisted env & redacted logs:** Environment variables are only accessible via `env.<NAME>` when listed in `envAllowlist`. Secret-like env values are redacted from logs and errors.
- **Concurrent run lock:** Live CLI runs create `.diverge/run.lock` with TTL expiry to prevent concurrent runs on the same root.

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

Save to `~/Library/LaunchAgents/com.diverge.nightly-sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.diverge.nightly-sync</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/diverge</string>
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
  <string>/tmp/diverge-nightly.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/diverge-nightly.err</string>
</dict>
</plist>
```

### Linux (`systemd` timer)

`~/.config/systemd/user/diverge-nightly.service`:

```ini
[Unit]
Description=Diverge nightly docs recipe

[Service]
Type=oneshot
ExecStart=/usr/local/bin/diverge run /home/alice/recipes/nightly-docs.json --yes --json
```

`~/.config/systemd/user/diverge-nightly.timer`:

```ini
[Unit]
Description=Run Diverge nightly docs recipe at 02:00

[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

### Windows Task Scheduler

```powershell
$action = New-ScheduledTaskAction -Execute "diverge.exe" -Argument "run C:\recipes\nightly-docs.json --yes --json"
$trigger = New-ScheduledTaskTrigger -Daily -At 2:00AM
Register-ScheduledTask -TaskName "DivergeNightlyDocs" -Action $action -Trigger $trigger
```
