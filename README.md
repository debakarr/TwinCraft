# Beyond Compare Clone

A modern, cross-platform file and folder comparison tool inspired by **Beyond Compare 5.2.3**, built with the latest tech stack.

## Tech Stack

| Layer | Technology | Version |
|-------|-----------|---------|
| Desktop Framework | Tauri | 2.11 |
| Frontend | React | 19.2 |
| Language | TypeScript | 6.0 |
| Build Tool | Vite (Rolldown/Oxc) | 8.1 |
| Styling | Tailwind CSS | 4.3 |
| State Management | Zustand | 5.0 |
| Icons | Lucide React | 1.23 |
| Backend | Rust | 1.96 |
| Diff Engine | similar | 3.1 |
| Image Processing | image | 0.25 |
| CSV Parsing | csv | 1.4 |
| Directory Walking | walkdir | 2.5 |
| Parallel Processing | rayon | 1.10 |

## Features

### Comparison Types (11 total — matching Beyond Compare 5.2.3)

1. **Folder Compare** — Recursive directory comparison with tree view, status icons, CRC content comparison, file filters, and copy/delete operations
2. **Text Compare** — Side-by-side line-by-line diff with inline word-level highlighting, synchronized scrolling, word wrap, whitespace/case ignore, and diff navigation
3. **Text Merge** — Three-way merge with conflict detection and resolution (take left/right/both/base)
4. **Folder Sync** — Folder synchronization with left-to-right, right-to-left, and mirror modes
5. **Table Compare** — CSV/table comparison with cell-level diff, key column alignment, multi-sheet support, and case/whitespace options
6. **Hex Compare** — Binary file comparison with byte-level diff, hex + ASCII display, and diff navigation
7. **Picture Compare** — Image pixel-by-pixel comparison with tolerance control, zoom, and diff overlay
8. **Media Compare** — Audio metadata comparison (ID3 tags, format detection for MP3/FLAC/MP4/WAV/OGG)
9. **Version Compare** — Executable version info comparison (PE/ELF/Mach-O header parsing)
10. **Registry Compare** — Windows .reg file comparison with key/value diff
11. **Text Patch** — Parse and apply unified .patch/.diff files with syntax-highlighted view

### UI Features

- **Dark mode** — Full dark/light theme toggle with persisted preference
- **Home view** — BC-style comparison type launcher grid with path pickers
- **Saved sessions** — Recent comparisons with quick relaunch
- **Synchronized scrolling** — Dual-pane views stay in sync
- **Diff navigation** — Jump to next/previous difference or conflict
- **Display filters** — Show all, differences only, left-only, or right-only
- **Path pickers** — Native file/folder dialogs via Tauri
- **Responsive layout** — Adapts to window resizing

## Getting Started

### Prerequisites

- [Node.js](https://nodejs.org/) 20+
- [pnpm](https://pnpm.io/) 9+
- [Rust](https://rustup.rs/) 1.77+
- Platform-specific Tauri prerequisites (see [Tauri docs](https://v2.tauri.app/start/prerequisites/))

### Development

```bash
pnpm install
pnpm tauri:dev
```

### Build

```bash
pnpm tauri:build
```

### Type Check

```bash
pnpm typecheck
```

## Architecture

```
beyond-compare-clone/
├── src/                          # React frontend
│   ├── components/               # Shared UI components
│   │   ├── ComparisonShell.tsx   # Comparison view layout wrapper
│   │   ├── PathPicker.tsx        # File/folder path input
│   │   ├── StatusIcon.tsx        # Folder compare status icons
│   │   ├── ThemeProvider.tsx     # Dark/light theme provider
│   │   └── comparisonTypes.ts    # Comparison type definitions
│   ├── views/                    # Comparison views (11 types)
│   │   ├── Home.tsx              # Home/launcher view
│   │   ├── TextCompareView.tsx   # Text comparison
│   │   ├── TextMergeView.tsx     # 3-way merge
│   │   ├── FolderCompareView.tsx # Folder comparison
│   │   ├── FolderSyncView.tsx    # Folder sync
│   │   ├── TableView.tsx         # Table/CSV comparison
│   │   ├── HexCompareView.tsx    # Hex/binary comparison
│   │   ├── PictureCompareView.tsx # Image comparison
│   │   ├── MediaCompareView.tsx  # Media metadata comparison
│   │   ├── VersionCompareView.tsx # Version info comparison
│   │   ├── RegistryCompareView.tsx # Registry comparison
│   │   └── PatchView.tsx         # Patch file viewer
│   ├── stores/                   # Zustand state management
│   ├── lib/                      # API helpers & utilities
│   ├── types/                    # TypeScript type definitions
│   └── App.tsx                   # Root app with view routing
├── src-tauri/                    # Rust backend
│   ├── src/
│   │   ├── lib.rs                # Tauri command registration
│   │   ├── main.rs               # Entry point
│   │   └── commands/             # Comparison engine modules
│   │       ├── mod.rs            # Shared diff types & word diff
│   │       ├── text_compare.rs   # Text diff (Myers algorithm)
│   │       ├── merge.rs          # 3-way merge engine
│   │       ├── folder_compare.rs # Folder comparison & sync
│   │       ├── hex_compare.rs    # Binary comparison
│   │       ├── table_compare.rs  # CSV/table comparison
│   │       ├── image_compare.rs  # Image pixel comparison
│   │       ├── media_compare.rs  # Media metadata parsing
│   │       ├── version_compare.rs # PE/ELF version info
│   │       ├── registry_compare.rs # .reg file parsing
│   │       └── text_patch.rs     # Patch file parser & applier
│   ├── Cargo.toml
│   ├── tauri.conf.json
│   └── capabilities/default.json
├── package.json
├── vite.config.ts
├── tsconfig.json
└── index.html
```

## License

MIT
