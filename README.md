<p align="center">
  <img src="public/twincraft.svg" alt="TwinCraft" width="128" height="128">
</p>

<h1 align="center">TwinCraft</h1>

<p align="center">
  <b>Put two versions side by side. Craft the merge.</b><br>
  Compare and merge files, folders, tables, pictures and archives — in the browser or as a native desktop app.
</p>

<p align="center">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="React 19" src="https://img.shields.io/badge/React-19-149eca?style=flat-square&logo=react&logoColor=white">
  <img alt="Electron" src="https://img.shields.io/badge/Desktop-Electron-47848f?style=flat-square&logo=electron&logoColor=white">
  <img alt="Platforms" src="https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows%20%7C%20Web-555?style=flat-square">
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-green?style=flat-square">
</p>

<p align="center">
  <a href="#features">Features</a> ·
  <a href="#get-started">Get started</a> ·
  <a href="#built-for-automation">CLI</a> ·
  <a href="#downloads">Downloads</a> ·
  <a href="#documentation">Documentation</a> ·
  <a href="https://debakarr.github.io/TwinCraft/">Website</a>
</p>

<p align="center">
  <img src="docs/images/text-compare-light.png" alt="TwinCraft comparing two text files side by side with word-level highlights" width="100%">
</p>

<table>
<tr>
<td width="25%" valign="top">

### One engine
One TypeScript implementation per operation, shared by every view, the CLI and automation. The same inputs always give the same verdict.

</td>
<td width="25%" valign="top">

### Truthful
TwinCraft never claims a comparison or an operation happened when it did not. It shows the method, the error and what was skipped.

</td>
<td width="25%" valign="top">

### Safe by default
No silent overwrites, no deletes without confirmation, and sync never clobbers a newer file backwards.

</td>
<td width="25%" valign="top">

### Keyboard and screen-reader ready
Every core workflow works without a mouse. See the [accessibility notes](docs/ACCESSIBILITY.md).

</td>
</tr>
</table>

## Features

<table>
<tr>
<td width="50%" valign="top">

### Text compare
<img src="docs/images/text-compare-light.png" alt="Side-by-side text compare" width="100%">
<br><sub>Aligned panes, word-level highlights, per-line copy arrows, synchronized scrolling, ignore rules for whitespace, case and blank lines.</sub>

</td>
<td width="50%" valign="top">

### Folder compare
<img src="docs/images/folder-compare-light.png" alt="Folder compare with status gutter" width="100%">
<br><sub>Streamed byte, CRC-32 and rules-based comparison with rolled-up folder statuses, filters, and a virtualized tree that stays fast on large trees.</sub>

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Three-way merge
<img src="docs/images/three-way-merge-light.png" alt="Three-way merge with review queue" width="100%">
<br><sub>Real diff3 with a review queue: one-sided edits auto-resolve, conflicts are listed, and the editable output pane shows the result as you decide.</sub>

</td>
<td width="50%" valign="top">

### Dark and high-contrast themes
<img src="docs/images/text-compare-dark.png" alt="Text compare in the dark theme" width="100%">
<br><sub>Light, dark, system and high-contrast themes, a command palette, saved sessions, tabs and workspaces.</sub>

</td>
</tr>
</table>

## Everything in the box

<table>
<tr>
<td width="33%" valign="top">

#### Views
Folder, text, three-way merge, hex, table (CSV, TSV, XLSX), picture, patch, and archive compare, each chosen automatically from the file format. JSON and YAML also get a structure compare that lists changes by key path and ignores formatting and key order.

</td>
<td width="33%" valign="top">

#### Folder tools
Sync with presets, folder merge, snapshots you can verify later, criteria and column rules, and name, size and date filters.

</td>
<td width="33%" valign="top">

#### Rules and formats
One rules model shared by scans, text diffs, reports and merges, plus a file-format manager to map extensions to views.

</td>
</tr>
<tr>
<td width="33%" valign="top">

#### Reports and recipes
HTML reports from any comparison, and recipes that chain compare, merge, sync and report steps for repeatable runs.

</td>
<td width="33%" valign="top">

#### Desktop
Native menus, drag and drop, `twincraft://` links, and an Electron shell with context isolation, a sandbox and a strict CSP.

</td>
<td width="33%" valign="top">

#### Localized
English and German, with locale-aware dates, numbers and sizes. Message catalogs live in `src/locales`.

</td>
</tr>
</table>

New here? The home screen has a **Try a sample** button that opens a ready-made comparison, and **Help** has a topic for every view.

<p align="center">
  <img src="docs/images/home-light.png" alt="TwinCraft home screen" width="80%">
</p>

## Built for automation

The same engine ships as a headless Node 22+ CLI.

```bash
pnpm build:cli

twincraft compare left/ right/ --json --fail-on=different
twincraft merge left.txt base.txt right.txt --output merged.txt
twincraft sync left/ right/ --mode mirror-right --dry-run
twincraft patch changes.patch --root ./project
twincraft snapshot create ./dist --output baseline.twincraft-snap
twincraft snapshot verify baseline.twincraft-snap --root ./dist
twincraft report left/ right/ --format html --output report.html
twincraft @nightly.txt left/ right/      # run a command script
```

| Exit code | Meaning |
|-----------|---------|
| `0` | Success, no differences (or none selected by `--fail-on`) |
| `1` | Differences or snapshot drift found |
| `2` | Invalid arguments |
| `3` | Unresolved conflicts or rejected patch hunks |
| `4` | Cancelled by signal or `--timeout` |
| `5` | Filesystem or permission error |
| `6` | Malformed rules, patch or snapshot file |

Run `twincraft --help` for every option, and see [docs/automation.md](docs/automation.md) for recipes and command scripts.

## Under the hood

- **Pure engines.** Diff, merge, rules and sync are pure functions over data, tested without a DOM.
- **Workers.** Heavy comparisons run in a worker with progress and cancellation.
- **Virtualized everything.** Text, folders, tables and hex only render what is on screen.
- **Provider-based I/O.** Local files, archives, snapshots and browser handles share one filesystem contract.
- **Stack.** React 19, TypeScript, Vite, Tailwind CSS 4, Zustand, Electron, Vitest and Playwright.

## Get started

Requires Node 22+. pnpm is pinned through `packageManager`; run `corepack enable` once.

```bash
pnpm install
pnpm dev          # http://localhost:1420
```

Run the desktop shell against the dev server:

```bash
pnpm dev:electron
```

Quality gates:

```bash
pnpm typecheck    # renderer + Electron main
pnpm lint
pnpm test:unit    # Vitest
pnpm test:e2e     # Playwright
pnpm build        # typecheck + web + CLI bundles
```

`make help` lists the same tasks as `make` targets.

> [!NOTE]
> Folder picking works in every modern browser. Writing back to disk (copy, sync, save in place) needs a Chromium-based browser or the desktop app; other browsers fall back to downloads.

## Downloads

Prebuilt Linux packages (`AppImage` and `deb`, x64 and arm64) are attached to each [release](../../releases).

To build a native package for your own OS:

```bash
pnpm dist:linux   # AppImage + deb
pnpm dist:mac     # dmg + zip (unsigned unless you set CSC_LINK / APPLE_ID)
```

On macOS, if Gatekeeper blocks an unsigned build, run `xattr -cr /path/to/TwinCraft.app` or right-click and choose Open.

## Security and privacy

- Everything runs locally. Nothing is uploaded.
- Electron uses context isolation, a sandbox, no Node in the renderer, a strict Content-Security-Policy in production builds, and locked navigation.
- In the browser, picked files are cached in IndexedDB so a reload restores your session. Only the open comparison, its back stack and the 20 most recent sessions are kept, and items over 512 MB are never cached.

## Documentation

The [documentation site](https://debakarr.github.io/TwinCraft/) has the guides and references below, and you can try the app in your browser from it.

- [Accessibility](docs/ACCESSIBILITY.md): what is built, how it is tested, known gaps, and a screen-reader checklist
- [Automation](docs/automation.md): recipes and headless workflows
- [Localization](docs/i18n.md): locales, catalogs and formatting
- [OS integration](docs/OS-INTEGRATION.md): protocol handler, menus, git difftool and mergetool, file-manager menus, VS Code
- In-app Help: topics for every view (open the command palette and search for Help)

## License

[MIT](LICENSE) © 2026 Debakar Roy
