import { useState } from "react";
import { useAppStore } from "@/stores/appStore";
import { comparisonTypes, getComparisonTypeInfo } from "@/components/comparisonTypes";
import { PathPicker } from "@/components/PathPicker";
import { isMac } from "@/lib/platform";
import { Moon, Sun, Star, Clock, X, ArrowRight } from "lucide-react";
import { clsx } from "clsx";
import type { ComparisonType } from "@/types";

export function Home() {
  const { theme, toggleTheme, sessions, openComparison, addSession, removeSession } = useAppStore();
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
      {/* Top bar — drag region on macOS, inset for traffic lights */}
      <div
        className={clsx(
          "app-drag flex items-center justify-between px-4 py-2 border-b border-bc-border bg-bc-panel select-none",
          isMac() && "pl-[76px]"
        )}
      >
        <div className="flex items-center gap-2">
          <img src="/beyond-compare.svg" alt="logo" className="w-7 h-7" />
          <span className="text-base font-semibold">Beyond Compare</span>
          <span className="text-xs text-bc-text-muted">v1.1.4</span>
        </div>
        <button
          onClick={toggleTheme}
          className="app-no-drag toolbar-btn rounded-md p-1.5 text-bc-text-muted"
          title="Toggle theme"
        >
          {theme === "light" ? <Moon size={18} /> : <Sun size={18} />}
        </button>
      </div>

      <div className="flex flex-1 overflow-hidden">
        {/* Left: Comparison types grid */}
        <div className="flex-1 overflow-auto p-6">
          <h2 className="text-sm font-semibold text-bc-text-muted uppercase tracking-wide mb-4">
            New Comparison
          </h2>
          <div className="grid grid-cols-3 gap-3 mb-6">
            {comparisonTypes.map((c) => {
              const Icon = c.icon;
              const isActive = selectedType === c.type;
              return (
                <button
                  key={c.type}
                  onClick={() => setSelectedType(c.type)}
                  className={clsx(
                    "flex flex-col items-center gap-2 rounded-lg border p-4 transition-all",
                    isActive
                      ? "border-bc-blue bg-blue-50 dark:bg-blue-950/30"
                      : "border-bc-border hover:border-bc-blue/50 hover:bg-bc-panel"
                  )}
                >
                  <Icon size={32} className={clsx(c.color)} />
                  <span className="text-sm font-medium">{c.label}</span>
                  <span className="text-xs text-bc-text-muted text-center">{c.description}</span>
                </button>
              );
            })}
          </div>

          {/* Path inputs */}
          <div className="rounded-lg border border-bc-border bg-bc-panel p-4 space-y-3">
            <h3 className="text-sm font-semibold flex items-center gap-2">
              <info.icon size={16} className={info.color} />
              {info.label}
            </h3>
            <div className="flex gap-2">
              <PathPicker
                label="Left"
                value={left}
                onChange={setLeft}
                type={pickerType}
              />
            </div>
            {needsBase && (
              <div className="flex gap-2">
                <PathPicker
                  label="Base"
                  value={base}
                  onChange={setBase}
                  type={pickerType}
                />
              </div>
            )}
            <div className="flex gap-2">
              <PathPicker
                label="Right"
                value={right}
                onChange={setRight}
                type={pickerType}
              />
            </div>
            <button
              onClick={handleOpen}
              disabled={!left && !right}
              className="flex items-center gap-2 rounded-md bg-bc-blue px-4 py-2 text-sm font-medium text-white hover:bg-bc-blue-dark disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
            >
              Compare <ArrowRight size={16} />
            </button>
          </div>
        </div>

        {/* Right: Saved & recent sessions */}
        <div className="w-72 border-l border-bc-border bg-bc-panel overflow-auto p-4 space-y-4">
          <div>
            <h3 className="text-xs font-semibold text-bc-text-muted uppercase tracking-wide mb-2 flex items-center gap-1.5">
              <Star size={12} /> Saved Sessions
            </h3>
            {favoriteSessions.length === 0 ? (
              <p className="text-xs text-bc-text-muted italic">No saved sessions yet</p>
            ) : (
              <div className="space-y-1">
                {favoriteSessions.map((s) => {
                  const Info = getComparisonTypeInfo(s.type);
                  const Icon = Info.icon;
                  return (
                    <div
                      key={s.id}
                      className="group flex items-center gap-2 rounded px-2 py-1.5 hover:bg-bc-bg cursor-pointer"
                      onClick={() => handleOpenSession(s)}
                    >
                      <Icon size={14} className={Info.color} />
                      <div className="flex-1 min-w-0">
                        <div className="text-xs font-medium truncate">{s.name}</div>
                        <div className="text-[10px] text-bc-text-muted truncate">
                          {s.left_path || "—"}
                        </div>
                      </div>
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          removeSession(s.id);
                        }}
                        className="opacity-0 group-hover:opacity-100 text-bc-text-muted hover:text-bc-diff"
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
            <h3 className="text-xs font-semibold text-bc-text-muted uppercase tracking-wide mb-2 flex items-center gap-1.5">
              <Clock size={12} /> Recent
            </h3>
            {recentSessions.length === 0 ? (
              <p className="text-xs text-bc-text-muted italic">No recent comparisons</p>
            ) : (
              <div className="space-y-1">
                {recentSessions.slice(0, 6).map((s) => {
                  const Info = getComparisonTypeInfo(s.type);
                  const Icon = Info.icon;
                  return (
                    <div
                      key={s.id}
                      className="flex items-center gap-2 rounded px-2 py-1 hover:bg-bc-bg cursor-pointer"
                      onClick={() => handleOpenSession(s)}
                    >
                      <Icon size={12} className={Info.color} />
                      <span className="text-xs truncate flex-1">{s.name}</span>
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
