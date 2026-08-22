# Manual test fixtures

Real files/folders you can load into the app (via **Browse**) to exercise every feature.
Paths below are relative to this `fixtures/` directory.

## folders/left + folders/right — Folder Compare

| Path | What it demonstrates |
|------|----------------------|
| `readme.md` | Content difference (both sides edited differently) |
| `src/app.js` | Identical file (shows as Equal) |
| `src/utils/helpers.js` | Whitespace/indentation-only differences — shows as Different in folder view (byte size differs); open it in Text Compare and try **Ignore whitespace** |
| `config/settings.json` | Multi-field JSON difference |
| `docs/notes.txt` | Left-only file |
| `docs/changelog.md` | Right-only file |
| `data/blob.bin` | Same size, different bytes — catches fake "size == equal" bugs when **Contents** is ON |
| `.hidden/secret.txt` | Hidden directory contents (excluded unless "Show hidden files" is ON) |

Try: toggle **Contents** (SHA-256), the eye toggle, display filters (Diffs / Left / Right),
double-click `readme.md` to drill into Text Compare, and **Mirror →** on a *copy* of these folders.

## text/ — Text Compare

| Pair | Scenario |
|------|----------|
| `identical-a/b.txt` | Zero differences |
| `modified-left/right.txt` | Line replacements + insertion → modified rows, inline word highlights, diff navigation |
| `whitespace-a/b.txt` | Indentation/trailing-space only → try **Ignore whitespace** |
| `blanks-a/b.txt` | Blank-line differences → try **Ignore blank lines** |
| `unicode-a/b.txt` | Accents, emoji incl. ZWJ sequences, CJK |
| `crlf-windows.txt` vs `crlf-unix.txt` | Same content, CRLF vs LF endings |

## merge/clean — Text Merge, auto-resolving

- `base.txt`, `left.txt`, `right.txt`
- left edits `port` and appends `[tuning]`; right edits `host` and `level`
- Expected: **0 conflicts** — all four changes auto-resolve into one output

## merge/conflict — Text Merge, conflicts

- `base.txt`, `left.txt`, `right.txt`
- Contains: conflicting one-line edit (`name`), parallel version bumps (`1.0.0` → `2.0.0` vs `1.5.0`),
  modify/delete on `notes:` (left rewrote, right deleted), plus auto-resolvable single-sided
  changes (`dependencies` additions, `license`, `maintainers`)
- Expected: several conflicts; resolve each with Take Left/Base/Right/Both

> Note: browser picks give read access everywhere; copy/sync writes need a Chromium browser.
