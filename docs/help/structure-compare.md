---
id: structure-compare
title: Structure compare for JSON and YAML
keywords: [json, yaml, yml, jsonc, structure, keys, path, config, semantic, key order]
related: [what-is-compared, why-equal]
views: [text]
version: 1
---
# Structure compare for JSON and YAML

Text Compare shows how two files differ line by line. For JSON and YAML that can be noisy: re-indenting a file or sorting its keys changes many lines but no data. **Structure compare** lists only the data changes, each by its key path, such as `$.services.api.replicas`.

Open it with the **Structure** button (`{ }`) in the Text Compare toolbar, or from the **Structure** tab of the details panel. It is available when both files are JSON (including `.jsonc` with comments and trailing commas) or YAML. The two sides may use different languages, so you can check a JSON file against its YAML twin.

- **Added**, **removed** and **changed** values are listed with their old and new values. A **type changed** entry means, for example, a number became a string.
- Click a change to jump to its line in the text panes. The summary chips hide or show each kind.
- **Arrays** compare by position by default. **Ignore order** treats them as unordered lists. **Match items by key** pairs objects by a property such as `id`, so inserting one record does not shift every later item.
- **Number tolerance** treats numbers within that distance as equal. **Ignore case in strings** and **Ignore keys** (a comma-separated list such as `updatedAt, etag`) hide changes you do not care about.
- **Copy as text** copies the full list, one change per line.

"Structurally equal" means the data is the same and any text differences are formatting, key order, or values you chose to ignore. If either file does not parse, the panel says which side failed and on which line, and no structural result is shown.

## In folder compare, the CLI and reports

- **Folder compare:** turn on **Structure** in the toolbar (or pick *Structure* under Comparison criteria). JSON and YAML files count as equal when their data matches, so a re-indented config no longer shows as different. Other files use the rules-based test. The method column shows `STRUCT` for files compared this way.
- **CLI:** `twincraft compare a.json b.yaml --view structure` prints one line per change and exits 1 when the data differs. `--array-match`, `--array-key`, `--ignore-key` and `--tolerance` match the panel's options. For folders, use `--quick structure`.
- **Reports:** `twincraft report a.json b.json --view structure -o changes.html` writes the change list in any report format.

YAML anchors and aliases are expanded before comparing, and a file with several YAML documents is compared as a list of documents (`$[0]`, `$[1]`, …). Duplicate keys are reported; the last value wins, as in most parsers.
