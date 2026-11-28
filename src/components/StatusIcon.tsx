import type { EntryStatus } from "@/types";
import {
  getStatusDefinition,
  type ContentMethodBadge,
  type StatusIconId,
} from "@/lib/folder/status";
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
  FolderSymlink,
  ArrowUpLeft,
  ArrowUpRight,
  AlertTriangle,
  ShieldAlert,
  Link2,
} from "lucide-react";
import { clsx } from "clsx";

const ICON_COMPONENTS: Record<StatusIconId, React.ElementType> = {
  equal: FileCheck,
  different: FileDiff,
  left_newer: ArrowUpLeft,
  right_newer: ArrowUpRight,
  left_only: FileMinus,
  right_only: FilePlus,
  unknown: FileQuestion,
  error: AlertTriangle,
  link: Link2,
  folder_equal: FolderCheck,
  folder_different: FolderX,
  folder_left_only: FolderMinus,
  folder_right_only: FolderPlus,
  folder_error: ShieldAlert,
  folder_link: FolderSymlink,
};

export interface StatusIconProps {
  status: EntryStatus;
  size?: number;
  title?: string;
  showLabel?: boolean;
  methodBadge?: ContentMethodBadge | null;
  className?: string;
}

export function StatusIcon({
  status,
  size = 16,
  title,
  showLabel = false,
  methodBadge = null,
  className,
}: StatusIconProps) {
  const def = getStatusDefinition(status);
  const Icon = ICON_COMPONENTS[def.iconId] ?? FileQuestion;
  const tooltip = title ?? def.label;

  return (
    <span
      className={clsx("inline-flex items-center gap-1", def.colorClass, className)}
      title={tooltip}
      role="img"
      aria-label={tooltip}
      data-status={status}
    >
      <Icon size={size} aria-hidden="true" className="shrink-0" />
      {showLabel && (
        <span className="truncate text-[11px] font-medium leading-none">{def.shortLabel}</span>
      )}
      {methodBadge && (
        <span
          data-testid="status-method-badge"
          className="rounded border border-current/30 bg-current/5 px-1 py-px font-mono text-[9px] font-semibold leading-none tracking-tight"
        >
          {methodBadge}
        </span>
      )}
    </span>
  );
}

export function getStatusColor(status: EntryStatus): string {
  return getStatusDefinition(status).colorClass;
}

export function getStatusLabel(status: EntryStatus): string {
  return getStatusDefinition(status).label;
}
