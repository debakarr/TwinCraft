import { useState, useMemo } from "react";
import { useAppStore } from "@/stores/appStore";
import {
  createSession,
  getView,
  listViews,
  makeSessionInput,
  ViewResolutionError,
  type InputSlot,
  type SessionInput,
  type ViewKind,
} from "@/lib/views";
import { ViewIcon, viewTileBg } from "@/components/ViewIcon";
import { PathPicker } from "@/components/PathPicker";
import { ThemeToggle } from "@/components/ThemeToggle";
import { isMac } from "@/lib/platform";
import { displayName, getStoredEntry, isStoredKey } from "@/lib/fileStore";
import { Star, Clock, X, ArrowRight, TriangleAlert } from "lucide-react";
import { clsx } from "clsx";
import type { Session } from "@/types";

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
  const { sessions, openSession, addSession, removeSession } = useAppStore();
  const homeViews = listViews({ showOnHome: true });
  const defaultKind: ViewKind = homeViews[0]?.kind ?? "folder";

  const [selectedView, setSelectedView] = useState<ViewKind>(defaultKind);
  const [slotValues, setSlotValues] = useState<Partial<Record<InputSlot, string>>>({});
  const [error, setError] = useState<string | null>(null);

  const selectedDef = useMemo(
    () => homeViews.find((v) => v.kind === selectedView) ?? homeViews[0],
    [homeViews, selectedView]
  );

  const setSlot = (slot: InputSlot, value: string) => {
    setError(null);
    setSlotValues((prev) => ({ ...prev, [slot]: value }));
  };

  const hasAnyInput = selectedDef
    ? selectedDef.inputs.some((spec) => Boolean(slotValues[spec.slot]?.trim()))
    : false;

  const handleOpen = () => {
    if (!selectedDef || !hasAnyInput) return;
    setError(null);

    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    for (const spec of selectedDef.inputs) {
      const raw = slotValues[spec.slot]?.trim();
      if (!raw) continue;
      const kind = spec.kind === "either" ? undefined : spec.kind;
      inputs[spec.slot] = makeSessionInput(spec.slot, raw, undefined, kind);
    }

    try {
      const descriptor = createSession(inputs, { view: selectedDef.kind });
      openSession(descriptor);
      addSession({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: selectedDef.label,
        type: selectedDef.kind,
        left_path: inputs.left?.path ?? "",
        right_path: inputs.right?.path ?? "",
        base_path: inputs.base?.path,
        created: Date.now(),
        modified: Date.now(),
      });
    } catch (e) {
      if (e instanceof ViewResolutionError) {
        setError(e.message);
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const handleOpenSession = (s: Session) => {
    const isFolder = s.type === "folder" || s.type === "folder-merge" || s.type === "sync";
    const kind = isFolder ? "folder" : "file";
    const inputs: Partial<Record<InputSlot, SessionInput>> = {};
    if (s.left_path) inputs.left = makeSessionInput("left", s.left_path, undefined, kind);
    if (s.right_path) inputs.right = makeSessionInput("right", s.right_path, undefined, kind);
    if (s.base_path) inputs.base = makeSessionInput("base", s.base_path, undefined, kind);

    try {
      openSession(createSession(inputs, { view: s.type }));
    } catch {
      openSession({
        id: `sess_${Date.now().toString(36)}`,
        view: s.type,
        inputs,
        createdAt: Date.now(),
      });
    }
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
        {/* Left: hero + registered view tiles + dynamic input pickers */}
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
            {homeViews.map((v) => {
              const isActive = selectedDef?.kind === v.kind;
              return (
                <button
                  key={v.kind}
                  onClick={() => {
                    setSelectedView(v.kind);
                    setError(null);
                  }}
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
                      viewTileBg(v.color)
                    )}
                  >
                    <ViewIcon name={v.icon} size={20} />
                  </div>
                  <div>
                    <div className="text-sm font-semibold">{v.label}</div>
                    <div className="mt-0.5 text-xs leading-snug text-bc-text-muted">{v.description}</div>
                  </div>
                </button>
              );
            })}
          </div>

          {/* Path inputs driven by view definition */}
          {selectedDef && (
            <div className="mt-5 max-w-2xl rounded-xl border border-bc-border bg-bc-panel/60 p-5 shadow-sm">
              <div className="mb-4 flex items-center gap-2">
                <div
                  className={clsx(
                    "flex h-7 w-7 items-center justify-center rounded-md",
                    viewTileBg(selectedDef.color)
                  )}
                >
                  <ViewIcon name={selectedDef.icon} size={15} />
                </div>
                <h3 className="text-sm font-semibold">{selectedDef.label}</h3>
              </div>
              <div className="space-y-2.5">
                {selectedDef.inputs.map((spec) => (
                  <PathPicker
                    key={spec.slot}
                    label={spec.label}
                    value={slotValues[spec.slot] ?? ""}
                    onChange={(v) => setSlot(spec.slot, v)}
                    type={spec.kind === "folder" ? "folder" : "file"}
                  />
                ))}
              </div>
              {error && (
                <p role="alert" className="mt-3 text-xs text-bc-diff">
                  {error}
                </p>
              )}
              <button
                onClick={handleOpen}
                disabled={!hasAnyInput}
                className="btn-primary mt-4 flex w-full items-center justify-center gap-2 rounded-lg px-4 py-2 text-sm font-semibold text-white"
              >
                Compare <ArrowRight size={16} />
              </button>
            </div>
          )}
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
                  const def = getView(s.type, { includeDisabled: true });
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
                      <div className={clsx("flex h-6 w-6 shrink-0 items-center justify-center rounded-md", viewTileBg(def?.color))}>
                        <ViewIcon name={def?.icon ?? "FileText"} size={13} />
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
                  const def = getView(s.type, { includeDisabled: true });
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
                      <div className={clsx("flex h-5 w-5 shrink-0 items-center justify-center rounded", viewTileBg(def?.color))}>
                        <ViewIcon name={def?.icon ?? "FileText"} size={11} />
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
