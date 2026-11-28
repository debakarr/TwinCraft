# Naming

The product is **Diverge**: always capitalized, never abbreviated in UI text or documentation.

## Identifiers

| Thing | Value |
| --- | --- |
| Package, CLI binary | `diverge` |
| App id | `com.diverge.app` |
| URL scheme | `diverge://` |
| CSS design tokens | `--color-dv-*` and the `dv-*` Tailwind utilities |
| Desktop bridge | `window.divergeDesktop` |
| Storage keys | `diverge.*` (app state: `diverge.app.v1`) |

`src/lib/product.ts` is the single source for the name, slug, app id, protocol and repository URL.

## Upgrading from older builds

Profiles saved by builds before the rename keep working. On boot, `src/lib/sessions/legacyStorage.ts` copies the old app state to `diverge.app.v1` if the new key holds nothing usable. The import is additive: the old keys are never deleted or overwritten, so downgrading still finds its data. If the new key is corrupt, the corrupt payload is kept under `diverge.app.v1.backup` before the old state is imported.

## Rules for contributors

- Do not add the previous product name, its vendor, or its binary names to code, comments, tests, docs or storage keys.
- The one place old storage keys may appear is `src/lib/sessions/legacyStorage.ts`.
- `pnpm lint:names` enforces this in CI.
