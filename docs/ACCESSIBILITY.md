# Accessibility

TwinCraft targets WCAG 2.2 AA for the application chrome and the core workflows. This page records what is built, how it is tested, what is not done, and the manual checks to run before each release. It does not claim full conformance.

## What is in place

- **Dialogs.** Every `role="dialog"` / `role="alertdialog"` with `aria-modal="true"` is managed in one place (`src/lib/a11y/modalFocus.ts`): initial focus, a Tab/Shift+Tab trap, and focus restore to the control that opened it. Escape handling stays in each dialog.
- **Announcements.** The status bar is a polite live region (comparison finished, current difference, copy and save results, errors). `announce()` (`src/lib/a11y/announcer.ts`) feeds hidden polite and assertive regions and limits output to one message per second. Toasts use `role="status"` and `role="alert"` and never take focus.
- **Names, roles, states.** Icon-only `ToolButton`s get their title as an accessible name; toggles expose `aria-pressed`; buttons that are disabled for a reason stay focusable with `aria-disabled` and `aria-describedby`. Tabs form a valid tablist (the close button is a mouse affordance; keyboard users close with Delete or Backspace). The text diff, folder tree and conflict queue use grid/tree roles with row and cell structure.
- **Skip links** to the comparison and the status bar, and F6 / Shift+F6 to cycle layout regions.
- **Visual.** Color tokens meet 4.5:1 for text in the light and dark themes (checked by `src/lib/a11y/__tests__/contrast.test.ts`, which reads the real tokens). Status is never color alone: icons and labels accompany it. A high-contrast theme and `forced-colors` rules exist. Reduced motion follows the OS unless the setting says otherwise. Focus rings are 2 px with a 2 px offset (4 px with Settings → Focus ring → Thick). Interactive controls have at least a 24 × 24 px target. Settings: Reduced motion, High contrast theme, UI scale, Focus ring, Underline links.

## Automated checks

- `tests/a11y.spec.ts` runs axe (WCAG 2.0/2.1/2.2 A and AA) on Home, the text, folder and merge views, the palette, Help, the shortcut sheet, Settings, and the dark and high-contrast themes. It fails on serious or critical violations.
- The same file has keyboard tests for dialog focus trapping and restore, skip links, accessible names and pressed state.
- Unit tests cover the contrast tokens and the announcer throttle.

## Known limitations

- Background content is not marked `inert` while a dialog is open; the focus trap prevents Tab from leaving, but a screen reader's virtual cursor can still reach the page behind.
- Axe covers the views and dialogs listed above, not every dialog (for example the folder delete and conflict dialogs, which need a writable folder).
- Folder and diff rows are exposed with roles and names, but a parallel "change list" for screen-reader users is not built. The conflict queue is the nearest equivalent in merge.
- Single-letter shortcuts are suppressed in editable targets by the shortcut sheet listener; other single-key bindings have not been audited.
- 200% zoom and 400% reflow have not been verified with screenshots.
- Per-pane labels such as "Left file: path, N lines" are partial.
- No contrast audit exists for syntax-token colors in every theme or for the diff background tints.
- The "Announce progress" and "Screen-reader hints" settings are not implemented.

## Manual screen-reader checklist (each release)

Run on: VoiceOver + Safari (macOS), NVDA + Chrome (Windows), Narrator + Edge (Windows), Orca + Firefox (Linux) where available.

1. Home: the welcome region is announced; every tile and the sample button are reachable and named.
2. Open a sample: the status bar announces the difference position; the callout reads as a note.
3. Text view: Tab reaches the toolbar; toggles announce pressed or not pressed; the diff grid is navigable by arrow keys.
4. Folder view: the tree announces level, expanded state and status; selection counts are announced; the context menu opens with Shift+F10 and closes with Escape.
5. Merge: conflicts are reachable from the queue; resolving one announces the remaining count.
6. Dialogs (Help, Shortcuts, Settings, delete, unsaved changes): focus moves in, Tab stays inside, Escape closes, focus returns to the opener.
7. Errors: a failed copy or save is announced without moving focus.
8. Reduced motion and high contrast: toggle both and confirm no animation and visible focus.
