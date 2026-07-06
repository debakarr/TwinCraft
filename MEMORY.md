# MEMORY.md - Project Memory for beyond-compare-clone

## Project Overview
- **Name**: beyond-compare-clone
- **Purpose**: A modern cross-platform file/folder comparison tool inspired by Beyond Compare 5.2.3
- **Location**: C:\Source\beyond-compare-clone
- **GitHub**: Private repo under debakarr account

## Tech Stack Decisions
- **Tauri 2.11** (not Electron) — lighter weight, Rust backend, modern
- **React 19.2** + **TypeScript 6.0** — latest frontend
- **Vite 8.1** (Rolldown/Oxc) — latest build tool, uses `oxc` minifier not `esbuild`
- **Tailwind CSS 4.3** — uses `@import "tailwindcss"` syntax (v4)
- **similar 3.1** crate — Rust diff engine. API: `TextDiff::configure().algorithm(Algorithm::Myers).diff_slices(&left, &right)`. DiffOp fields: `Equal{old_index, new_index, len}`, `Delete{old_index, old_len, new_index}`, `Insert{old_index, new_index, new_len}`, `Replace{old_index, old_len, new_index, new_len}`
- **Zustand 5** for state management with localStorage persistence

## Key Learnings
- TypeScript 6.0: `baseUrl` is deprecated; `paths` works standalone relative to tsconfig
- Vite 8: `esbuild` minifier deprecated, use `"oxc"` instead
- similar 3.x: `from_vec` doesn't exist, use `from_slices` or `configure().diff_slices()`
- similar 3.x: `algorithm()` on TextDiff is a getter (0 args); setter is on config builder
- Tauri 2: requires icon files in `src-tauri/icons/` (at least `icon.ico` for Windows)
- lucide-react: use `FileCheck`/`FolderCheck` not `FileEqual`/`FolderEqual`

## Features Implemented (11 comparison types)
1. Folder Compare (tree, CRC, filters, copy/delete)
2. Text Compare (inline word diff, sync scroll, word wrap)
3. Text Merge (3-way, conflict resolution)
4. Folder Sync (L→R, R→L, mirror)
5. Table Compare (CSV, key column, multi-sheet)
6. Hex Compare (byte-level, hex+ASCII)
7. Picture Compare (pixel diff, tolerance, zoom)
8. Media Compare (ID3 tags, format detection)
9. Version Compare (PE/ELF/Mach-O headers)
10. Registry Compare (.reg files)
11. Text Patch (parse/apply .patch/.diff)

## Build Verification
- `pnpm typecheck` — passes clean
- `pnpm build` — passes (Vite + tsc)
- `cargo check` — passes with minor warnings only
