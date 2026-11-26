import type { CompareMode } from "./request";

/**
 * Extension point for the Application Command System (#31), Folder selection (#36),
 * and OS integration (#28).
 *
 * Declares typed compare-launcher and file-info commands without implementing #31.
 */
export interface LauncherCommandDescriptor {
  id:
    | "compare.new"
    | "compare.files"
    | "compare.folders"
    | "compare.merge"
    | "compare.swapSides"
    | "fileInfo.inspect";
  label: string;
  shortcut?: string;
  mode?: CompareMode;
}

export const LAUNCHER_COMMAND_DESCRIPTORS: readonly LauncherCommandDescriptor[] = [
  {
    id: "compare.new",
    label: "New Comparison…",
    shortcut: "Mod+N",
  },
  {
    id: "compare.files",
    label: "Compare Files…",
    mode: "files",
  },
  {
    id: "compare.folders",
    label: "Compare Folders…",
    mode: "folders",
  },
  {
    id: "compare.merge",
    label: "New Merge…",
    mode: "merge",
  },
  {
    id: "compare.swapSides",
    label: "Swap Sides",
    shortcut: "Alt+S",
  },
  {
    id: "fileInfo.inspect",
    label: "File Info…",
    shortcut: "Mod+I",
  },
] as const;

export interface LauncherCommandHandlers {
  openCompare: (mode?: CompareMode) => void;
  swapSides?: () => void;
  openFileInfo: () => void;
}

export function executeLauncherCommand(
  id: LauncherCommandDescriptor["id"],
  handlers: LauncherCommandHandlers
): void {
  switch (id) {
    case "compare.new":
      handlers.openCompare();
      return;
    case "compare.files":
      handlers.openCompare("files");
      return;
    case "compare.folders":
      handlers.openCompare("folders");
      return;
    case "compare.merge":
      handlers.openCompare("merge");
      return;
    case "compare.swapSides":
      handlers.swapSides?.();
      return;
    case "fileInfo.inspect":
      handlers.openFileInfo();
      return;
  }
}
