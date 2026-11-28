# OS integration

How TwinCraft opens from Finder, Explorer, the shell and links. Desktop app only; the browser build supports drag and drop of two files.

## Launching with paths

`twincraft <path>...` (and `open -a TwinCraft a b` on macOS) maps by input count, the same as the CLI:

| Inputs | Result |
| --- | --- |
| 1 | Launcher with the left side filled in ("choose other side"). A `.diff`/`.patch` file opens the patch view. |
| 2 | Compare (two files or two folders). A folder and a file is reported as an error. |
| 3 | Three-way merge: `left base right`. |
| 4 | Merge with an output file: `left base right output`. |

Flags read from the command line: `--view=<kind>`, `--format=<id>`, `--read-only`. Everything else (including Chromium switches) is ignored. A second launch routes to the running window and opens a tab. Bad paths show a notification and never crash the app.

## Links

```
twincraft://open?view=text&left=<path>&right=<path>&format=text.typescript
twincraft://compare?left=<path>&right=<path>
twincraft://compare?left=<path>&base=<path>&right=<path>
twincraft://session/<id>
twincraft://help/<topic>
twincraft://help?view=folder
```

Help links open the Help Center; an unknown topic falls back to its index. Other links always show the launcher with the paths filled in before anything is read, and the files are registered read-only. Unknown actions, unknown views and non-local paths are rejected. Registration is off by default: enable **Settings → Startup → Open twincraft:// links**.

## File associations

Installers register `.diff`, `.patch`, `.csv`, `.tsv` (alternate handler, never the default) and `.tcsnap` (owner). Common source extensions are not claimed. To add more, use your OS "Open with → Always" dialog.

## Context menus (opt-in, manual)

Nothing is installed silently.

- **macOS:** use Finder "Open With → TwinCraft". Finder Services need native code and are not provided.
- **Windows:** add a per-user entry (remove it by deleting the key):
  ```
  reg add "HKCU\Software\Classes\*\shell\TwinCraft" /ve /d "Compare with TwinCraft"
  reg add "HKCU\Software\Classes\*\shell\TwinCraft\command" /ve /d "\"C:\Path\To\TwinCraft.exe\" \"%1\""
  ```
  Explorer passes one path per invocation; multi-select compare is not supported without a shell extension.
- **Linux:** the `.desktop` file uses `Exec=twincraft %F`. In GNOME/KDE use "Open With" or add a file-manager action that runs `twincraft %F`.

## Generated integrations

`twincraft integrate <target>` prints ready-made config. It never writes files itself; redirect or paste the output where it says. Pass `--bin <path>` when the program is not on your `PATH`.

| Target | What you get |
| --- | --- |
| `git` | `merge.tool` and `diff.tool` entries for `git mergetool` and `git difftool`. The merge tool is headless: it merges cleanly and exits 0, or writes conflict markers and exits 3 (`trustExitCode` makes git treat that as unresolved). The diff tool prints a text report in the terminal. |
| `nautilus` | Two scripts for `~/.local/share/nautilus/scripts`: **Select as left** and **Compare**. Compare takes two selected items, or one item against the saved left side. |
| `dolphin` | A service menu entry that compares the selected items. |
| `thunar` | A custom action for `uca.xml` that compares the selected items. |

Not generated: Windows Explorer and macOS Finder menus (see above). A git difftool/mergetool that opens the desktop window needs a launch that waits for you to finish, which the single-instance desktop app does not offer yet.

### VS Code

`extensions/vscode` is a small extension with Explorer commands **Select for Compare**, **Compare with Selected** and **Compare the Two Selected Items**. It starts the program in the `twincraft.executablePath` setting with the two paths as arguments. It is not published to the marketplace; see its README to run or package it.

## Clipboard compare

File → Compare Clipboard reads the clipboard once, on demand, and opens an ephemeral text session. Nothing is polled or written to disk.

## Security

Launch input is untrusted: NUL/control characters are rejected, no shell is used, only allowlisted flags are read, at most four inputs are accepted, and every path goes through `registerRoot` in the main process. The renderer only receives opaque root ids. Dropped files are resolved with `webUtils.getPathForFile` in the preload; the renderer cannot ask for arbitrary paths.
