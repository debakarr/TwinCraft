import type { ComparisonType } from "@/types";
import { FileText, GitMerge, FolderTree, type LucideIcon } from "lucide-react";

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
    description: "Three-way merge with conflict resolution",
  },
];

export function getComparisonTypeInfo(type: ComparisonType): ComparisonTypeInfo {
  return comparisonTypes.find((c) => c.type === type) ?? comparisonTypes[0];
}
