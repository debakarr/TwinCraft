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
| Testing | Vitest (engine unit tests) + Playwright (UI) |

## Features

### Comparison Types (3 — done properly)

1. **Folder Compare** — recursive tree with real SHA-256 content comparison, rolled-up folder statuses, include/exclude glob filters, hidden-file handling, sortable columns, display filters (all/diffs/left/right), copy/delete with confirmation, and mirror sync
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
```

> Requires Node 20+ (a user-local Node 22 works fine: see `.bashrc`).

### Quality gates

```bash
pnpm typecheck    # tsc --noEmit
pnpm lint         # eslint
pnpm test:unit    # vitest — engine correctness (32 tests)
pnpm test:e2e     # playwright — UI flows (15 tests)
pnpm build        # typecheck + production build
```

## Architecture

```
src/
├── lib/                      # The single comparison engine
│   ├── textDiff.ts           # Line diff → aligned rows + word-level inline diffs
│   ├── merge3.ts             # Hunk-based diff3 three-way merge
│   ├── folderOps.ts          # Folder scan, SHA-256 status, filters, FSAA mutations
│   ├── browserPicker.ts      # showDirectoryPicker / webkitdirectory pickers
│   ├── fileStore.ts          # In-memory session store for picked files/folders
│   └── api.ts                # Thin facade over the above (no dispatch layers)
├── views/
│   ├── Home.tsx              # Launcher grid + session history
│   ├── FolderCompareView.tsx
│   ├── TextCompareView.tsx
│   └── TextMergeView.tsx
├── components/               # Shell, path picker, status icons, theme
├── stores/appStore.ts        # Zustand store (theme, sessions, routing)
└── types/index.ts            # Shared result/option types

src/lib/__tests__/            # Engine unit tests (the bug class that killed v1)
tests/                        # Playwright UI tests with mocked FS Access API
```

## Design decisions

- **One engine.** The original project had parallel Rust and TypeScript implementations that diverged silently — same inputs produced different verdicts. There is now exactly one implementation per operation.
- **Engines are pure functions** over strings/maps, so they're unit-testable without a DOM. Every historical bug class (fake CRC, base-coordinate indexing in merges, filter early-returns) has a regression test.
- **Sync is conservative.** Sync never clobbers a newer file backwards and never deletes without confirmation; one-sided deletions under directional sync surface as skipped conflicts instead of data loss.
