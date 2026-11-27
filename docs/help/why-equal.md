---
id: why-equal
title: Why are my files equal?
keywords: [equal, identical, same, no differences, whitespace, ignore, rules]
related: [what-is-compared]
views: [text, folder]
version: 1
---
# Why are my files equal?

"No differences" means that, under the active rules, nothing differs.

- **Rules can hide changes.** If whitespace, case, or blank lines are ignored, edits that only change those are not shown. Check the comparison rules.
- **Filters can hide rows.** In Folder Compare a filter may hide everything. The empty message says when filters are active; use **Clear filters**.
- **Method.** Folder compare checks size and time first, then contents. See "What is compared?".

Your files are identical only when the rules are exact and the method is content.
