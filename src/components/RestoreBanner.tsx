import { TriangleAlert } from "lucide-react";

export function RestoreBanner({ names }: { names: string[] }) {
  if (names.length === 0) return null;
  return (
    <div className="flex items-start gap-2 border-b border-amber-300/60 bg-amber-50 px-4 py-2 text-xs text-amber-900 dark:border-amber-700/40 dark:bg-amber-950/40 dark:text-amber-200">
      <TriangleAlert size={14} className="mt-0.5 shrink-0" />
      <span>
        Couldn&apos;t restore <span className="font-mono font-medium">{names.join(", ")}</span>{" "}
        from the previous session (browser storage was cleared or unavailable). Pick{" "}
        {names.length === 1 ? "it" : "them"} again with Browse above — nothing else needs
        reloading.
      </span>
    </div>
  );
}
