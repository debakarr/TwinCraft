# Diverge

**See exactly where your files diverge.**

A modern cross-platform file and folder comparison & three-way merge tool, built as a web-first app with a single TypeScript comparison engine — shipped in the browser and as native desktop apps via Electron.

> Formerly `beyond-compare-clone`. Renamed to **Diverge** (v1.2.0) — a diff tool that shows you precisely where two files, folders, or branches diverge, and helps you merge them back.

![Diverge icon](public/diverge.svg)

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 19 + TypeScript |
| Build | Vite 8 |
| Styling | Tailwind CSS 4 |
| State | Zustand 5 (persisted) |
| Diff engine | jsdiff (`diff` v9) + custom diff3 merge |
| Desktop | Electron 43 + electron-builder 26 |
| Testing | Vitest (engine unit tests) + Playwright (UI) |

## Features

### Comparison Types (3 — done properly)

1. **Folder Compare** — dual-pane (left/right trees with a center status gutter, synced scrolling, cross-pane selection hover), recursive tree with streamed byte-for-byte/CRC-32/rules/version comparison, rolled-up folder statuses, `depth × 20px` indented virtualized tree, collapsed by default (Expand All / Collapse All, double-click a folder to expand/collapse), composable display filters (`all`, `differences`, `differences-no-orphans`, `same`, `orphans`, `left-only`, `right-only`, `newer`, `left-newer`, `right-newer`, `errors`, `links`, `ignored`, `selected`, `custom` expressions) with status group chips, structured file/folder name masks (`*`, `**`, `?`, `./`, `.../`, trailing `/`, `!` negation) and workspace filter presets, date/size/extension/attribute metadata filters, suppressed-item display (dimmed/teal, non-operable by default), `Tree` / `Files only` / `Flatten` display modes (unique basename pairing, ambiguous collision grouping with explicit path-suffix pairing), manual & mask-based alignment overrides (`*.js` ↔ `*.ts` or explicit paths), hidden-file and **.gitignore** support, right-click **Exclude**, customizable sortable columns, copy/delete with confirmation, and mirror sync; **Refresh** re-reads both folders from disk; double-click a file opens Text Compare and **Back (← / Alt+←)** returns to the folder view with filter, expansion and results restored instantly
2. **Text Compare** — aligned side-by-side view with a center gutter carrying per-line copy arrows (→/←), word-level inline highlighting, synchronized scrolling, diff navigation (Alt+↑/↓), ignore whitespace/case/blank-lines options, block/line copy-to-side, whole-file transfer arrows in the top bar, save back to disk (per-side unsaved markers; recompare/navigation asks before discarding edits)
3. **Text Merge** — true three-way diff3 with full merge review workflow (`src/lib/merge/`): auto-resolves one-sided edits and identical changes with distinguishable Auto badges, detects conflicts (including insert/insert and modify/delete), virtualized conflict/segment queue with filters, search, multi-select, bulk preview/confirmation, and keyboard navigation (`Alt+↑/↓/←/→/B/Shift+B`, `Space`, `Enter`), four-pane/three-pane/focus-output/review-card presets, collapsible unchanged segments with configurable context, explicit-order Take Both menu, editable output with syntax highlighting and unified undo/redo, guarded saving (Save, Save As, Save a Copy, encoding/line-ending selection, backups, stale-file detection, explicit Save with conflict markers), and Markdown/HTML/CSV/JSON merge reports with SHA-256 hashes
4. **Patch View** — pure-TypeScript unified diff & `git diff` parser and apply engine (`src/lib/patch/`), side-by-side hunk rendering with collapsible context, interactive hunk apply/skip, dry-run preview against a target folder (side-by-side + unified diff), offset search, whitespace fuzz, reverse apply, already-applied detection, `.rej` export, path-traversal/symlink confinement, staleness checks, and transactional rollback on failure
5. **Archive Provider & Compare** — worker-safe ZIP/ZIP64, tar (ustar/GNU/PAX), tar.gz/tgz, and gzip filesystem providers (`src/lib/fs/archive/`) plugged into `fsRegistry` via compound `zip+...://...!/entry` paths, entry-by-entry Archive Compare with read-only lock badge and change summary, nested archives, streaming reads with bounded memory, zip-slip/bomb/symlink confinement guards, ZIP create/update, extract with cancel rollback, and per-format archive open settings

### Security & storage

- **Electron:** context isolation + sandbox, no Node in the renderer, a strict Content-Security-Policy in production builds, navigation locked to the app's own page, renderer permissions limited to file-system access, and a single-instance lock.
- **Browser storage:** picked files are cached in IndexedDB so a reload restores the session. Only the open comparison, its Back stack and the 20 most recent sessions are kept (older data is reclaimed at startup); items over 512 MB are never cached and must be re-picked after a reload.

### Platform notes

- **Folder picking & reading** works in all modern browsers (`showDirectoryPicker` on Chromium, `webkitdirectory` fallback elsewhere)
- **Writing** (copy/sync/save-through-handle) requires a Chromium-based browser; other browsers fall back to file downloads
- Dark/light/system/high-contrast themes, saved sessions, and schema-driven preferences persist via localStorage (`diverge.settings` with scoped global/view/session resolution, import/export preview, and automatic backup recovery; open via gear icon, `Cmd/Ctrl+,`, menu, or `diverge://settings?section=...`)

## Getting Started

```bash
pnpm install
pnpm dev          # http://localhost:1420
# or
make dev          # same, via Makefile
```

> Requires Node 22+. pnpm is pinned via `packageManager` in package.json — run `corepack enable` once and the right version is used automatically.

### All commands (pnpm ↔ make)

| Task | pnpm | make |
|------|------|------|
| Dev server | `pnpm dev` | `make dev` |
| Electron dev (needs dev server) | `pnpm dev:electron` | `make dev-electron` |
| Electron run built | `pnpm start` | `make start` |
| Build + run (no installer) | `pnpm build && pnpm start` | `make open` |
| Production build (web + CLI) | `pnpm build` | `make build` |
| Build CLI only | `pnpm build:cli` | — |
| Run CLI locally | `pnpm diverge -- --help` | — |
| Native package (current OS) | `pnpm dist` | `make dist` |
| Linux AppImage + deb | `pnpm dist:linux` | `make dist-linux` |
| macOS dmg + zip | `pnpm dist:mac` | `make dist-mac` |
| macOS build + open | — | `make dist-mac-open` |
| Regenerate icons | `pnpm icons` | `make icons` |
| Electron sanity probe | — | `make probe` |
| Typecheck | `pnpm typecheck` | `make typecheck` |
| Lint | `pnpm lint` | `make lint` |
| All tests | `pnpm test` | `make test` |
| Unit only | `pnpm test:unit` | `make test-unit` |
| e2e only | `pnpm test:e2e` | `make test-e2e` |
| Install | `pnpm install` | `make install` |
| Clean | — | `make clean` |
| Help | — | `make help` |

### Quality gates

```bash
pnpm typecheck    # tsc: renderer + Electron main
pnpm lint         # eslint
pnpm test:unit    # vitest — engine correctness (93 tests)
pnpm test:e2e     # playwright — UI flows (29 tests)
pnpm build        # typecheck + production build

# same via make:
make typecheck && make lint && make test-unit && make build
```

## Desktop (Electron) — Native Packages

The web build runs inside a secure Electron shell (`electron/main.mjs` + `preload.cjs`: `contextIsolation`, `sandbox`, native menu, draggable custom title bar with `hiddenInset` on macOS). The icon — a prism splitting a beam into the diff-status spectrum — is generated from scratch by a pure-Node PNG encoder (`pnpm icons` → `build/icon.png` 512/1024), no native image tooling required.

`electron-builder.yml` targets:
- **Linux** `AppImage` + `deb` (`x64` + `arm64`) — `Diverge-*.AppImage`, `diverge_*_amd64.deb`, maintainer `Diverge Contributors <diverge@example.com>`
- **macOS** `dmg` + `zip` (`x64` + `arm64`, `identity: null` for local unsigned builds; set `CSC_LINK`/`APPLE_ID` to sign) — `zip` is portable, no install needed

```bash
# Linux — produces release/Diverge-*.AppImage + release/diverge_*_amd64.deb
pnpm dist:linux          # or: make dist-linux

# macOS — produces release/Diverge-*.dmg + release/*.zip (requires hdiutil)
pnpm dist:mac            # or: make dist-mac

# macOS — build and open immediately (no install)
make dist-mac-open

# Any OS — run without installer (fastest)
make open

# Any OS — builds for current OS only
pnpm dist                # or: make dist
```

No-install on macOS: after `make dist-mac` unzip `release/Diverge-*.zip` → double-click `Diverge.app`. If Gatekeeper blocks the unsigned build: `xattr -cr "/path/Diverge.app"` or Right-click → Open. The `dmg` can also be run directly without dragging to `/Applications`.

Prebuilt Linux packages are attached to [Releases](https://github.com/debakarr/beyond-compare-clone/releases). macOS `dmg`/`zip` must be built on macOS (`make dist-mac` on a Mac).

## Headless CLI (`diverge`)

Build the standalone Node 22+ CLI (`dist-cli/index.mjs`, invoked via `./bin/diverge.mjs`):

```bash
pnpm build:cli
pnpm diverge -- --help
# or after npm/pnpm link / npx:
diverge compare left/ right/ --json
```

### Commands

```bash
diverge compare <left> <right> [options]
diverge merge <left> <base> <right> --output <path> [options]
diverge sync <left> <right> --mode <preset> [options]
diverge patch <patch-file> --root <dir> [options]
diverge snapshot create <root> --output <file> [options]
diverge snapshot verify <snapshot> --root <dir> [options]
diverge report <left> <right> --format html --output <file> [options]
diverge rules validate <file>
```

Common options: `--view`, `--format`, `--rules <file.json>`, `--ignore <pattern>`, `--exclude <pattern>`, `--json`, `--quiet`, `--verbose`, `--color <auto|always|never>`, `--fail-on <same|different|error|conflict>`, `--timeout <seconds>`, `--config <file>`, `--max-entries <n>` (default `100000`).

### Exit codes

| Code | Name | Meaning |
|------|------|---------|
| `0` | `OK` | Success and no differences (or differences not selected by `--fail-on`) |
| `1` | `DIFFERENT` | Differences or snapshot drift found (`--fail-on=different`) |
| `2` | `USAGE` | Invalid arguments or unknown command |
| `3` | `CONFLICT` | Unresolved merge/sync conflicts or rejected patch hunks |
| `4` | `CANCELLED` | Interrupted by `SIGINT`/`SIGTERM` or `--timeout` |
| `5` | `IO_ERROR` | Filesystem, permission, or symlink-confinement error |
| `6` | `PARSE_ERROR` | Malformed JSON, rules, patch, or snapshot file |
| `70` | `INTERNAL` | Unexpected internal error (stack trace only with `--verbose`) |

### CI examples

**Generic shell:**

```bash
pnpm build:cli
./bin/diverge.mjs compare expected/ actual/ --json --fail-on=different > diff-report.json
status=$?
if [ "$status" -eq 1 ]; then
  echo "Drift detected; inspect diff-report.json"
  exit 1
elif [ "$status" -ne 0 ]; then
  exit "$status"
fi
```

**GitHub Actions:**

```yaml
- name: Verify snapshot against build artifacts
  run: |
    npx diverge snapshot verify baseline.diverge-snap --root ./dist --crc32 --json > verify.json
  continue-on-error: false
```

## Architecture

```
src/
├── lib/                      # The single comparison engine
│   ├── textDiff.ts           # Line diff → aligned rows + word-level inline diffs
│   ├── merge3.ts             # Hunk-based diff3 three-way merge
│   ├── folderOps.ts          # Folder scan, streamed content compare, filters, FSAA mutations
│   ├── gitignore.ts          # .gitignore parser + matcher (node_modules/, *.log, **)
│   ├── platform.ts           # isMac() etc. (Electron preload or navigator)
│   ├── browserPicker.ts      # showDirectoryPicker / webkitdirectory pickers
│   ├── fileStore.ts          # In-memory session store for picked files/folders
│   └── api.ts                # Thin facade over the above (no dispatch layers)
├── views/
│   ├── Home.tsx              # Launcher grid + session history
│   ├── FolderCompareView.tsx # Tree with indent, filters, gitignore, exclude, Back
│   ├── TextCompareView.tsx
│   └── TextMergeView.tsx
├── components/               # Shell (Home + Back ←), ThemeToggle, pickers, icons
│   ├── ComparisonShell.tsx
│   └── ThemeToggle.tsx
├── stores/appStore.ts        # Zustand store (theme, sessions, routing + comparisonStack,
│                             #   folder UI state + result cache for instant Back)
└── types/index.ts            # Shared result/option types

electron/
├── main.mjs                  # Secure BrowserWindow, menu, file:// + VITE_DEV_SERVER_URL
└── preload.cjs               # Sandboxed contextBridge (bcDesktop)

public/diverge.svg            # Flat vector logo (header + favicon)
build/icon.png                # Generated prism icon (scripts/make-icons.mjs)
electron-builder.yml          # AppImage/deb + dmg/zip targets
scripts/make-icons.mjs        # Pure-Node PNG encoder (gradients, polygons, glow)
scripts/electron-probe.mjs    # Headless Electron sanity probe (make probe)

src/lib/__tests__/            # Engine unit tests (the bug class that killed v1)
tests/                        # Playwright UI tests with mocked FS Access API
```

## Design decisions

- **One engine.** The original project had parallel Rust and TypeScript implementations that diverged silently — same inputs produced different verdicts. There is now exactly one implementation per operation.
- **Engines are pure functions** over strings/maps, so they're unit-testable without a DOM. Every historical bug class (fake CRC, base-coordinate indexing in merges, filter early-returns) has a regression test.
- **Sync is conservative.** Sync never clobbers a newer file backwards and never deletes without confirmation; one-sided deletions under directional sync surface as skipped conflicts instead of data loss.
- **Back stack.** `comparisonStack` in `stores/appStore.ts` preserves folder → file navigation so Back (←) restores the folder view; folder filter/options/expansion live in the store too, with a result cache keyed by paths+options so Back is instant.
- **Drag regions are load-bearing.** The `.app-drag`/`.app-no-drag` classes in `index.css` power the custom title bar — never remove them (see `make probe` to verify).

## Name history

- **v1 (dead)**: Tauri + Rust dual-engine — unmaintainable, deleted.
- **v1.x**: `beyond-compare-clone` — web-first single-engine revamp.
- **v1.2.0+**: **Diverge** — renamed; the localStorage key and internal `bc-*` CSS tokens are kept for backwards compatibility.
