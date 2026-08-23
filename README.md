# Beyond Compare Clone

A cross-platform file and folder comparison tool inspired by **Beyond Compare**, built as a web-first app with a single TypeScript comparison engine.

After an earlier attempt at a Tauri + Rust dual-engine app proved unmaintainable, this revamp strips the project down to a **single code path**: everything runs in TypeScript in the browser, using the File System Access API for local files/folders.

## Tech Stack

| Layer | Technology |
|-------|-----------|
| Frontend | React 19 + TypeScript |
| Build | Vite 8 |
| Styling | Tailwind CSS 4 |
| State | Zustand 5 (persisted) |
| Diff engine | jsdiff (`diff` v9) + custom diff3 merge |
| Desktop | Electron 43 + electron-builder 26 (optional) |
| Testing | Vitest (engine unit tests) + Playwright (UI) |

## Features

### Comparison Types (3 — done properly)

1. **Folder Compare** — recursive tree with real SHA-256 content comparison, rolled-up folder statuses, `depth × 20px` indented tree, collapsed by default (Expand All / Collapse All), include/exclude glob filters, hidden-file handling, **.gitignore** support (greyed `gitignored` badge, stays collapsed), right-click **Exclude**, sortable columns, display filters (all/diffs/left/right — diffs keeps containers with visible descendants), copy/delete with confirmation, and mirror sync; double-click a file opens Text Compare and **Back (← / Alt+←)** returns to the folder view
2. **Text Compare** — aligned side-by-side view, word-level inline highlighting, synchronized scrolling, diff navigation (Alt+↑/↓), ignore whitespace/case/blank-lines options, block copy-to-side, save back to disk
3. **Text Merge** — true three-way diff3: auto-resolves one-sided edits and identical changes, detects conflicts (including insert/insert and modify/delete), four-pane view (Left/Base/Right/Output), per-conflict Take Left/Base/Right/Both resolution

### Platform notes

- **Folder picking & reading** works in all modern browsers (`showDirectoryPicker` on Chromium, `webkitdirectory` fallback elsewhere)
- **Writing** (copy/sync/save-through-handle) requires a Chromium-based browser; other browsers fall back to file downloads
- Dark/light theme, saved sessions, and preferences persist via localStorage

## Getting Started

```bash
pnpm install
pnpm dev          # http://localhost:1420
# or
make dev          # same, via Makefile
```

> Requires Node 20+ (a user-local Node 22 works fine: see `.bashrc`).

### All commands (pnpm ↔ make)

| Task | pnpm | make |
|------|------|------|
| Dev server | `pnpm dev` | `make dev` |
| Electron dev (needs dev server) | `pnpm dev:electron` | `make dev-electron` |
| Electron run built | `pnpm start` | `make start` |
| Production build | `pnpm build` | `make build` |
| Native package (current OS) | `pnpm dist` | `make dist` |
| Linux AppImage + deb | `pnpm dist:linux` | `make dist-linux` |
| macOS dmg+zip | `pnpm dist:mac` | `make dist-mac` |
| macOS build+open | — | `make dist-mac-open` |
| Build+run (no installer) | `pnpm build && pnpm start` | `make open` |
| Regenerate icons | `pnpm icons` | `make icons` |
| Typecheck | `pnpm typecheck` | `make typecheck` |
| Lint | `pnpm lint` | `make lint` |
| All tests | `pnpm test && pnpm test:unit && pnpm test:e2e` | `make test` |
| Unit only | `pnpm test:unit` | `make test-unit` |
| e2e only | `pnpm test:e2e` | `make test-e2e` |
| Install | `pnpm install` | `make install` |
| Clean | — | `make clean` |
| Help | — | `make help` |

### Quality gates

```bash
pnpm typecheck    # tsc --noEmit
pnpm lint         # eslint
pnpm test:unit    # vitest — engine correctness (50 tests)
pnpm test:e2e     # playwright — UI flows (15 tests)
pnpm build        # typecheck + production build

# same via make:
make typecheck && make lint && make test-unit && make build
```

## Desktop (Electron) — Native Packages

The web build runs inside a secure Electron shell (`electron/main.mjs` + `preload.cjs`: `contextIsolation`, `sandbox`, native menu, `hiddenInset` title bar on macOS). Icons are generated from `public/beyond-compare.svg` without native deps (`pnpm icons` → `build/icon.png` 512/1024).

`electron-builder.yml` targets:
- **Linux** `AppImage` + `deb` (`x64` + `arm64`) — category `Utility`, maintainer `Beyond Compare Clone Contributors <beyond-compare-clone@example.com>`
- **macOS** `dmg` + `zip` (`x64` + `arm64`, `identity: null` for local unsigned builds; set `CSC_LINK`/`APPLE_ID` to sign) — `zip` is portable, no install needed

```bash
# Linux — produces release/Beyond Compare-*.AppImage + release/beyond-compare-clone_*_amd64.deb
pnpm dist:linux
# or
make dist-linux

# macOS — produces release/Beyond Compare-*.dmg + release/*.zip (both x64+arm64, requires hdiutil)
pnpm dist:mac
# or
make dist-mac

# macOS — build and open immediately (no install: opens .dmg or unpacked .app)
make dist-mac-open   # pnpm dist:mac && open release/*.dmg

# Any OS — run without installer (fastest, no packaging)
pnpm build && pnpm start
# or
make open

# Any OS — builds for current OS only
pnpm dist
make dist
```

No-install on macOS: after `make dist-mac` unzip `release/Beyond Compare-*.zip` → double-click `Beyond Compare.app`. If Gatekeeper blocks unsigned build: `xattr -cr "/path/Beyond Compare.app"` or Right-click → Open. The `dmg` can also be double-clicked without dragging to `/Applications`.

Prebuilt Linux packages are attached to [Releases](https://github.com/debakarr/beyond-compare-clone/releases) (v1.1.1: `Beyond Compare-1.1.1.AppImage` 123 MB + `beyond-compare-clone_1.1.1_amd64.deb` 97 MB, plus v1.1.0/v1.0.0). macOS `dmg`/`zip` must be built on macOS (`make dist-mac` on a Mac).

## Architecture

```
src/
├── lib/                      # The single comparison engine
│   ├── textDiff.ts           # Line diff → aligned rows + word-level inline diffs
│   ├── merge3.ts             # Hunk-based diff3 three-way merge
│   ├── folderOps.ts          # Folder scan, SHA-256 status, filters, FSAA mutations
│   ├── gitignore.ts          # .gitignore parser + matcher (node_modules/, *.log, **)
│   ├── browserPicker.ts      # showDirectoryPicker / webkitdirectory pickers
│   ├── fileStore.ts          # In-memory session store for picked files/folders
│   └── api.ts                # Thin facade over the above (no dispatch layers)
├── views/
│   ├── Home.tsx              # Launcher grid + session history
│   ├── FolderCompareView.tsx # Tree with indent, filters, gitignore, exclude, Back
│   ├── TextCompareView.tsx
│   └── TextMergeView.tsx
├── components/               # Shell (Home + Back ←), path picker, status icons, theme
│   └── ComparisonShell.tsx
├── stores/appStore.ts        # Zustand store (theme, sessions, routing + comparisonStack for Back)
└── types/index.ts            # Shared result/option types

electron/
├── main.mjs                  # Secure BrowserWindow, menu, file:// + VITE_DEV_SERVER_URL
└── preload.cjs               # Sandboxed contextBridge (bcDesktop)

build/icon.png                # Generated from public/beyond-compare.svg (scripts/make-icons.mjs)
electron-builder.yml          # AppImage/deb + dmg+zip targets
scripts/make-icons.mjs        # Pure-Node PNG encoder (no native deps)

src/lib/__tests__/            # Engine unit tests (the bug class that killed v1)
tests/                        # Playwright UI tests with mocked FS Access API
```

## Design decisions

- **One engine.** The original project had parallel Rust and TypeScript implementations that diverged silently — same inputs produced different verdicts. There is now exactly one implementation per operation.
- **Engines are pure functions** over strings/maps, so they're unit-testable without a DOM. Every historical bug class (fake CRC, base-coordinate indexing in merges, filter early-returns) has a regression test.
- **Sync is conservative.** Sync never clobbers a newer file backwards and never deletes without confirmation; one-sided deletions under directional sync surface as skipped conflicts instead of data loss.
- **Back stack.** `comparisonStack` in `stores/appStore.ts:15` preserves folder → file navigation so Back (←) restores the folder view; Home clears the stack.
