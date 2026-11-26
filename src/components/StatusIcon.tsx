import type { EntryStatus } from "@/types";
import {
  FileCheck,
  FileDiff,
  FileMinus,
  FilePlus,
  FileQuestion,
  FolderCheck,
  FolderX,
  FolderMinus,
  FolderPlus,
  Clock,
  AlertTriangle,
  Link2,
} from "lucide-react";
import { clsx } from "clsx";

const iconMap: Record<EntryStatus, { icon: React.ElementType; color: string; label: string }> = {
  equal: { icon: FileCheck, color: "text-bc-equal", label: "Equal" },
  different: { icon: FileDiff, color: "text-bc-diff", label: "Different" },
  left_only: { icon: FileMinus, color: "text-bc-left", label: "Left Only" },
  right_only: { icon: FilePlus, color: "text-bc-right", label: "Right Only" },
  left_newer: { icon: Clock, color: "text-bc-newer", label: "Left Newer" },
  right_newer: { icon: Clock, color: "text-bc-newer", label: "Right Newer" },
  unknown: { icon: FileQuestion, color: "text-bc-text-muted", label: "Unknown" },
  error: { icon: AlertTriangle, color: "text-red-500", label: "Error" },
  link: { icon: Link2, color: "text-bc-blue", label: "Symbolic Link" },
  folder_equal: { icon: FolderCheck, color: "text-bc-equal", label: "Folder Equal" },
  folder_different: { icon: FolderX, color: "text-bc-diff", label: "Folder Different" },
  folder_left_only: { icon: FolderMinus, color: "text-bc-left", label: "Folder Left Only" },
  folder_right_only: { icon: FolderPlus, color: "text-bc-right", label: "Folder Right Only" },
  folder_error: { icon: AlertTriangle, color: "text-red-500", label: "Folder Error" },
};

export function StatusIcon({
  status,
  size = 16,
  title,
}: {
  status: EntryStatus;
  size?: number;
  title?: string;
}) {
  const entry = iconMap[status] ?? { icon: FileDiff, color: "text-bc-text-muted", label: "Unknown" };
  const { icon: Icon, color, label } = entry;
  return (
    <span className={clsx("inline-flex items-center justify-center", color)} title={title ?? label}>
      <Icon size={size} />
    </span>
  );
}

export function getStatusColor(status: EntryStatus): string {
  return iconMap[status]?.color ?? "text-bc-text-muted";
}

export function getStatusLabel(status: EntryStatus): string {
  return iconMap[status]?.label ?? "Unknown";
}
