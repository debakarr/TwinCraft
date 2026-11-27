---
id: three-way-merge
title: How three-way merge resolves conflicts
keywords: [merge, conflict, base, left, right, resolve, three-way]
related: [copy-and-save]
views: [merge]
version: 1
---
# How three-way merge resolves conflicts

Merge compares your **left** and **right** versions against their common **base**.

- A change made on only one side is applied automatically.
- The same change on both sides is applied once.
- Different changes to the same lines are a **conflict**. You choose left, right, or both.

Go to the next conflict with **Alt+↓**. Save is blocked while conflicts are unresolved, so a half-merged file is never written silently.
