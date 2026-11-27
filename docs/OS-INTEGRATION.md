# OS integration

How Diverge opens from Finder, Explorer, the shell and links. Desktop app only; the browser build supports drag and drop of two files.

## Launching with paths

`diverge <path>...` (and `open -a Diverge a b` on macOS) maps by input count, the same as the CLI:

| Inputs | Result |
| --- | --- |
| 1 | Launcher with the left side filled in ("choose other side"). A `.diff`/`.patch` file opens the patch view. |
| 2 | Compare (two files or two folders). A folder and a file is reported as an error. |
| 3 | Three-way merge: `left base right`. |
| 4 | Merge with an output file: `left base right output`. |

Flags read from the command line: `--view=<kind>`, `--format=<id>`, `--read-only`. Everything else (including Chromium switches) is ignored. A second launch routes to the running window and opens a tab. Bad paths show a notification and never crash the app.

## Links

```
diverge://open?view=text&left=<path>&right=<path>&format=text.typescript
diverge://compare?left=<path>&right=<path>
diverge://compare?left=<path>&base=<path>&right=<path>
diverge://session/<id>
diverge://help/<topic>
diverge://help?view=folder
```

Help links open the Help Center; an unknown topic falls back to its index. Other links always show the launcher with the paths filled in before anything is read, and the files are registered read-only. Unknown actions, unknown views and non-local paths are rejected. Registration is off by default: enable **Settings → Startup → Open diverge:// links**.

## File associations

Installers register `.diff`, `.patch`, `.csv`, `.tsv` (alternate handler, never the default) and `.dvgsnap` (owner). Common source extensions are not claimed. To add more, use your OS "Open with → Always" dialog.

## Context menus (opt-in, manual)

Nothing is installed silently.

- **macOS:** use Finder "Open With → Diverge". Finder Services need native code and are not provided.
- **Windows:** add a per-user entry (remove it by deleting the key):
  ```
  reg add "HKCU\Software\Classes\*\shell\Diverge" /ve /d "Compare with Diverge"
  reg add "HKCU\Software\Classes\*\shell\Diverge\command" /ve /d "\"C:\Path\To\Diverge.exe\" \"%1\""
  ```
  Explorer passes one path per invocation; multi-select compare is not supported without a shell extension.
- **Linux:** the `.desktop` file uses `Exec=diverge %F`. In GNOME/KDE use "Open With" or add a file-manager action that runs `diverge %F`.

## Clipboard compare

File → Compare Clipboard reads the clipboard once, on demand, and opens an ephemeral text session. Nothing is polled or written to disk.

## Security

Launch input is untrusted: NUL/control characters are rejected, no shell is used, only allowlisted flags are read, at most four inputs are accepted, and every path goes through `registerRoot` in the main process. The renderer only receives opaque root ids. Dropped files are resolved with `webUtils.getPathForFile` in the preload; the renderer cannot ask for arbitrary paths.
