import { diffLines, diffWordsWithSpace } from "diff";
import type {
  CompareResult,
  CompareStats,
  DiffLine,
  InlineDiff,
  TextCompareOptions,
  FolderCompareResult,
  FolderEntry,
  FolderStats,
  EntryStatus,
  FolderCompareOptions,
  HexCompareResult,
  HexDiffBlock,
  TableCompareResult,
  TableSheet,
  TableRow,
  TableCell,
  CellStatus,
  RowStatus,
  TableCompareOptions,
  ImageCompareResult,
  MediaCompareResult,
  MediaTag,
  VersionCompareResult,
  VersionField,
  RegistryCompareResult,
  RegistryEntry,
  MergeResult,
  MergeLine,
  MergeChangeType,
  PatchResult,
  PatchFile,
  PatchHunk,
} from "@/types";
import { getStoredFile, getStoredDirFiles } from "./fileStore";

function normalizeLine(
  line: string,
  ignoreWhitespace: boolean,
  ignoreCase: boolean,
  tabSize: number
): string {
  let s = line;
  if (ignoreWhitespace) {
    s = s.replace(/\s+/g, " ").trim();
  }
  if (tabSize > 0 && !ignoreWhitespace) {
    s = s.replace(/\t/g, " ".repeat(tabSize));
  }
  if (ignoreCase) {
    s = s.toLowerCase();
  }
  return s;
}

function computeWordDiff(left: string, right: string): InlineDiff[] {
  const changes = diffWordsWithSpace(left, right);
  const result: InlineDiff[] = [];
  let leftPos = 0;
  let rightPos = 0;
  let leftStart: number | null = null;
  let rightStart: number | null = null;
  let leftBuf = "";
  let rightBuf = "";
  let hasDiff = false;

  for (const part of changes) {
    if (!part.added && !part.removed) {
      if (hasDiff) {
        result.push({
          left_start: leftStart ?? 0,
          left_end: leftPos,
          right_start: rightStart ?? 0,
          right_end: rightPos,
          left_text: leftBuf,
          right_text: rightBuf,
        });
        leftStart = null;
        rightStart = null;
        leftBuf = "";
        rightBuf = "";
        hasDiff = false;
      }
      leftPos += part.value.length;
      rightPos += part.value.length;
    } else if (part.removed) {
      if (leftStart === null) leftStart = leftPos;
      hasDiff = true;
      leftBuf += part.value;
      leftPos += part.value.length;
    } else if (part.added) {
      if (rightStart === null) rightStart = rightPos;
      hasDiff = true;
      rightBuf += part.value;
      rightPos += part.value.length;
    }
  }
  if (hasDiff) {
    result.push({
      left_start: leftStart ?? 0,
      left_end: leftPos,
      right_start: rightStart ?? 0,
      right_end: rightPos,
      left_text: leftBuf,
      right_text: rightBuf,
    });
  }
  return result;
}

export async function browserCompareText(
  left: string,
  right: string,
  options?: TextCompareOptions
): Promise<CompareResult> {
  const opts = options ?? {
    ignore_whitespace: false,
    ignore_case: false,
    ignore_blank_lines: false,
    word_wrap: false,
    tab_size: 4,
  };

  const leftLines = left.split("\n");
  const rightLines = right.split("\n");

  const leftNorm = leftLines.map((l) =>
    normalizeLine(l, opts.ignore_whitespace, opts.ignore_case, opts.tab_size)
  );
  const rightNorm = rightLines.map((l) =>
    normalizeLine(l, opts.ignore_whitespace, opts.ignore_case, opts.tab_size)
  );

  const changes = diffLines(leftNorm.join("\n"), rightNorm.join("\n"), {
    newlineIsToken: false,
  });

  const lines: DiffLine[] = [];
  const stats: CompareStats = {
    equal_lines: 0,
    inserted_lines: 0,
    deleted_lines: 0,
    modified_lines: 0,
    total_left: leftLines.length,
    total_right: rightLines.length,
  };

  let leftNo = 0;
  let rightNo = 0;
  let leftIdx = 0;
  let rightIdx = 0;

  for (const part of changes) {
    const partLines = part.value.split("\n");
    if (partLines[partLines.length - 1] === "") partLines.pop();

    if (!part.added && !part.removed) {
      for (const _ of partLines) {
        lines.push({
          line_number_left: leftNo + 1,
          line_number_right: rightNo + 1,
          content: leftLines[leftIdx],
          change_type: "equal",
          inline_diffs: [],
        });
        stats.equal_lines++;
        leftNo++;
        rightNo++;
        leftIdx++;
        rightIdx++;
      }
    } else if (part.removed) {
      const removedLines = partLines.map((_, i) => leftLines[leftIdx + i]);
      leftIdx += partLines.length;
      for (const content of removedLines) {
        lines.push({
          line_number_left: leftNo + 1,
          line_number_right: null,
          content,
          change_type: "deleted",
          inline_diffs: [],
        });
        stats.deleted_lines++;
        leftNo++;
      }
    } else if (part.added) {
      for (const _ of partLines) {
        lines.push({
          line_number_left: null,
          line_number_right: rightNo + 1,
          content: rightLines[rightIdx],
          change_type: "inserted",
          inline_diffs: [],
        });
        stats.inserted_lines++;
        rightNo++;
        rightIdx++;
      }
    }
  }

  const merged: DiffLine[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (
      lines[i].change_type === "deleted" &&
      i + 1 < lines.length &&
      lines[i + 1].change_type === "inserted"
    ) {
      const inline = computeWordDiff(lines[i].content, lines[i + 1].content);
      merged.push({
        ...lines[i],
        change_type: "modified",
        inline_diffs: inline,
      });
      stats.deleted_lines--;
      stats.modified_lines++;
      merged.push({
        ...lines[i + 1],
        change_type: "modified",
        inline_diffs: inline,
      });
      stats.inserted_lines--;
      stats.modified_lines++;
      i++;
    } else {
      merged.push(lines[i]);
    }
  }

  return { lines: merged, stats };
}

export async function browserCompareTextFiles(
  leftPath: string,
  rightPath: string,
  options?: TextCompareOptions
): Promise<CompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read file: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read file: ${rightPath}`);
  const left = await leftFile.text();
  const right = await rightFile.text();
  return browserCompareText(left, right, options);
}

export async function browserReadTextFile(path: string): Promise<string> {
  const file = getStoredFile(path);
  if (!file) throw new Error(`Cannot read file: ${path}`);
  return file.text();
}

export async function browserWriteTextFile(
  _path: string,
  content: string
): Promise<void> {
  const blob = new Blob([content], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  const name = _path.startsWith("save://") ? _path.slice(7) : "output.txt";
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

function getFileMeta(file: File): { size: number; lastModified: number } {
  return { size: file.size, lastModified: Math.floor(file.lastModified / 1000) };
}

function buildFolderTree(
  leftFiles: Map<string, File>,
  rightFiles: Map<string, File>,
  opts: FolderCompareOptions
): { entries: FolderEntry[]; stats: FolderStats } {
  const allPaths = new Set<string>([
    ...leftFiles.keys(),
    ...rightFiles.keys(),
  ]);

  const stats: FolderStats = {
    equal: 0,
    different: 0,
    left_only: 0,
    right_only: 0,
    left_newer: 0,
    right_newer: 0,
    folders_compared: 0,
  };

  const treeMap = new Map<string, FolderEntry>();

  for (const rel of allPaths) {
    const leftFile = leftFiles.get(rel);
    const rightFile = rightFiles.get(rel);
    const name = rel.split("/").pop() ?? rel;
    const isDir = false;

    let status: EntryStatus = "error";
    let leftSize: number | null = null;
    let rightSize: number | null = null;
    let leftModified: number | null = null;
    let rightModified: number | null = null;

    if (leftFile && rightFile) {
      const lm = getFileMeta(leftFile);
      const rm = getFileMeta(rightFile);
      leftSize = lm.size;
      rightSize = rm.size;
      leftModified = lm.lastModified;
      rightModified = rm.lastModified;
      if (opts.compare_contents) {
        status = leftFile.size === rightFile.size ? "equal" : "different";
      } else if (lm.size === rm.size && lm.lastModified === rm.lastModified) {
        status = "equal";
      } else if (lm.size === rm.size) {
        status = lm.lastModified > rm.lastModified ? "left_newer" : "right_newer";
      } else {
        status = lm.lastModified > rm.lastModified ? "left_newer" : "right_newer";
      }
    } else if (leftFile) {
      const lm = getFileMeta(leftFile);
      leftSize = lm.size;
      leftModified = lm.lastModified;
      status = "left_only";
    } else if (rightFile) {
      const rm = getFileMeta(rightFile);
      rightSize = rm.size;
      rightModified = rm.lastModified;
      status = "right_only";
    }

    switch (status) {
      case "equal": stats.equal++; break;
      case "different": stats.different++; break;
      case "left_only": stats.left_only++; break;
      case "right_only": stats.right_only++; break;
      case "left_newer": stats.left_newer++; break;
      case "right_newer": stats.right_newer++; break;
    }

    treeMap.set(rel, {
      name,
      relative_path: rel,
      is_directory: isDir,
      status,
      left_size: leftSize,
      right_size: rightSize,
      left_modified: leftModified,
      right_modified: rightModified,
      left_path: leftFile ? `file://${rel}` : null,
      right_path: rightFile ? `file://${rel}` : null,
      children: [],
      has_children: false,
      left_crc: null,
      right_crc: null,
    });
  }

  const dirs = new Set<string>();
  for (const rel of allPaths) {
    const parts = rel.split("/");
    for (let i = 1; i < parts.length; i++) {
      dirs.add(parts.slice(0, i).join("/"));
    }
  }
  for (const dir of dirs) {
    if (treeMap.has(dir)) continue;
    const name = dir.split("/").pop() ?? dir;
    treeMap.set(dir, {
      name,
      relative_path: dir,
      is_directory: true,
      status: "folder_equal",
      left_size: null,
      right_size: null,
      left_modified: null,
      right_modified: null,
      left_path: null,
      right_path: null,
      children: [],
      has_children: true,
      left_crc: null,
      right_crc: null,
    });
    stats.folders_compared++;
  }

  const rootEntries: FolderEntry[] = [];
  const dirChildren = new Map<string, FolderEntry[]>();

  for (const [rel, entry] of treeMap) {
    const parent = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
    if (parent === "") {
      rootEntries.push(entry);
    } else {
      if (!dirChildren.has(parent)) dirChildren.set(parent, []);
      dirChildren.get(parent)!.push(entry);
    }
  }

  function attachChildren(entries: FolderEntry[]) {
    for (const entry of entries) {
      if (entry.is_directory || dirChildren.has(entry.relative_path)) {
        const children = dirChildren.get(entry.relative_path) ?? [];
        children.sort((a, b) =>
          b.is_directory === a.is_directory
            ? a.name.localeCompare(b.name)
            : b.is_directory
            ? 1
            : -1
        );
        entry.children = children;
        entry.has_children = children.length > 0;
        attachChildren(children);
      }
    }
  }

  rootEntries.sort((a, b) =>
    b.is_directory === a.is_directory
      ? a.name.localeCompare(b.name)
      : b.is_directory
      ? 1
      : -1
  );
  attachChildren(rootEntries);

  return { entries: rootEntries, stats };
}

export async function browserCompareFolders(
  leftPath: string,
  rightPath: string,
  options?: FolderCompareOptions
): Promise<FolderCompareResult> {
  const opts = options ?? {
    compare_contents: false,
    include_hidden: true,
    include_subfolders: true,
    file_filter: null,
    exclude_filter: null,
    respect_case: false,
  };
  const leftFiles = getStoredDirFiles(leftPath);
  const rightFiles = getStoredDirFiles(rightPath);
  if (!leftFiles) throw new Error(`Cannot read folder: ${leftPath}`);
  if (!rightFiles) throw new Error(`Cannot read folder: ${rightPath}`);

  const filteredLeft = new Map<string, File>();
  const filteredRight = new Map<string, File>();

  const filterFn = (name: string): boolean => {
    if (!opts.include_hidden && name.startsWith(".")) return false;
    if (opts.exclude_filter) {
      const patterns = opts.exclude_filter.split(";").map((s) => s.trim());
      for (const p of patterns) {
        if (globMatch(p, name)) return false;
      }
    }
    return true;
  };

  for (const [path, file] of leftFiles) {
    const name = path.split("/").pop() ?? path;
    if (filterFn(name)) filteredLeft.set(path, file);
  }
  for (const [path, file] of rightFiles) {
    const name = path.split("/").pop() ?? path;
    if (filterFn(name)) filteredRight.set(path, file);
  }

  return buildFolderTree(filteredLeft, filteredRight, opts);
}

function globMatch(pattern: string, text: string): boolean {
  const regex = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${regex}$`).test(text);
}

export async function browserCopyToSide(
  _sourcePath: string,
  _targetPath: string,
  _isDirectory: boolean,
  _overwrite: boolean
): Promise<void> {
  throw new Error("Copy operations require the desktop app (Tauri). File System Access API write permissions needed.");
}

export async function browserDeleteEntry(
  _path: string,
  _isDirectory: boolean
): Promise<void> {
  throw new Error("Delete operations require the desktop app (Tauri).");
}

export async function browserSyncFolders(
  _leftPath: string,
  _rightPath: string,
  _direction: string
): Promise<void> {
  throw new Error("Sync operations require the desktop app (Tauri).");
}

export async function browserCompareHexFiles(
  leftPath: string,
  rightPath: string,
  maxBytes?: number
): Promise<HexCompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read file: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read file: ${rightPath}`);
  const leftBuf = await leftFile.arrayBuffer();
  const rightBuf = await rightFile.arrayBuffer();
  const left = new Uint8Array(leftBuf);
  const right = new Uint8Array(rightBuf);
  const limit = maxBytes ?? 10 * 1024 * 1024;
  return browserCompareHex(
    Array.from(left.slice(0, limit)),
    Array.from(right.slice(0, limit)),
    left.length,
    right.length
  );
}

export async function browserCompareHex(
  left: number[],
  right: number[],
  leftSize?: number,
  rightSize?: number
): Promise<HexCompareResult> {
  const maxLen = Math.max(left.length, right.length);
  const blocks: HexDiffBlock[] = [];
  let totalDiffs = 0;
  let i = 0;
  while (i < maxLen) {
    if (left[i] === right[i]) {
      i++;
      continue;
    }
    const start = i;
    const leftBytes: number[] = [];
    const rightBytes: number[] = [];
    while (i < maxLen && left[i] !== right[i]) {
      if (i < left.length) leftBytes.push(left[i]);
      if (i < right.length) rightBytes.push(right[i]);
      i++;
    }
    const length = Math.max(leftBytes.length, rightBytes.length);
    totalDiffs += length;
    blocks.push({ offset: start, length, left_bytes: leftBytes, right_bytes: rightBytes });
  }
  return {
    left_size: leftSize ?? left.length,
    right_size: rightSize ?? right.length,
    blocks,
    total_diffs: totalDiffs,
  };
}

function parseCsv(text: string, delimiter: string): { headers: string[]; rows: string[][] } {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (lines.length === 0) return { headers: [], rows: [] };
  const headers = splitCsvLine(lines[0], delimiter);
  const rows = lines.slice(1).map((l) => splitCsvLine(l, delimiter));
  return { headers, rows };
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current);
  return result;
}

export async function browserCompareTableFiles(
  leftPath: string,
  rightPath: string,
  options?: TableCompareOptions
): Promise<TableCompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read file: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read file: ${rightPath}`);
  const leftText = await leftFile.text();
  const rightText = await rightFile.text();
  const delimiter = options?.delimiter ?? ",";
  const leftParsed = parseCsv(leftText, delimiter);
  const rightParsed = parseCsv(rightText, delimiter);
  return browserCompareTables(
    leftParsed.headers,
    leftParsed.rows,
    rightParsed.headers,
    rightParsed.rows,
    options
  );
}

export async function browserCompareTables(
  leftHeaders: string[],
  leftRows: string[][],
  rightHeaders: string[],
  rightRows: string[][],
  options?: TableCompareOptions
): Promise<TableCompareResult> {
  const opts = options ?? {
    key_column: null,
    ignore_case: false,
    ignore_whitespace: false,
    delimiter: ",",
    align_by_name: false,
  };
  const maxCols = Math.max(leftHeaders.length, rightHeaders.length);
  const headers: string[] = [];
  for (let i = 0; i < maxCols; i++) {
    headers.push(leftHeaders[i] ?? rightHeaders[i] ?? `Column ${i + 1}`);
  }

  const norm = (s: string): string => {
    let v = s;
    if (opts.ignore_whitespace) v = v.replace(/\s+/g, " ").trim();
    if (opts.ignore_case) v = v.toLowerCase();
    return v;
  };

  const rows: TableRow[] = [];
  let diffCount = 0;

  if (opts.key_column !== null && opts.key_column !== undefined) {
    const leftMap = new Map<string, [number, string[]]>();
    leftRows.forEach((row, i) => {
      const key = norm(row[opts.key_column!] ?? "");
      leftMap.set(key, [i, row]);
    });
    const rightMap = new Map<string, [number, string[]]>();
    rightRows.forEach((row, i) => {
      const key = norm(row[opts.key_column!] ?? "");
      rightMap.set(key, [i, row]);
    });
    const allKeys = new Set([...leftMap.keys(), ...rightMap.keys()]);
    for (const key of allKeys) {
      const leftEntry = leftMap.get(key);
      const rightEntry = rightMap.get(key);
      if (leftEntry && rightEntry) {
        const cells: TableCell[] = [];
        let rowDiff = false;
        for (let c = 0; c < maxCols; c++) {
          const lv = leftEntry[1][c] ?? "";
          const rv = rightEntry[1][c] ?? "";
          const status: CellStatus = norm(lv) === norm(rv) ? "equal" : "different";
          if (status === "different") rowDiff = true;
          cells.push({ value: `${lv}\n${rv}`, status });
        }
        if (rowDiff) diffCount++;
        rows.push({
          left_row_number: leftEntry[0] + 1,
          right_row_number: rightEntry[0] + 1,
          cells,
          row_status: rowDiff ? "different" : "equal",
        });
      } else if (leftEntry) {
        const cells: TableCell[] = [];
        for (let c = 0; c < maxCols; c++) {
          cells.push({ value: `${leftEntry[1][c] ?? ""}\n`, status: "left_only" });
        }
        diffCount++;
        rows.push({
          left_row_number: leftEntry[0] + 1,
          right_row_number: null,
          cells,
          row_status: "left_only",
        });
      } else if (rightEntry) {
        const cells: TableCell[] = [];
        for (let c = 0; c < maxCols; c++) {
          cells.push({ value: `\n${rightEntry[1][c] ?? ""}`, status: "right_only" });
        }
        diffCount++;
        rows.push({
          left_row_number: null,
          right_row_number: rightEntry[0] + 1,
          cells,
          row_status: "right_only",
        });
      }
    }
  } else {
    const maxRows = Math.max(leftRows.length, rightRows.length);
    for (let i = 0; i < maxRows; i++) {
      const lrow = leftRows[i];
      const rrow = rightRows[i];
      const cells: TableCell[] = [];
      let rowDiff = false;
      for (let c = 0; c < maxCols; c++) {
        const lv = lrow?.[c] ?? "";
        const rv = rrow?.[c] ?? "";
        let status: CellStatus = "equal";
        if (lrow && rrow) {
          status = norm(lv) === norm(rv) ? "equal" : "different";
        } else if (lrow) {
          status = "left_only";
        } else if (rrow) {
          status = "right_only";
        }
        if (status !== "equal") rowDiff = true;
        cells.push({ value: `${lv}\n${rv}`, status });
      }
      if (rowDiff) diffCount++;
      let rowStatus: RowStatus = "equal";
      if (lrow && rrow) rowStatus = rowDiff ? "different" : "equal";
      else if (lrow) rowStatus = "left_only";
      else if (rrow) rowStatus = "right_only";
      rows.push({
        left_row_number: lrow ? i + 1 : null,
        right_row_number: rrow ? i + 1 : null,
        cells,
        row_status: rowStatus,
      });
    }
  }

  const sheets: TableSheet[] = [{ name: "Sheet1", headers, rows }];
  return {
    sheets,
    left_row_count: leftRows.length,
    right_row_count: rightRows.length,
    diff_count: diffCount,
  };
}

export async function browserCompareImages(
  leftPath: string,
  rightPath: string,
  tolerance?: number
): Promise<ImageCompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read image: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read image: ${rightPath}`);

  const leftUrl = URL.createObjectURL(leftFile);
  const rightUrl = URL.createObjectURL(rightFile);

  const leftImg = await loadImage(leftUrl);
  const rightImg = await loadImage(rightUrl);

  const maxW = Math.max(leftImg.width, rightImg.width);
  const maxH = Math.max(leftImg.height, rightImg.height);

  const leftCanvas = document.createElement("canvas");
  leftCanvas.width = maxW;
  leftCanvas.height = maxH;
  const lCtx = leftCanvas.getContext("2d")!;
  lCtx.drawImage(leftImg, 0, 0);

  const rightCanvas = document.createElement("canvas");
  rightCanvas.width = maxW;
  rightCanvas.height = maxH;
  const rCtx = rightCanvas.getContext("2d")!;
  rCtx.drawImage(rightImg, 0, 0);

  const diffCanvas = document.createElement("canvas");
  diffCanvas.width = maxW;
  diffCanvas.height = maxH;
  const dCtx = diffCanvas.getContext("2d")!;
  dCtx.drawImage(leftImg, 0, 0);

  const leftData = lCtx.getImageData(0, 0, maxW, maxH);
  const rightData = rCtx.getImageData(0, 0, maxW, maxH);
  const diffData = dCtx.getImageData(0, 0, maxW, maxH);

  const tol = tolerance ?? 10;
  let diffCount = 0;
  for (let i = 0; i < leftData.data.length; i += 4) {
    const lr = leftData.data[i];
    const lg = leftData.data[i + 1];
    const lb = leftData.data[i + 2];
    const rr = rightData.data[i];
    const rg = rightData.data[i + 1];
    const rb = rightData.data[i + 2];
    if (Math.abs(lr - rr) > tol || Math.abs(lg - rg) > tol || Math.abs(lb - rb) > tol) {
      diffData.data[i] = 255;
      diffData.data[i + 1] = 0;
      diffData.data[i + 2] = 0;
      diffData.data[i + 3] = 255;
      diffCount++;
    } else {
      diffData.data[i] = 0;
      diffData.data[i + 1] = 255;
      diffData.data[i + 2] = 0;
      diffData.data[i + 3] = 255;
    }
  }
  dCtx.putImageData(diffData, 0, 0);

  const total = maxW * maxH;
  const percent = total > 0 ? (diffCount / total) * 100 : 0;

  return {
    left_width: leftImg.width,
    left_height: leftImg.height,
    right_width: rightImg.width,
    right_height: rightImg.height,
    left_data_url: leftCanvas.toDataURL("image/png"),
    right_data_url: rightCanvas.toDataURL("image/png"),
    diff_data_url: diffCanvas.toDataURL("image/png"),
    diff_pixel_count: diffCount,
    total_pixels: total,
    diff_percent: percent,
    left_format: leftFile.type || "unknown",
    right_format: rightFile.type || "unknown",
  };
}

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = reject;
    img.src = url;
  });
}

export async function browserCompareMedia(
  leftPath: string,
  rightPath: string
): Promise<MediaCompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read media: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read media: ${rightPath}`);

  const leftTags = await extractId3Tags(leftFile);
  const rightTags = await extractId3Tags(rightFile);

  const allKeys = new Set([...leftTags.keys(), ...rightTags.keys()]);
  const tags: MediaTag[] = [];
  let diffCount = 0;
  for (const key of allKeys) {
    const lv = leftTags.get(key) ?? null;
    const rv = rightTags.get(key) ?? null;
    const different = lv !== rv;
    if (different) diffCount++;
    tags.push({ key, left_value: lv, right_value: rv, different });
  }

  return {
    left_format: leftFile.type || leftFile.name.split(".").pop()?.toUpperCase() || "UNKNOWN",
    right_format: rightFile.type || rightFile.name.split(".").pop()?.toUpperCase() || "UNKNOWN",
    left_duration: null,
    right_duration: null,
    left_bitrate: null,
    right_bitrate: null,
    tags,
    tag_diff_count: diffCount,
  };
}

async function extractId3Tags(file: File): Promise<Map<string, string>> {
  const tags = new Map<string, string>();
  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.length < 10 || buf[0] !== 0x49 || buf[1] !== 0x44 || buf[2] !== 0x33) {
    return tags;
  }
  let pos = 10;
  while (pos + 10 < buf.length) {
    const frameId = String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
    if (buf[pos] === 0) break;
    const size =
      ((buf[pos + 4] & 0x7f) << 21) |
      ((buf[pos + 5] & 0x7f) << 14) |
      ((buf[pos + 6] & 0x7f) << 7) |
      (buf[pos + 7] & 0x7f);
    if (size === 0 || pos + 10 + size > buf.length) break;
    const encoding = buf[pos + 10];
    const body = buf.slice(pos + 11, pos + 10 + size);
    let text = "";
    if (encoding === 0 || encoding === 3) {
      text = new TextDecoder().decode(body).replace(/\0+$/, "");
    } else if (encoding === 1 || encoding === 2) {
      text = new TextDecoder("utf-16le").decode(body).replace(/\0+$/, "");
    }
    const keyMap: Record<string, string> = {
      TIT2: "Title",
      TPE1: "Artist",
      TALB: "Album",
      TYER: "Year",
      TDRC: "Year",
      TCON: "Genre",
      TRCK: "Track",
      TPE2: "Band",
      TCOM: "Composer",
      TPOS: "Disc",
      COMM: "Comment",
    };
    const key = keyMap[frameId] ?? frameId;
    tags.set(key, text);
    pos += 10 + size;
  }
  return tags;
}

export async function browserCompareVersions(
  leftPath: string,
  rightPath: string
): Promise<VersionCompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read file: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read file: ${rightPath}`);

  const leftInfo = await extractVersionInfo(leftFile);
  const rightInfo = await extractVersionInfo(rightFile);

  const allKeys = new Set([...leftInfo.keys(), ...rightInfo.keys()]);
  const fields: VersionField[] = [];
  let diffCount = 0;
  for (const key of allKeys) {
    const lv = leftInfo.get(key) ?? null;
    const rv = rightInfo.get(key) ?? null;
    const different = lv !== rv;
    if (different) diffCount++;
    fields.push({ key, left_value: lv, right_value: rv, different });
  }
  return { fields, diff_count: diffCount };
}

async function extractVersionInfo(file: File): Promise<Map<string, string>> {
  const info = new Map<string, string>();
  info.set("File Size", `${file.size} bytes`);
  info.set("Extension", file.name.split(".").pop()?.toUpperCase() ?? "");
  info.set("Last Modified", new Date(file.lastModified).toISOString());
  info.set("MIME Type", file.type || "unknown");

  const buf = new Uint8Array(await file.arrayBuffer());
  if (buf.length >= 64 && buf[0] === 0x4d && buf[1] === 0x5a) {
    info.set("Type", "PE (Windows Executable)");
    const sigOffset = buf[60] | (buf[61] << 8) | (buf[62] << 16) | (buf[63] << 24);
    if (sigOffset + 24 < buf.length) {
      const peSig = buf[sigOffset] | (buf[sigOffset + 1] << 8) | (buf[sigOffset + 2] << 16) | (buf[sigOffset + 3] << 24);
      if (peSig === 0x00004550) {
        info.set("Signature", "PE");
        const machine = buf[sigOffset + 4] | (buf[sigOffset + 5] << 8);
        const arch = machine === 0x14c ? "x86 (32-bit)" : machine === 0x8664 ? "x64 (64-bit)" : machine === 0xaa64 ? "ARM64" : "Unknown";
        info.set("Architecture", arch);
        const numSections = buf[sigOffset + 6] | (buf[sigOffset + 7] << 8);
        info.set("Sections", String(numSections));
      }
    }
  } else if (buf.length >= 4 && buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46) {
    info.set("Type", "ELF (Linux Executable)");
  } else if (buf.length >= 4 && buf[0] === 0xcf && buf[1] === 0xfa) {
    info.set("Type", "Mach-O 64 (macOS Executable)");
  } else {
    info.set("Type", "Unknown Format");
  }
  return info;
}

export async function browserCompareRegistry(
  leftPath: string,
  rightPath: string
): Promise<RegistryCompareResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read file: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read file: ${rightPath}`);
  const leftText = await leftFile.text();
  const rightText = await rightFile.text();
  const left = parseRegFile(leftText);
  const right = parseRegFile(rightText);

  const allKeys = new Set([...left.keys(), ...right.keys()]);
  const entries: RegistryEntry[] = [];
  let diffCount = 0;
  let leftOnly = 0;
  let rightOnly = 0;

  for (const key of allKeys) {
    const lv = left.get(key) ?? null;
    const rv = right.get(key) ?? null;
    const [keyPath, valueName] = key.includes("\\")
      ? [key.slice(0, key.lastIndexOf("\\")), key.slice(key.lastIndexOf("\\") + 1)]
      : ["", key];
    if (lv !== null && rv !== null) {
      const diff = lv !== rv;
      if (diff) diffCount++;
      entries.push({
        key_path: keyPath,
        value_name: valueName,
        left_value: lv,
        right_value: rv,
        different: diff,
        left_only: false,
        right_only: false,
      });
    } else if (lv !== null) {
      leftOnly++;
      entries.push({
        key_path: keyPath,
        value_name: valueName,
        left_value: lv,
        right_value: null,
        different: false,
        left_only: true,
        right_only: false,
      });
    } else if (rv !== null) {
      rightOnly++;
      entries.push({
        key_path: keyPath,
        value_name: valueName,
        left_value: null,
        right_value: rv,
        different: false,
        left_only: false,
        right_only: true,
      });
    }
  }

  return {
    entries,
    diff_count: diffCount,
    left_only_count: leftOnly,
    right_only_count: rightOnly,
  };
}

function parseRegFile(content: string): Map<string, string> {
  const map = new Map<string, string>();
  let currentKey = "";
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith(";") || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("Windows Registry") || trimmed.startsWith("REGEDIT4")) continue;
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      currentKey = trimmed.slice(1, -1);
      continue;
    }
    if (trimmed.startsWith('"') || trimmed.startsWith("@")) {
      const [name, value] = parseRegValue(trimmed);
      const fullKey = currentKey ? `${currentKey}\\${name}` : name;
      map.set(fullKey, value);
    }
  }
  return map;
}

function parseRegValue(line: string): [string, string] {
  if (line.startsWith("@")) {
    const value = line.slice(1).replace(/^=/, "").trim();
    return ["(Default)", value];
  }
  let i = 1;
  let name = "";
  while (i < line.length && line[i] !== '"') {
    if (line[i] === "\\") {
      i++;
      name += line[i] ?? "";
    } else {
      name += line[i];
    }
    i++;
  }
  const value = line.slice(i + 1).replace(/^=/, "").trim();
  return [name, value];
}

export async function browserMergeFiles(
  leftPath: string,
  rightPath: string,
  basePath?: string
): Promise<MergeResult> {
  const leftFile = getStoredFile(leftPath);
  const rightFile = getStoredFile(rightPath);
  if (!leftFile) throw new Error(`Cannot read file: ${leftPath}`);
  if (!rightFile) throw new Error(`Cannot read file: ${rightPath}`);
  const left = await leftFile.text();
  const right = await rightFile.text();
  let base = "";
  if (basePath) {
    const baseFile = getStoredFile(basePath);
    if (baseFile) base = await baseFile.text();
  }
  return browserMergeThreeWay(left, right, base);
}

export async function browserMergeThreeWay(
  left: string,
  right: string,
  base: string
): Promise<MergeResult> {
  const leftLines = left.split("\n");
  const rightLines = right.split("\n");
  const baseLines = base.split("\n");

  const leftChanges = diffLines(baseLines.join("\n"), leftLines.join("\n"));
  const rightChanges = diffLines(baseLines.join("\n"), rightLines.join("\n"));

  const leftModified = new Set<number>();
  let leftLine = 0;
  for (const part of leftChanges) {
    const partLines = part.value.split("\n");
    if (partLines[partLines.length - 1] === "") partLines.pop();
    if (part.removed) {
      leftModified.add(leftLine);
    }
    if (!part.removed) {
      leftLine += partLines.length;
    }
  }

  const lines: MergeLine[] = [];
  let conflictCount = 0;
  let resolvedCount = 0;
  let baseIdx = 0;
  let rightIdx = 0;

  for (const part of rightChanges) {
    const partLines = part.value.split("\n");
    if (partLines[partLines.length - 1] === "") partLines.pop();

    if (!part.added && !part.removed) {
      for (const _ of partLines) {
        const leftChanged = leftModified.has(baseIdx);
        const baseContent = baseLines[baseIdx] ?? "";
        const output = rightLines[rightIdx] ?? "";
        let changeType: MergeChangeType = "stable";
        if (leftChanged && output !== baseContent) {
          changeType = "conflict";
          conflictCount++;
        } else {
          resolvedCount++;
        }
        lines.push({
          left_number: leftChanged ? baseIdx + 1 : baseIdx + 1,
          base_number: baseIdx + 1,
          right_number: rightIdx + 1,
          left_content: leftLines[baseIdx] ?? null,
          base_content: baseContent,
          right_content: output,
          output,
          change_type: changeType,
          resolved: changeType !== "conflict",
        });
        baseIdx++;
        rightIdx++;
      }
    } else if (part.added) {
      for (const _ of partLines) {
        const output = rightLines[rightIdx] ?? "";
        lines.push({
          left_number: null,
          base_number: null,
          right_number: rightIdx + 1,
          left_content: null,
          base_content: null,
          right_content: output,
          output,
          change_type: "right_only",
          resolved: true,
        });
        resolvedCount++;
        rightIdx++;
      }
    } else if (part.removed) {
      for (const _ of partLines) {
        const leftChanged = leftModified.has(baseIdx);
        const baseContent = baseLines[baseIdx] ?? "";
        let changeType: MergeChangeType = "stable";
        if (leftChanged) {
          changeType = "conflict";
          conflictCount++;
        } else {
          resolvedCount++;
        }
        lines.push({
          left_number: null,
          base_number: baseIdx + 1,
          right_number: null,
          left_content: leftChanged ? (leftLines[baseIdx] ?? null) : null,
          base_content: baseContent,
          right_content: null,
          output: "",
          change_type: changeType,
          resolved: changeType !== "conflict",
        });
        baseIdx++;
      }
    }
  }

  return {
    lines,
    conflict_count: conflictCount,
    resolved_count: resolvedCount,
    total_lines: lines.length,
  };
}

export async function browserParsePatch(patchContent: string): Promise<PatchResult> {
  const files: PatchFile[] = [];
  let currentFile: PatchFile | null = null;
  let currentHunk: PatchHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  let additions = 0;
  let deletions = 0;

  for (const line of patchContent.split(/\r?\n/)) {
    if (line.startsWith("--- ")) {
      if (currentFile) files.push(currentFile);
      currentFile = {
        old_path: line.slice(4).split("\t")[0].trim(),
        new_path: "",
        hunks: [],
      };
      continue;
    }
    if (line.startsWith("+++ ")) {
      if (currentFile) {
        currentFile.new_path = line.slice(4).split("\t")[0].trim();
      } else {
        currentFile = { old_path: "", new_path: line.slice(4).split("\t")[0].trim(), hunks: [] };
      }
      continue;
    }
    if (line.startsWith("@@ ")) {
      if (currentHunk && currentFile) currentFile.hunks.push(currentHunk);
      const match = line.match(/@@ -(\d+),(\d+) \+(\d+),(\d+) @@/);
      if (match) {
        oldLine = parseInt(match[1]);
        newLine = parseInt(match[3]);
        currentHunk = {
          old_start: parseInt(match[1]),
          old_count: parseInt(match[2]),
          new_start: parseInt(match[3]),
          new_count: parseInt(match[4]),
          lines: [],
        };
      }
      continue;
    }
    if (currentHunk) {
      if (line.startsWith("+")) {
        currentHunk.lines.push({
          line_type: "added",
          content: line.slice(1),
          left_number: null,
          right_number: newLine,
        });
        newLine++;
        additions++;
      } else if (line.startsWith("-")) {
        currentHunk.lines.push({
          line_type: "removed",
          content: line.slice(1),
          left_number: oldLine,
          right_number: null,
        });
        oldLine++;
        deletions++;
      } else if (line.startsWith(" ") || line === "") {
        currentHunk.lines.push({
          line_type: "context",
          content: line === "" ? "" : line.slice(1),
          left_number: oldLine,
          right_number: newLine,
        });
        oldLine++;
        newLine++;
      } else if (line.startsWith("\\ No newline")) {
        currentHunk.lines.push({
          line_type: "no_newline",
          content: line,
          left_number: null,
          right_number: null,
        });
      }
    }
  }
  if (currentHunk && currentFile) currentFile.hunks.push(currentHunk);
  if (currentFile) files.push(currentFile);

  return { files, total_additions: additions, total_deletions: deletions };
}

export async function browserApplyPatch(
  originalContent: string,
  patchContent: string
): Promise<string> {
  const patch = await browserParsePatch(patchContent);
  let lines = originalContent.split("\n");

  for (const file of patch.files) {
    for (const hunk of file.hunks) {
      const newLines: string[] = [];
      let idx = hunk.old_start - 1;
      for (const line of hunk.lines) {
        if (line.line_type === "context") {
          if (idx < lines.length) newLines.push(lines[idx]);
          idx++;
        } else if (line.line_type === "removed") {
          idx++;
        } else if (line.line_type === "added") {
          newLines.push(line.content);
        }
      }
      const endIdx = idx;
      if (hunk.old_start > 0 && hunk.old_start - 1 <= lines.length) {
        lines = [...lines.slice(0, hunk.old_start - 1), ...newLines, ...lines.slice(endIdx)];
      }
    }
  }

  const result = lines.join("\n");
  return originalContent.endsWith("\n") ? result + "\n" : result;
}
