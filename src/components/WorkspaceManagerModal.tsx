import { useEffect, useState } from "react";
import {
  X,
  Save,
  Layers,
  Copy,
  Trash2,
  Pencil,
  ArrowUp,
  ArrowDown,
  TriangleAlert,
  FolderOpen,
  Plus,
} from "lucide-react";
import {
  deriveSessionName,
  sessionDeadInputNames,
  sessionInputsAlive,
  type Workspace,
} from "@/lib/sessions";
import { activeSessionOf, useAppStore } from "@/stores/appStore";

export function WorkspaceManagerModal() {
  const activeModal = useAppStore((s) => s.activeModal);
  const setActiveModal = useAppStore((s) => s.setActiveModal);

  const tabs = useAppStore((s) => s.tabs);
  const sessions = useAppStore((s) => s.sessions);
  const workspaces = useAppStore((s) => s.workspaces);
  const activeWorkspaceId = useAppStore((s) => s.activeWorkspaceId);
  const autoRestore = useAppStore((s) => s.autoRestore);

  const saveWorkspace = useAppStore((s) => s.saveWorkspace);
  const loadWorkspace = useAppStore((s) => s.loadWorkspace);
  const renameWorkspace = useAppStore((s) => s.renameWorkspace);
  const duplicateWorkspace = useAppStore((s) => s.duplicateWorkspace);
  const deleteWorkspace = useAppStore((s) => s.deleteWorkspace);
  const reorderWorkspaces = useAppStore((s) => s.reorderWorkspaces);
  const setAutoRestore = useAppStore((s) => s.setAutoRestore);

  const [newName, setNewName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const open = activeModal === "workspaces";

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setActiveModal]);

  if (!open) return null;

  const activeWorkspace = workspaces.find((w) => w.id === activeWorkspaceId);

  const inspectWorkspaceTabs = (ws: Workspace) =>
    ws.tabs.map((t) => {
      const desc = t.navigation ? activeSessionOf(t.navigation) : null;
      const linked = sessions.find((s) => s.id === t.sessionId);
      const effectiveDesc = desc ?? linked?.descriptor ?? null;
      const alive = effectiveDesc ? sessionInputsAlive(effectiveDesc) : true;
      const missingNames = effectiveDesc ? sessionDeadInputNames(effectiveDesc) : [];
      const title =
        linked?.name ??
        t.title ??
        (effectiveDesc ? deriveSessionName(effectiveDesc) : "Session");
      return { id: t.id, title, alive, missingNames };
    });

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 min-[601px]:p-4"
      onClick={() => setActiveModal(null)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="workspace-manager-title"
        data-testid="workspace-manager-modal"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full flex-col overflow-hidden bg-dv-bg text-dv-text shadow-2xl min-[601px]:h-auto min-[601px]:max-h-[82vh] min-[601px]:max-w-2xl min-[601px]:rounded-xl min-[601px]:border min-[601px]:border-dv-border"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-dv-border bg-dv-panel px-4 py-3">
          <div className="flex items-center gap-2">
            <Layers size={15} className="text-dv-blue" />
            <h2 id="workspace-manager-title" className="text-sm font-semibold">
              Workspaces ({workspaces.length})
            </h2>
          </div>
          <button
            type="button"
            aria-label="Close Workspaces"
            onClick={() => setActiveModal(null)}
            className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text"
          >
            <X size={16} />
          </button>
        </div>

        {/* Save current tabs */}
        <div className="border-b border-dv-border bg-dv-panel/40 p-4">
          <div className="mb-2 text-xs font-medium text-dv-text-muted">
            Save current {tabs.length} open tab(s) as a workspace
          </div>
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              saveWorkspace(newName.trim() || `Workspace ${workspaces.length + 1}`);
              setNewName("");
            }}
          >
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="Workspace name…"
              aria-label="Workspace name"
              className="min-w-0 flex-1 rounded-md border border-dv-border bg-dv-bg px-2.5 py-1.5 text-xs outline-none focus:border-dv-blue"
            />
            <button
              type="submit"
              disabled={tabs.length === 0}
              className="btn-primary inline-flex items-center gap-1 rounded-md px-3 py-1.5 text-xs font-medium text-white disabled:opacity-50"
            >
              <Save size={13} /> Save As
            </button>
            {activeWorkspace && (
              <button
                type="button"
                disabled={tabs.length === 0}
                onClick={() =>
                  saveWorkspace(activeWorkspace.name, { replaceId: activeWorkspace.id })
                }
                className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-dv-border px-2.5 py-1.5 text-xs disabled:opacity-50"
              >
                Update &ldquo;{activeWorkspace.name}&rdquo;
              </button>
            )}
          </form>
        </div>

        {/* Workspace list */}
        <div className="flex-1 space-y-2 overflow-auto p-4">
          {workspaces.length === 0 ? (
            <div className="rounded-lg border border-dashed border-dv-border py-10 text-center text-xs text-dv-text-muted">
              No saved workspaces yet. Open some tabs and save them above.
            </div>
          ) : (
            workspaces.map((ws, idx) => {
              const tabRows = inspectWorkspaceTabs(ws);
              const isCurrent = ws.id === activeWorkspaceId;
              return (
                <div
                  key={ws.id}
                  data-testid={`workspace-item-${ws.id}`}
                  className="rounded-lg border border-dv-border bg-dv-panel/50 p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      {renamingId === ws.id ? (
                        <input
                          autoFocus
                          value={renameDraft}
                          onChange={(e) => setRenameDraft(e.target.value)}
                          onBlur={() => {
                            renameWorkspace(ws.id, renameDraft);
                            setRenamingId(null);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              renameWorkspace(ws.id, renameDraft);
                              setRenamingId(null);
                            } else if (e.key === "Escape") {
                              setRenamingId(null);
                            }
                          }}
                          className="rounded border border-dv-blue bg-dv-bg px-1.5 py-0.5 text-xs outline-none"
                        />
                      ) : (
                        <div className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold">{ws.name}</span>
                          {isCurrent && (
                            <span className="rounded-full bg-dv-blue/10 px-1.5 py-0.5 text-[10px] font-medium text-dv-blue">
                              Active
                            </span>
                          )}
                          <span className="text-[11px] text-dv-text-muted">
                            {ws.tabs.length} tab{ws.tabs.length === 1 ? "" : "s"}
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          loadWorkspace(ws.id, "replace");
                          setActiveModal(null);
                        }}
                        className="btn-primary inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-white"
                        title="Replace current tabs with this workspace"
                      >
                        <FolderOpen size={11} /> Load (Replace)
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          loadWorkspace(ws.id, "append");
                          setActiveModal(null);
                        }}
                        className="toolbar-btn inline-flex items-center gap-1 rounded border border-dv-border px-2 py-1 text-[11px]"
                        title="Open workspace tabs alongside current tabs"
                      >
                        <Plus size={11} /> Add
                      </button>
                      <button
                        type="button"
                        disabled={idx === 0}
                        title="Move up"
                        onClick={() => reorderWorkspaces(idx, idx - 1)}
                        className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text disabled:opacity-30"
                      >
                        <ArrowUp size={12} />
                      </button>
                      <button
                        type="button"
                        disabled={idx === workspaces.length - 1}
                        title="Move down"
                        onClick={() => reorderWorkspaces(idx, idx + 1)}
                        className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text disabled:opacity-30"
                      >
                        <ArrowDown size={12} />
                      </button>
                      <button
                        type="button"
                        title="Rename workspace"
                        onClick={() => {
                          setRenamingId(ws.id);
                          setRenameDraft(ws.name);
                        }}
                        className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text"
                      >
                        <Pencil size={12} />
                      </button>
                      <button
                        type="button"
                        title="Duplicate workspace"
                        onClick={() => duplicateWorkspace(ws.id)}
                        className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-text"
                      >
                        <Copy size={12} />
                      </button>
                      {confirmDeleteId === ws.id ? (
                        <button
                          type="button"
                          onClick={() => {
                            deleteWorkspace(ws.id);
                            setConfirmDeleteId(null);
                          }}
                          className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-red-700"
                        >
                          Confirm
                        </button>
                      ) : (
                        <button
                          type="button"
                          title="Delete workspace"
                          onClick={() => setConfirmDeleteId(ws.id)}
                          className="toolbar-btn rounded p-1 text-dv-text-muted hover:text-dv-diff"
                        >
                          <Trash2 size={12} />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Tabs preview with missing-file re-pick rows */}
                  {tabRows.length > 0 && (
                    <div className="mt-2 space-y-1 border-t border-dv-border/50 pt-2">
                      {tabRows.map((row) => (
                        <div
                          key={row.id}
                          className="flex items-center justify-between gap-2 text-xs text-dv-text-muted"
                        >
                          <span className="truncate">{row.title}</span>
                          {!row.alive && (
                            <span
                              data-testid="workspace-repick-row"
                              className="inline-flex shrink-0 items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:bg-amber-950 dark:text-amber-300"
                            >
                              <TriangleAlert size={10} /> re-pick needed
                              {row.missingNames.length > 0
                                ? ` (${row.missingNames.join(", ")})`
                                : ""}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-dv-border bg-dv-panel/60 px-4 py-2 text-xs text-dv-text-muted">
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={autoRestore}
              onChange={(e) => setAutoRestore(e.target.checked)}
            />
            <span>Auto-restore last workspace on startup</span>
          </label>
          <span>Workspaces preserve tab order, active tab, and view state.</span>
        </div>
      </div>
    </div>
  );
}
