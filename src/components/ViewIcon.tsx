import {
  Archive,
  Binary,
  FileCode,
  FileDiff,
  FileText,
  FolderGit2,
  FolderTree,
  GitMerge,
  Image,
  RefreshCw,
  Table,
  type LucideIcon,
} from "lucide-react";

const ICON_MAP: Record<string, LucideIcon> = {
  FolderTree,
  FileText,
  GitMerge,
  Binary,
  Table,
  Image,
  FileDiff,
  Archive,
  FileCode,
  FolderGit2,
  RefreshCw,
};

export function resolveViewIcon(name: string): LucideIcon {
  return ICON_MAP[name] ?? FileText;
}

export function ViewIcon({
  name,
  size = 16,
  className,
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  const Icon = resolveViewIcon(name);
  return <Icon size={size} className={className} />;
}

const TILE_BG_BY_COLOR: Record<string, string> = {
  "text-tc-blue": "bg-tc-blue/10 text-tc-blue",
  "text-tc-equal": "bg-tc-equal/10 text-tc-equal",
  "text-tc-diff": "bg-tc-diff/10 text-tc-diff",
  "text-tc-accent": "bg-tc-accent/10 text-tc-accent",
};

export function viewTileBg(color?: string): string {
  return (color && TILE_BG_BY_COLOR[color]) ?? "bg-tc-blue/10 text-tc-blue";
}
