import { useEffect, useMemo, useState } from "react";
import { clsx } from "clsx";
import { AlertTriangle, RotateCcw, Search, X } from "lucide-react";
import {
  checkShortcutCandidate,
  commandRegistry,
  eventToCanonicalChord,
  formatChordForDisplay,
  formatChordForScreenReader,
  resolveCommandKeybindings,
  tc,
  type CommandId,
  type ShortcutCandidateCheck,
} from "@/lib/commands";
import {
  detectCommandPlatform,
  ensureAppCommandsWired,
  resetAllCommandKeybindings,
  resetCommandKeybindingOverride,
  setCommandKeybindingOverride,
} from "@/stores/commandStore";
import { useCommandRegistryRevision, useKeybindingOverrides } from "./hooks";

interface PendingConflict {
  commandId: CommandId;
  chord: string;
  check: ShortcutCandidateCheck;
}

/**
 * Full command keybinding editor rendered inside Settings -> Commands & Shortcuts.
 *
 * - Lists every user-visible command in the CommandRegistry with live search.
 * - Supports capturing a new shortcut, unbinding (`null`), or resetting to default.
 * - Detects reserved OS/browser chords and conflicts with existing commands:
 *   shows "Replace", "Keep both" (ONLY when scopes do not overlap), and "Cancel".
 * - Persists through `#30` settings (`useSettingsStore`) under the `commands` export group.
 */
export function KeybindingsPanel() {
  const revision = useCommandRegistryRevision();
  const overrides = useKeybindingOverrides();
  const platform = useMemo(() => detectCommandPlatform(), []);

  const [filter, setFilter] = useState("");
  const [capturingId, setCapturingId] = useState<CommandId | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [warningMsg, setWarningMsg] = useState<string | null>(null);

  useEffect(() => {
    ensureAppCommandsWired();
  }, []);

  const commands = useMemo(() => {
    return commandRegistry
      .list()
      .filter((def) => def.id !== "session.openRecent" && def.id !== "tab.activate")
      .sort((a, b) => {
        const catCmp = a.category.localeCompare(b.category);
        if (catCmp !== 0) return catCmp;
        return tc(a.titleKey, a.id).localeCompare(tc(b.titleKey, b.id));
      });
  }, [revision]);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter((def) => {
      const title = tc(def.titleKey, def.id).toLowerCase();
      const cat = tc(`commands.category.${def.category}`, def.category).toLowerCase();
      const chords = resolveCommandKeybindings(def, overrides, platform).join(" ").toLowerCase();
      return (
        title.includes(q) ||
        def.id.toLowerCase().includes(q) ||
        cat.includes(q) ||
        chords.includes(q)
      );
    });
  }, [commands, filter, overrides, platform]);

  const handleCandidateChord = (commandId: CommandId, chord: string) => {
    setWarningMsg(null);
    const check = checkShortcutCandidate(commandId, chord, commands, overrides, platform, {
      isProduction: import.meta.env.PROD,
    });
    if (!check.valid) return;

    if (check.reserved.reserved) {
      setWarningMsg(
        `${formatChordForDisplay(chord, platform)}: ${tc(
          check.reserved.reasonKey ?? "commands.keybinding.reservedOs",
          "Reserved shortcut"
        )}`
      );
    }

    if (check.conflicts.length > 0) {
      setPendingConflict({ commandId, chord, check });
      return;
    }

    setCommandKeybindingOverride(commandId, chord);
    setPendingConflict(null);
  };

  const applyReplace = () => {
    if (!pendingConflict) return;
    for (const c of pendingConflict.check.conflicts) {
      setCommandKeybindingOverride(c.commandId, null);
    }
    setCommandKeybindingOverride(pendingConflict.commandId, pendingConflict.chord);
    setPendingConflict(null);
  };

  const applyKeepBoth = () => {
    if (!pendingConflict || !pendingConflict.check.canKeepBoth) return;
    setCommandKeybindingOverride(pendingConflict.commandId, pendingConflict.chord);
    setPendingConflict(null);
  };

  const hasAnyOverride = Object.keys(overrides).length > 0;

  return (
    <div
      data-testid="command-keybindings-panel"
      className="mt-6 rounded-xl border border-dv-border bg-dv-bg/40 p-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-semibold text-dv-text">All Command Keybindings</h4>
          <p className="text-[11px] text-dv-text-muted">
            Click a shortcut to rebind, clear to unbind, or reset to default.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <div className="relative">
            <Search
              size={12}
              className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-dv-text-muted"
              aria-hidden="true"
            />
            <input
              type="text"
              data-testid="keybindings-filter-input"
              aria-label="Filter commands"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filter commands…"
              className="w-44 rounded-md border border-dv-border bg-dv-bg py-1 pl-6 pr-2 text-xs text-dv-text outline-none focus:border-dv-blue"
            />
          </div>
          {hasAnyOverride && (
            <button
              type="button"
              data-testid="keybindings-reset-all-btn"
              onClick={() => {
                resetAllCommandKeybindings();
                setPendingConflict(null);
                setWarningMsg(null);
              }}
              className="toolbar-btn flex items-center gap-1 rounded-md border border-dv-border px-2 py-1 text-[11px] text-dv-text-muted hover:text-dv-text"
            >
              <RotateCcw size={11} aria-hidden="true" /> Reset all
            </button>
          )}
        </div>
      </div>

      {warningMsg && (
        <div
          role="alert"
          data-testid="keybinding-reserved-warning"
          className="mt-2.5 flex items-center gap-2 rounded-md border border-amber-400/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle size={13} className="shrink-0" aria-hidden="true" />
          <span>{warningMsg}</span>
        </div>
      )}

      {pendingConflict && (
        <div
          role="alert"
          data-testid="keybinding-conflict-banner"
          className="mt-2.5 rounded-lg border border-amber-400/60 bg-amber-500/10 p-3 text-xs text-dv-text"
        >
          <div className="flex items-start gap-2">
            <AlertTriangle
              size={14}
              className="mt-0.5 shrink-0 text-amber-600 dark:text-amber-400"
              aria-hidden="true"
            />
            <div className="min-w-0 flex-1">
              <div className="font-semibold">
                Shortcut{" "}
                <kbd className="rounded border border-dv-border bg-dv-bg px-1 py-px font-mono text-[11px]">
                  {formatChordForDisplay(pendingConflict.chord, platform)}
                </kbd>{" "}
                is already bound to{" "}
                {pendingConflict.check.conflicts
                  .map((c) => tc(c.titleKey, c.commandId))
                  .join(", ")}
                .
              </div>
              <div className="mt-2 flex flex-wrap gap-2">
                <button
                  type="button"
                  data-testid="keybinding-conflict-replace"
                  onClick={applyReplace}
                  className="rounded-md bg-dv-blue px-2.5 py-1 text-[11px] font-medium text-white hover:bg-dv-blue/90"
                >
                  {tc("commands.keybinding.conflictReplace", "Replace")}
                </button>
                {pendingConflict.check.canKeepBoth && (
                  <button
                    type="button"
                    data-testid="keybinding-conflict-keep-both"
                    onClick={applyKeepBoth}
                    className="rounded-md border border-dv-border bg-dv-bg px-2.5 py-1 text-[11px] font-medium text-dv-text hover:border-dv-blue"
                  >
                    {tc("commands.keybinding.conflictKeepBoth", "Keep both")}
                  </button>
                )}
                <button
                  type="button"
                  data-testid="keybinding-conflict-cancel"
                  onClick={() => setPendingConflict(null)}
                  className="rounded-md border border-dv-border px-2.5 py-1 text-[11px] text-dv-text-muted hover:text-dv-text"
                >
                  {tc("commands.keybinding.conflictCancel", "Cancel")}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="mt-3 max-h-72 divide-y divide-dv-border/60 overflow-y-auto rounded-lg border border-dv-border bg-dv-panel">
        {filtered.map((def) => {
          const chords = resolveCommandKeybindings(def, overrides, platform);
          const primary = chords[0];
          const isCapturing = capturingId === def.id;
          const isOverridden = Object.prototype.hasOwnProperty.call(overrides, def.id);
          const title = tc(def.titleKey, def.id);
          const catLabel = tc(`commands.category.${def.category}`, def.category);

          return (
            <div
              key={def.id}
              data-testid={`keybinding-row-${def.id}`}
              className="flex items-center justify-between gap-3 px-3 py-2 text-xs"
            >
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate font-medium text-dv-text">{title}</span>
                  <span className="rounded bg-dv-bg px-1.5 py-px text-[10px] text-dv-text-muted">
                    {catLabel}
                  </span>
                </div>
                <div className="truncate font-mono text-[10px] text-dv-text-muted">{def.id}</div>
              </div>

              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  data-testid={`keybinding-capture-${def.id}`}
                  aria-label={
                    primary
                      ? `${title}: ${formatChordForScreenReader(primary, platform)}`
                      : `${title}: Unbound`
                  }
                  onClick={() => setCapturingId(isCapturing ? null : def.id)}
                  onBlur={() => {
                    if (isCapturing) setCapturingId(null);
                  }}
                  onKeyDown={(e) => {
                    if (!isCapturing) return;
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.key === "Escape") {
                      setCapturingId(null);
                      return;
                    }
                    const chord = eventToCanonicalChord(e, platform);
                    if (chord) {
                      setCapturingId(null);
                      handleCandidateChord(def.id, chord);
                    }
                  }}
                  className={clsx(
                    "min-w-24 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors",
                    isCapturing
                      ? "border-dv-blue bg-dv-blue/10 text-dv-blue"
                      : "border-dv-border bg-dv-bg text-dv-text hover:border-dv-blue/60"
                  )}
                >
                  {isCapturing
                    ? "Press keys…"
                    : primary
                      ? formatChordForDisplay(primary, platform)
                      : "Unbound"}
                </button>
                {primary && (
                  <button
                    type="button"
                    data-testid={`keybinding-unbind-${def.id}`}
                    aria-label={`Unbind ${title}`}
                    title="Unbind shortcut"
                    onClick={() => {
                      setCommandKeybindingOverride(def.id, null);
                      setPendingConflict(null);
                    }}
                    className="toolbar-btn rounded border border-dv-border p-1 text-dv-text-muted hover:text-dv-text"
                  >
                    <X size={11} aria-hidden="true" />
                  </button>
                )}
                {isOverridden && (
                  <button
                    type="button"
                    data-testid={`keybinding-reset-${def.id}`}
                    aria-label={`Reset shortcut for ${title}`}
                    title="Reset to default"
                    onClick={() => {
                      resetCommandKeybindingOverride(def.id);
                      setPendingConflict(null);
                    }}
                    className="toolbar-btn rounded border border-dv-border p-1 text-dv-text-muted hover:text-dv-text"
                  >
                    <RotateCcw size={11} aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
