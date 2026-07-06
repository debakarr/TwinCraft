import type { ComparisonType } from "@/types";
import {
  FileText,
  GitMerge,
  FolderTree,
  RefreshCw,
  Table,
  Binary,
  Image,
  Music,
  Box,
  Database,
  FileDiff,
  type LucideIcon,
} from "lucide-react";

interface ComparisonTypeInfo {
  type: ComparisonType;
  label: string;
  icon: LucideIcon;
  color: string;
  description: string;
}

export const comparisonTypes: ComparisonTypeInfo[] = [
  {
    type: "folder",
    label: "Folder Compare",
    icon: FolderTree,
    color: "text-bc-blue",
    description: "Compare two folders side by side",
  },
  {
    type: "text",
    label: "Text Compare",
    icon: FileText,
    color: "text-bc-equal",
    description: "Compare text files line by line",
  },
  {
    type: "merge",
    label: "Text Merge",
    icon: GitMerge,
    color: "text-bc-diff",
    description: "Three-way merge of text files",
  },
  {
    type: "sync",
    label: "Folder Sync",
    icon: RefreshCw,
    color: "text-bc-right",
    description: "Synchronize folder contents",
  },
  {
    type: "table",
    label: "Table Compare",
    icon: Table,
    color: "text-bc-newer",
    description: "Compare CSV and table data",
  },
  {
    type: "hex",
    label: "Hex Compare",
    icon: Binary,
    color: "text-bc-left",
    description: "Compare binary files byte by byte",
  },
  {
    type: "picture",
    label: "Picture Compare",
    icon: Image,
    color: "text-bc-diff",
    description: "Compare images pixel by pixel",
  },
  {
    type: "media",
    label: "Media Compare",
    icon: Music,
    color: "text-bc-blue",
    description: "Compare audio/media metadata",
  },
  {
    type: "version",
    label: "Version Compare",
    icon: Box,
    color: "text-bc-equal",
    description: "Compare executable version info",
  },
  {
    type: "registry",
    label: "Registry Compare",
    icon: Database,
    color: "text-bc-right",
    description: "Compare .reg registry files",
  },
  {
    type: "patch",
    label: "Text Patch",
    icon: FileDiff,
    color: "text-bc-newer",
    description: "View and apply patch files",
  },
];

export function getComparisonTypeInfo(type: ComparisonType): ComparisonTypeInfo {
  return comparisonTypes.find((c) => c.type === type) ?? comparisonTypes[0];
}
