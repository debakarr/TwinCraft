# MEMORY.md - Project Memory for Diverge (formerly beyond-compare-clone)

## Project Overview
- **Name**: Diverge (renamed from beyond-compare-clone in v1.2.0; repo/GitHub name unchanged)
- **Purpose**: Cross-platform file/folder comparison & three-way merge tool
- **Status (2026-08)**: Revamped to web-first architecture after the original Tauri dual-engine version failed

## History: why v1 failed and what changed
- v1 had TWO comparison engines (Rust/Tauri commands + a TS browser fallback) behind an `isTauri()` dispatch. They diverged silently: fake size-only "CRC" in TS vs real CRC32 in Rust, different statuses for identical inputs, merge semantics that silently reverted left edits.
- Deep audit found ~25 concrete bugs (filter `return` instead of `continue` emptied results; mirror sync never copied left-only files; merge indexed the LEFT file with BASE coordinates so "take left" pasted wrong lines).
- **Decision**: delete src-tauri entirely, keep ONE TypeScript engine, reduce scope from 11 comparison types to 3 done well (Folder Compare, Text Compare, Text Merge).

## Tech Stack (current)
- React 19.2.8 + TypeScript 6 + Vite 8 (NOTE: react/react-dom MUST be exact same version — 19.x hard-errors on patch mismatch)
- jsdiff (`diff` v9): `diffArrays` with custom comparators drives line diff + merge hunks; `diffWordsWithSpace` drives inline highlights
- Zustand 5 persisted store; Tailwind 4; Vitest 4 + Playwright
- File System Access API: `showDirectoryPicker`/`showOpenFilePicker`/`showSaveFilePicker` (Chromium), `<input webkitdirectory>` fallback (read-only everywhere else)

## Key implementation facts
- Engine entry points: `src/lib/textDiff.ts` (diffText → aligned DiffLine rows with left/right content), `src/lib/merge3.ts` (mergeThreeWay → MergeSegment[]; auto-resolves one-sided/same changes, conflicts expose all three versions), `src/lib/folderOps.ts` (streamed byte-for-byte compare in 4 MB chunks, 8 pairs concurrently, when compare_contents; size+mtime otherwise; glob filters match full relpath OR basename)
- Folder statuses roll up bottom-up (folder_equal/folder_different/folder_left_only/folder_right_only) — never hardcoded anymore
- Sync direction rules: L→R copies unless right_only/right_newer (those are conflicts); mirror = right becomes replica of left (deletes right_only); writes go through retained FileSystemDirectoryHandle handles; without handles the UI is read-only with a hint
- fileStore keys: `mem://f<counter>/<name>` — unique per pick, displayName strips prefix
- Empty directories are invisible in browser mode (webkitdirectory only yields files) — accepted limitation
- Trailing-newline preservation: views remember `endsWith("\n")` before diffing and restore on save

## Environment (this machine)
- Node 22 at /usr/bin; pnpm via corepack, pinned by `packageManager` (pnpm@11.28.0)
- Headless Electron checks: `xvfb-run -a node scripts/electron-probe.mjs` (needs the Electron binary: `node node_modules/electron/install.js`)
- No Rust toolchain — do not reintroduce Tauri without asking
- Playwright chromium-headless-shell installed at ~/.cache/ms-playwright

## Build verification (all green as of revamp)
- `pnpm typecheck` (renderer + tsconfig.electron.json), `pnpm lint`, `pnpm test:unit` (93), `pnpm build`, `pnpm test:e2e` (29, mocked FS Access API)

## Gotchas learned during revamp
- vitest config lives IN vite.config.ts via `defineConfig` from `vitest/config` with `test.include: ["src/**/*.test.*"]` (otherwise it tries to run Playwright specs)
- ESLint 9 needs flat config `eslint.config.js`; drop `--ext` from the lint script
- Playwright strict mode: text selectors that appear in multiple panes must use `.first()` or role-scoped locators
- **CSS comments: never write `*/` inside (e.g. `bg-bc-*/text-bc-*`)** — the `*/` closes the comment early, the parse error makes LightningCSS silently DROP the following rule (v1.1.6 lost the whole `:root.dark` token-override block this way → dark mode dead)
- **`.app-drag`/`.app-no-drag` classes in index.css are load-bearing for Electron window dragging** — the v1.1.5 full-file rewrite dropped them and drag died; verify with `grep -o "\.app-drag{[^}]*}" dist/assets/*.css` after any index.css rewrite, or `make probe` (launches real Electron headlessly via Playwright `_electron`, prints computed app-region + dark-mode bg)
- Dark mode = CSS custom property swap: `:root.dark { --color-bc-bg: var(--color-bc-bg-dark); ... }` — TW4 utilities reference the var at use-site, so this flips every utility; no `dark:` variants needed for themed surfaces
- Vite `base` must stay `"./"` (Electron `file://`); JSX asset srcs must be relative too (`./beyond-compare.svg` not `/beyond-compare.svg` — Vite doesn't rewrite JSX strings)
- Folder Compare UI state (filter/options/expanded/excludes) + result cache live in appStore so Back from Text Compare restores instantly
- Rename compat (v1.2.0): localStorage key is still `beyond-compare-store` and CSS tokens still `bc-*` — kept deliberately so users keep sessions/theme; don't 'fix' without a migration
- Brand assets: `public/diverge.svg` (flat logo/favicon) + `build/icon*.png` (generated prism icon); `make icons` regenerates
- **Headless Chromium rejects `showSaveFilePicker` with AbortError** — identical to a user pressing Cancel. Cancel must never fall back to a download; e2e tests pick the behaviour via `mockSaveFilePicker(page, "save" | "cancel" | "unsupported")` in tests/helpers.ts
- Persistence (fileStore): writes coalesce per key (one in flight + one rerun); `pruneFileStore(referencedFileKeys(state))` runs at boot; entries > 512 MB aren't persisted
- Production CSP is injected by a build-only Vite plugin (dev needs inline scripts for Fast Refresh); CI greps dist/index.html for it
- Text Compare "Save As" target is kept in a ref (`saveTargetRef`), not in left/rightPath — changing the path would recompare and wipe the status message
- Destructive UI actions: mirror → confirm dialog from `planSync`; merge save disabled while `conflict_count > 0`; text/merge edits guarded by `useUnsavedGuard` (confirm + beforeunload)
