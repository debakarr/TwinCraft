---
id: copy-and-save
title: How copying and saving work
keywords: [copy, save, write, undo, backup, confirm, overwrite]
related: [read-only-sessions, folder-statuses]
views: [text, folder, merge]
version: 1
---
# How copying and saving work

- **Nothing is written until you ask.** Comparing never changes files.
- **Copy** in Text Compare moves a block from one side to the other in the editor. Use **Save** to write the file; closing a tab with unsaved changes asks first.
- **Folder copy** writes to disk, so check the selection before you copy.
- Read-only sessions disable every command that writes.
