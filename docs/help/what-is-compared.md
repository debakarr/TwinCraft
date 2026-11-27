---
id: what-is-compared
title: What is compared?
keywords: [compare, criteria, quick, content, size, timestamp, crc, equal, same]
related: [why-equal, folder-statuses]
views: [text, folder, home]
version: 1
---
# What is compared?

## Text files

Text Compare compares line by line and highlights changed characters inside modified lines. Rules such as ignoring whitespace or case change what counts as a difference.

## Folders: quick test and content comparison

Folder Compare uses two steps:

- **Quick test:** file size and modified time (2 second tolerance). It is fast and never reads file contents.
- **Content test:** when the quick test says two files match, their contents are compared (byte by byte below 64 MiB, CRC-32 above).

So a file with the same size and time but different content is still reported as different. Change this in the folder comparison criteria.

## Why a file looks different

Open the file with a double-click to see exactly what differs.
