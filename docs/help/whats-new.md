---
id: whats-new
title: What's new
keywords: [release, changes, version, update]
related: [getting-started]
views: [home]
version: 1
---
# What's new

This version adds a welcome panel with sample comparisons, a Help Center (`F1`), a searchable keyboard shortcut sheet, clearer empty states, and reasons for disabled buttons.

**Structure compare for JSON and YAML.** Text Compare can now list data changes by key path, ignoring formatting and key order, with options for array order, number tolerance and ignored keys. Folder compare, the CLI (`--view structure`, `--quick structure`) and reports use the same engine. TOML files are supported too. See "Structure compare for JSON, YAML and TOML".

**Duplicate finder.** Folder Compare's **Duplicates** button lists files with identical content regardless of name or folder, such as files that were moved or renamed. Click a file to find it in the tree, or pair a left-only and right-only file as a rename. The CLI has `--duplicates`.
