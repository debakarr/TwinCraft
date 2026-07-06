import type { EntryStatus } from "@/types";
import {
  FileCheck,
  FileDiff,
  FileMinus,
  FilePlus,
  ArrowLeftRight,
  FolderCheck,
  FolderX,
  FolderMinus,
  FolderPlus,
  AlertTriangle,
  Clock,
} from "lucide-react";
import { clsx } from "clsx";

const iconMap: Record<EntryStatus, { icon: React.ElementType; color: string; label: string }> = {
  equal: { icon: FileCheck, color: "text-bc-equal", label: "Equal" },
  different: { icon: FileDiff, color: "text-bc-diff", label: "Different" },
  left_only: { icon: FileMinus, color: "text-bc-left", label: "Left Only" },
  right_only: { icon: FilePlus, color: "text-bc-right", label: "Right Only" },
  left_newer: { icon: Clock, color: "text-bc-newer", label: "Left Newer" },
  right_newer: { icon: Clock, color: "text-bc-newer", label: "Right Newer" },
  left_orphan: { icon: FileMinus, color: "text-bc-left", label: "Left Orphan" },
  right_orphan: { icon: FilePlus, color: "text-bc-right", label: "Right Orphan" },
  folder_equal: { icon: FolderCheck, color: "text-bc-equal", label: "Folder Equal" },
  folder_different: { icon: FolderX, color: "text-bc-diff", label: "Folder Different" },
  folder_left_only: { icon: FolderMinus, color: "text-bc-left", label: "Folder Left Only" },
  folder_right_only: { icon: FolderPlus, color: "text-bc-right", label: "Folder Right Only" },
  skipped: { icon: ArrowLeftRight, color: "text-bc-text-muted", label: "Skipped" },
  error: { icon: AlertTriangle, color: "text-bc-conflict", label: "Error" },
};

export function StatusIcon({ status, size = 16 }: { status: EntryStatus; size?: number }) {
  const { icon: Icon, color, label } = iconMap[status] ?? iconMap.error;
  return (
    <span className={clsx("inline-flex items-center justify-center", color)} title={label}>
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
