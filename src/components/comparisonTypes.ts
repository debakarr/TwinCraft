import { getView, listViews, type ViewKind } from "@/lib/views";
import { resolveViewIcon } from "@/components/ViewIcon";
import type { LucideIcon } from "lucide-react";

export interface ComparisonTypeInfo {
  type: ViewKind;
  label: string;
  icon: LucideIcon;
  color: string;
  description: string;
}

/** @deprecated Read views from `@/lib/views` (`listViews` / `getView`) directly. */
export function getComparisonTypeInfo(type: ViewKind): ComparisonTypeInfo {
  const def = getView(type, { includeDisabled: true }) ?? listViews({ showOnHome: true })[0];
  return {
    type: def.kind,
    label: def.label,
    icon: resolveViewIcon(def.icon),
    color: def.color ?? "text-bc-blue",
    description: def.description,
  };
}
