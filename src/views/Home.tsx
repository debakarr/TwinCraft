import { useState } from "react";
import { useAppStore } from "@/stores/appStore";
import { comparisonTypes, getComparisonTypeInfo } from "@/components/comparisonTypes";
import { PathPicker } from "@/components/PathPicker";
import { ThemeToggle } from "@/components/ThemeToggle";
import { isMac } from "@/lib/platform";
import { displayName, getStoredEntry, isStoredKey } from "@/lib/fileStore";
import { Star, Clock, X, ArrowRight, TriangleAlert } from "lucide-react";
import { clsx } from "clsx";
import type { ComparisonType, Session } from "@/types";

const tileBg: Record<ComparisonType, string> = {
  folder: "bg-bc-blue/10 text-bc-blue",
  text: "bg-bc-equal/10 text-bc-equal",
  merge: "bg-bc-diff/10 text-bc-diff",
};

/**
 * False when any of the session's picked files/folders is a mem:// key that
 * no longer resolves (e.g. browser storage was cleared or persistence
 * failed). Such sessions still open — the views show a "pick again" banner
 * — but they're badged so the user knows a re-pick is needed.
 */
function sessionAlive(s: Session): boolean {
  for (const k of [s.left_path, s.right_path, s.base_path]) {
    if (k && isStoredKey(k) && !getStoredEntry(k)) return false;
  }
  return true;
}

export function Home() {
  const { sessions, openComparison, addSession, removeSession } = useAppStore();
  const [selectedType, setSelectedType] = useState<ComparisonType>("folder");
  const [left, setLeft] = useState("");
  const [right, setRight] = useState("");
  const [base, setBase] = useState("");

  const info = getComparisonTypeInfo(selectedType);
  const needsBase = selectedType === "merge";
  const isFolder = selectedType === "folder";
  const pickerType = isFolder ? "folder" : "file";

  const handleOpen = () => {
    if (!left && !right) return;
    openComparison(selectedType, { left, right, base: needsBase ? base : undefined });
    addSession({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: `${info.label}`,
      type: selectedType,
      left_path: left,
      right_path: right,
      base_path: needsBase ? base : undefined,
      created: Date.now(),
      modified: Date.now(),
    });
  };

  const handleOpenSession = (s: (typeof sessions)[0]) => {
    openComparison(s.type, {
      left: s.left_path ?? "",
      right: s.right_path ?? "",
      base: s.base_path,
    });
  };

  const favoriteSessions = sessions.slice(0, 8);
  const recentSessions = sessions.slice(0, 12);

  return (
    <div className="flex flex-col h-full bg-bc-bg text-bc-text">
      {/* Top bar — drag region on macOS, inset for traffic lights.
          No backdrop-filter: it breaks -webkit-app-region: drag in Electron. */}
      <div
        className={clsx(
          "app-drag flex items-center justify-between px-4 py-2 border-b border-bc-border bg-bc-panel select-none",
          isMac() && "pl-[76px]"
        )}
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-bc-blue to-bc-accent shadow-md shadow-bc-blue/30">
            <img src="./diverge.svg" alt="logo" className="w-6 h-6 rounded-md" />
          </div>
          <span className="text-[15px] font-semibold tracking-tight">Diverge</span>
          <span className="rounded-full border border-bc-border bg-bc-panel px-2 py-0.5 text-[10px] font-medium text-bc-text-muted">
            v{__APP_VERSION__}
          </span>
        </div>
        <ThemeToggle size={18} />
      </div>

      <div className="flex flex-1 overflow-hidden">
        {/* Left: hero + comparison types + paths */}
        <div className="flex-1 overflow-auto p-8">
          <div className="max-w-2xl animate-slide-in">
            <h1 className="text-2xl font-bold tracking-tight">
              New <span className="gradient-text">Comparison</span>
            </h1>
            <p className="mt-1 text-sm text-bc-text-muted">
              Pick what you want to compare — folders, files, or a three-way merge.
            </p>
          </div>

          <div className="mt-6 grid max-w-2xl grid-cols-3 gap-3">
            {comparisonTypes.map((c) => {
              const Icon = c.icon;
              const isActive = selectedType === c.type;
              return (
                <button
                  key={c.type}
                  onClick={() => setSelectedType(c.type)}
                  className={clsx(
                    "card-lift flex flex-col items-start gap-3 rounded-xl border p-4 text-left",
                    isActive
                      ? "border-bc-blue/50 bg-bc-blue/5 ring-2 ring-bc-blue/20"
                      : "border-bc-border bg-bc-panel/60 hover:border-bc-blue/40"
                  )}
                >
                  <div
                    className={clsx(
                      "flex h-10 w-10 items-center justify-center rounded-lg transition-transform group-hover:scale-105",
                      tileBg[c.type]
                    )}
                  >
                    <Icon size={20} />
                  </div>
                  <div>
                    <div className="text-sm font-semibold">{c.label}</div>
                    <div className="mt-0.5 text-xs leading-snug text-bc-text-muted">{c.description}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Path inputs */}
          <div className="mt-5 max-w-2xl rounded-xl border border-bc-border bg-bc-panel/60 p-5 shadow-sm">
            <div className="mb-4 flex items-center gap-2">
              <div className={clsx("flex h-7 w-7 items-center justify-center rounded-md", tileBg[selectedType])}>
                <info.icon size={15} />
              </div>
              <h3 className="text-sm font-semibold">{info.label}</h3>
            </div>
            <div className="space-y-2.5">
              <PathPicker label="Left" value={left} onChange={setLeft} type={pickerType} />
              {needsBase && (
                <PathPicker label="Base" value={base} onChange={setBase} type={pickerType} />
              )}
              <PathPicker label="Right" value={right} onChange={setRight} type={pickerType} />
            </div>
            <button
              onClick={handleOpen}
              disabled={!left && !right}
              className="btn-primary mt-4 flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white"
            >
              Compare <ArrowRight size={16} />
            </button>
          </div>
        </div>

        {/* Right: Saved & recent sessions */}
        <div className="w-72 shrink-0 space-y-5 overflow-auto border-l border-bc-border bg-bc-panel/40 p-4 backdrop-blur-sm">
          <div>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-bc-text-muted">
              <Star size={12} /> Saved Sessions
            </h3>
            {favoriteSessions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-bc-border px-3 py-4 text-center text-xs italic text-bc-text-muted">
                No saved sessions yet
              </p>
            ) : (
              <div className="space-y-1">
                {favoriteSessions.map((s) => {
                  const Info = getComparisonTypeInfo(s.type);
                  const Icon = Info.icon;
                  const alive = sessionAlive(s);
                  return (
                    <div
                      key={s.id}
                      className={clsx(
                        "group flex cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-bc-border hover:bg-bc-panel",
                        !alive && "opacity-60"
                      )}
                      onClick={() => handleOpenSession(s)}
                      title={alive ? undefined : "Files from a previous session — you'll be asked to pick them again"}
                    >
                      <div className={clsx("flex h-6 w-6 shrink-0 items-center justify-center rounded-md", tileBg[s.type])}>
                        <Icon size={13} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1 truncate text-xs font-medium">
                          <span className="truncate">{s.name}</span>
                          {!alive && (
                            <span className="flex shrink-0 items-center gap-0.5 rounded bg-amber-100 px-1 py-px text-[9px] font-semibold uppercase tracking-wide text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                              <TriangleAlert size={9} /> re-pick
                            </span>
                          )}
                        </div>
                        <div className="truncate text-[10px] text-bc-text-muted">{s.left_path ? displayName(s.left_path) : "—"}</div>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          removeSession(s.id);
                        }}
                        className="rounded p-0.5 text-bc-text-muted opacity-0 transition-opacity hover:text-bc-diff group-hover:opacity-100"
                      >
                        <X size={12} />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div>
            <h3 className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-bc-text-muted">
              <Clock size={12} /> Recent
            </h3>
            {recentSessions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-bc-border px-3 py-4 text-center text-xs italic text-bc-text-muted">
                No recent comparisons
              </p>
            ) : (
              <div className="space-y-1">
                {recentSessions.slice(0, 6).map((s) => {
                  const Info = getComparisonTypeInfo(s.type);
                  const Icon = Info.icon;
                  const alive = sessionAlive(s);
                  return (
                    <div
                      key={s.id}
                      className={clsx(
                        "flex cursor-pointer items-center gap-2 rounded-lg border border-transparent px-2 py-1.5 transition-colors hover:border-bc-border hover:bg-bc-panel",
                        !alive && "opacity-60"
                      )}
                      onClick={() => handleOpenSession(s)}
                      title={alive ? undefined : "Files from a previous session — you'll be asked to pick them again"}
                    >
                      <div className={clsx("flex h-5 w-5 shrink-0 items-center justify-center rounded", tileBg[s.type])}>
                        <Icon size={11} />
                      </div>
                      <span className="flex-1 truncate text-xs">{s.name}</span>
                      <span className="text-[10px] text-bc-text-muted">
                        {new Date(s.modified).toLocaleDateString()}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
