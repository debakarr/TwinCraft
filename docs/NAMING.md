# Naming

The product is **TwinCraft**: always capitalized, never abbreviated in UI text or documentation.

## Identifiers

| Thing | Value |
| --- | --- |
| Package, CLI binary | `twincraft` |
| App id | `com.twincraft.app` |
| URL scheme | `twincraft://` |
| CSS design tokens | `--color-tc-*` and the `tc-*` Tailwind utilities |
| Desktop bridge | `window.twincraftDesktop` |
| Storage keys | `twincraft.*` (app state: `twincraft.app.v1`) |
| Snapshot files | `.tcsnap` (format id `twincraft-snapshot`) |

`src/lib/product.ts` is the single source for the name, slug, app id, protocol and repository URL.

## Upgrading from older builds

The product was named twice before: first under the name of the app it was modelled on, then Diverge. Profiles and files from both generations keep working.

- **Browser and app storage.** On boot, `src/bootMigration.ts` runs `importLegacyAppStorage` (`src/lib/sessions/legacyStorage.ts`). It copies app state to `twincraft.app.v1` when that key holds nothing usable, trying the Diverge key first and the oldest key second. It also copies every other `diverge.*` key (settings, layout, activity, recents) to its `twincraft.*` name unless that name already exists.
- **Additive only.** Old keys are never deleted or overwritten, so a downgrade still finds its data. A corrupt `twincraft.app.v1` payload is kept under `twincraft.app.v1.backup` before the old state is imported.
- **Files.** Settings packages, format packs and snapshots written by Diverge are accepted on read (`src/lib/formats`, `src/lib/settings`, `src/lib/snapshot`) and always written back with the TwinCraft ids. The desktop app still opens `.dvgsnap` files.
- **Not migrated.** The `diverge://` URL scheme and the `window.divergeDesktop` bridge are gone. Re-register the protocol handler from Settings after upgrading.

Legacy identifiers live only in `src/lib/legacyNames.ts` and `src/lib/sessions/legacyStorage.ts`.

## Rules for contributors

- Do not add the previous product name, its vendor, or its binary names to code, comments, tests, docs or storage keys.
- The only places old identifiers may appear are `src/lib/legacyNames.ts`, `src/lib/sessions/legacyStorage.ts`, their tests, and the `.dvgsnap` association in `electron-builder.yml`.
- `pnpm lint:names` enforces this in CI.
