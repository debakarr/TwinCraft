import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  X,
  Search,
  Folder,
  FolderPlus,
  Lock,
  Unlock,
  Copy,
  Trash2,
  Pencil,
  Tag,
  Download,
  Upload,
  BookmarkPlus,
  ExternalLink,
  HardDrive,
} from "lucide-react";
import { ViewIcon } from "@/components/ViewIcon";
import { getFormat } from "@/lib/formats";
import { formatDate } from "@/lib/i18n";
import { getView, INPUT_SLOTS } from "@/lib/views";
import {
  exportSessionsPayload,
  LOCKED_TOOLTIP,
  requestPersistentStorage,
  searchSessions,
  sessionInputsAlive,
  validateImportPayload,
  type SessionFolder,
  type SessionRecord,
} from "@/lib/sessions";
import { activeSessionOf, useAppStore } from "@/stores/appStore";

export function SessionManagerModal() {
  const activeModal = useAppStore((s) => s.activeModal);
  const setActiveModal = useAppStore((s) => s.setActiveModal);

  const sessions = useAppStore((s) => s.sessions);
  const folders = useAppStore((s) => s.folders);
  const navigation = useAppStore((s) => s.navigation);
  const autoRestore = useAppStore((s) => s.autoRestore);
  const storagePersisted = useAppStore((s) => s.storageHealth.persisted);

  const openSavedSession = useAppStore((s) => s.openSavedSession);
  const saveCurrentAsSession = useAppStore((s) => s.saveCurrentAsSession);
  const renameSession = useAppStore((s) => s.renameSession);
  const duplicateSession = useAppStore((s) => s.duplicateSession);
  const removeSession = useAppStore((s) => s.removeSession);
  const setSessionLocked = useAppStore((s) => s.setSessionLocked);
  const addSessionTag = useAppStore((s) => s.addSessionTag);
  const removeSessionTag = useAppStore((s) => s.removeSessionTag);
  const moveSessionToFolder = useAppStore((s) => s.moveSessionToFolder);
  const importSessions = useAppStore((s) => s.importSessions);
  const createFolder = useAppStore((s) => s.createFolder);
  const renameFolder = useAppStore((s) => s.renameFolder);
  const deleteFolder = useAppStore((s) => s.deleteFolder);
  const setAutoRestore = useAppStore((s) => s.setAutoRestore);
  const setStoragePersisted = useAppStore((s) => s.setStoragePersisted);

  const [query, setQuery] = useState("");
  const [selectedFolder, setSelectedFolder] = useState<"all" | "unfiled" | string>("all");
  const [newFolderName, setNewFolderName] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [folderRenameDraft, setFolderRenameDraft] = useState("");
  const [tagTargetId, setTagTargetId] = useState<string | null>(null);
  const [tagDraft, setTagDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [importFeedback, setImportFeedback] = useState<string | null>(null);
  const [dragSessionId, setDragSessionId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const open = activeModal === "sessions";

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActiveModal(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setActiveModal]);

  const filtered = useMemo(() => {
    const bySearch = searchSessions(sessions, query);
    if (selectedFolder === "all") return bySearch;
    if (selectedFolder === "unfiled") return bySearch.filter((s) => s.folderId === null);
    return bySearch.filter((s) => s.folderId === selectedFolder);
  }, [sessions, query, selectedFolder]);

  const folderTree = useMemo(() => {
    const byParent = new Map<string | null, SessionFolder[]>();
    for (const f of folders) {
      const list = byParent.get(f.parentId) ?? [];
      list.push(f);
      byParent.set(f.parentId, list);
    }
    for (const list of byParent.values()) {
      list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
    }
    const flat: Array<{ folder: SessionFolder; depth: number }> = [];
    const walk = (parentId: string | null, depth: number) => {
      for (const f of byParent.get(parentId) ?? []) {
        flat.push({ folder: f, depth });
        walk(f.id, depth + 1);
      }
    };
    walk(null, 0);
    return flat;
  }, [folders]);

  if (!open) return null;

  const hasActiveSession = activeSessionOf(navigation) !== null;

  const handleExport = () => {
    const payload = exportSessionsPayload(sessions, folders);
    const json = JSON.stringify(payload, null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "twincraft-sessions.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  };

  const handleImportText = (text: string) => {
    try {
      const parsed = JSON.parse(text) as unknown;
      const res = validateImportPayload(parsed);
      if (res.valid.length > 0 || res.folders.length > 0) {
        importSessions(res.valid, res.folders);
      }
      if (res.rejected.length > 0) {
        setImportFeedback(
          `Imported ${res.valid.length} session(s); rejected ${res.rejected.length}: ${res.rejected[0].reason}`
        );
      } else {
        setImportFeedback(`Imported ${res.valid.length} session(s).`);
      }
    } catch {
      setImportFeedback("Import failed: file is not valid JSON.");
    }
  };

  const formatInputsSummary = (s: SessionRecord) => {
    const names: string[] = [];
    for (const slot of INPUT_SLOTS) {
      const inp = s.descriptor.inputs[slot];
      if (inp) names.push(inp.displayName || inp.path);
    }
    return names.join(" ↔ ") || "—";
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-0 max-[600px]:p-0 min-[601px]:p-4"
      onClick={() => setActiveModal(null)}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="session-manager-title"
        data-testid="session-manager-modal"
        onClick={(e) => e.stopPropagation()}
        className="flex h-full w-full flex-col overflow-hidden bg-tc-bg text-tc-text shadow-2xl min-[601px]:h-[82vh] min-[601px]:max-w-5xl min-[601px]:rounded-xl min-[601px]:border min-[601px]:border-tc-border"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-tc-border bg-tc-panel px-4 py-3">
          <h2 id="session-manager-title" className="text-sm font-semibold">
            Session Manager ({sessions.length})
          </h2>
          <div className="flex items-center gap-2">
            {hasActiveSession && (
              <button
                type="button"
                onClick={() => {
                  saveCurrentAsSession(undefined, {
                    folderId:
                      selectedFolder !== "all" && selectedFolder !== "unfiled"
                        ? selectedFolder
                        : null,
                  });
                }}
                className="btn-primary inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-xs font-medium text-white"
              >
                <BookmarkPlus size={13} /> Save current as session
              </button>
            )}
            <button
              type="button"
              onClick={handleExport}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-tc-border px-2.5 py-1 text-xs"
            >
              <Download size={13} /> Export JSON
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="toolbar-btn inline-flex items-center gap-1 rounded-md border border-tc-border px-2.5 py-1 text-xs"
            >
              <Upload size={13} /> Import JSON
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                void file.text().then(handleImportText);
                e.target.value = "";
              }}
            />
            <button
              type="button"
              aria-label="Close Session Manager"
              onClick={() => setActiveModal(null)}
              className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
            >
              <X size={16} />
            </button>
          </div>
        </div>

        {/* Search + import feedback */}
        <div className="flex items-center gap-3 border-b border-tc-border bg-tc-panel/40 px-4 py-2">
          <div className="relative flex-1">
            <Search
              size={14}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-tc-text-muted"
            />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search sessions by name, path, format, or tag…"
              aria-label="Search sessions"
              className="w-full rounded-md border border-tc-border bg-tc-bg py-1.5 pl-8 pr-3 text-xs outline-none focus:border-tc-blue"
            />
          </div>
          {importFeedback && (
            <span role="status" className="text-xs text-tc-blue">
              {importFeedback}
            </span>
          )}
        </div>

        {/* Body: Folders tree + Sessions table */}
        <div className="flex flex-1 overflow-hidden">
          {/* Folder tree */}
          <aside className="flex w-52 shrink-0 flex-col border-r border-tc-border bg-tc-panel/30 p-2 text-xs">
            <div className="mb-1.5 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-tc-text-muted">
              Folders
            </div>
            <button
              type="button"
              onClick={() => setSelectedFolder("all")}
              className={clsx(
                "flex items-center justify-between rounded px-2 py-1.5 text-left",
                selectedFolder === "all"
                  ? "bg-tc-blue/10 font-semibold text-tc-blue"
                  : "hover:bg-tc-panel"
              )}
            >
              <span>All Sessions</span>
              <span className="text-[10px] text-tc-text-muted">{sessions.length}</span>
            </button>
            <button
              type="button"
              onClick={() => setSelectedFolder("unfiled")}
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const id = dragSessionId ?? e.dataTransfer.getData("text/session-id");
                if (id) moveSessionToFolder(id, null);
                setDragSessionId(null);
              }}
              className={clsx(
                "flex items-center justify-between rounded px-2 py-1.5 text-left",
                selectedFolder === "unfiled"
                  ? "bg-tc-blue/10 font-semibold text-tc-blue"
                  : "hover:bg-tc-panel"
              )}
            >
              <span>Unfiled</span>
              <span className="text-[10px] text-tc-text-muted">
                {sessions.filter((s) => s.folderId === null).length}
              </span>
            </button>

            <div className="mt-1 flex-1 space-y-0.5 overflow-auto">
              {folderTree.map(({ folder, depth }) => (
                <div
                  key={folder.id}
                  style={{ paddingLeft: 8 + depth * 12 }}
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={(e) => {
                    e.preventDefault();
                    const id = dragSessionId ?? e.dataTransfer.getData("text/session-id");
                    if (id) moveSessionToFolder(id, folder.id);
                    setDragSessionId(null);
                  }}
                  className={clsx(
                    "group flex items-center gap-1 rounded pr-1 py-1",
                    selectedFolder === folder.id
                      ? "bg-tc-blue/10 font-semibold text-tc-blue"
                      : "hover:bg-tc-panel"
                  )}
                >
                  <Folder size={12} className="shrink-0" />
                  {renamingFolderId === folder.id ? (
                    <input
                      autoFocus
                      value={folderRenameDraft}
                      onChange={(e) => setFolderRenameDraft(e.target.value)}
                      onBlur={() => {
                        renameFolder(folder.id, folderRenameDraft);
                        setRenamingFolderId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          renameFolder(folder.id, folderRenameDraft);
                          setRenamingFolderId(null);
                        } else if (e.key === "Escape") {
                          setRenamingFolderId(null);
                        }
                      }}
                      className="min-w-0 flex-1 rounded border border-tc-blue bg-tc-bg px-1 text-xs outline-none"
                    />
                  ) : (
                    <button
                      type="button"
                      onClick={() => setSelectedFolder(folder.id)}
                      className="min-w-0 flex-1 truncate text-left"
                    >
                      {folder.name}
                    </button>
                  )}
                  <button
                    type="button"
                    title="Rename folder"
                    onClick={() => {
                      setRenamingFolderId(folder.id);
                      setFolderRenameDraft(folder.name);
                    }}
                    className="rounded p-0.5 text-tc-text-muted opacity-0 hover:text-tc-text group-hover:opacity-100"
                  >
                    <Pencil size={10} />
                  </button>
                  <button
                    type="button"
                    title="Delete folder"
                    onClick={() => {
                      deleteFolder(folder.id);
                      if (selectedFolder === folder.id) setSelectedFolder("all");
                    }}
                    className="rounded p-0.5 text-tc-text-muted opacity-0 hover:text-tc-diff group-hover:opacity-100"
                  >
                    <Trash2 size={10} />
                  </button>
                </div>
              ))}
            </div>

            <form
              className="mt-2 flex gap-1 border-t border-tc-border pt-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (!newFolderName.trim()) return;
                createFolder(
                  newFolderName,
                  selectedFolder !== "all" && selectedFolder !== "unfiled"
                    ? selectedFolder
                    : null
                );
                setNewFolderName("");
              }}
            >
              <input
                type="text"
                value={newFolderName}
                onChange={(e) => setNewFolderName(e.target.value)}
                placeholder="New folder…"
                aria-label="New folder name"
                className="min-w-0 flex-1 rounded border border-tc-border bg-tc-bg px-1.5 py-1 text-xs outline-none focus:border-tc-blue"
              />
              <button
                type="submit"
                title="Create folder"
                aria-label="Create folder"
                className="toolbar-btn rounded border border-tc-border px-1.5 text-tc-text-muted hover:text-tc-text"
              >
                <FolderPlus size={13} />
              </button>
            </form>
          </aside>

          {/* Table */}
          <div className="flex-1 overflow-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead className="sticky top-0 z-10 border-b border-tc-border bg-tc-panel text-[11px] font-semibold uppercase tracking-wide text-tc-text-muted">
                <tr>
                  <th className="px-3 py-2">Name</th>
                  <th className="px-2 py-2">View</th>
                  <th className="px-2 py-2">Format</th>
                  <th className="px-2 py-2">Inputs</th>
                  <th className="px-2 py-2">Modified</th>
                  <th className="px-2 py-2">Tags</th>
                  <th className="px-2 py-2">Locked</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-tc-border/40">
                {filtered.map((s) => {
                  const viewDef = getView(s.descriptor.view, { includeDisabled: true });
                  const fmt = s.descriptor.formatId ? getFormat(s.descriptor.formatId) : undefined;
                  const alive = sessionInputsAlive(s.descriptor);
                  return (
                    <tr
                      key={s.id}
                      draggable
                      onDragStart={(e) => {
                        setDragSessionId(s.id);
                        e.dataTransfer.setData("text/session-id", s.id);
                      }}
                      onDragEnd={() => setDragSessionId(null)}
                      className="hover:bg-tc-panel/50"
                    >
                      <td className="px-3 py-2 font-medium">
                        {renamingId === s.id ? (
                          <input
                            autoFocus
                            value={renameDraft}
                            onChange={(e) => setRenameDraft(e.target.value)}
                            onBlur={() => {
                              renameSession(s.id, renameDraft);
                              setRenamingId(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                renameSession(s.id, renameDraft);
                                setRenamingId(null);
                              } else if (e.key === "Escape") {
                                setRenamingId(null);
                              }
                            }}
                            className="w-full rounded border border-tc-blue bg-tc-bg px-1.5 py-0.5 text-xs outline-none"
                          />
                        ) : (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                openSavedSession(s.id);
                                setActiveModal(null);
                              }}
                              className="truncate text-left hover:text-tc-blue hover:underline"
                            >
                              {s.name}
                            </button>
                            {!alive && (
                              <span className="rounded bg-amber-100 px-1 text-[9px] font-semibold uppercase text-amber-800 dark:bg-amber-950 dark:text-amber-300">
                                re-pick
                              </span>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap">
                        <span className="inline-flex items-center gap-1 text-tc-text-muted">
                          <ViewIcon
                            name={viewDef?.icon ?? "FileText"}
                            size={12}
                            className={viewDef?.color}
                          />
                          {viewDef?.label ?? s.descriptor.view}
                        </span>
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap text-tc-text-muted">
                        {fmt?.label ?? s.descriptor.formatId ?? "—"}
                      </td>
                      <td className="max-w-[200px] truncate px-2 py-2 text-tc-text-muted" title={formatInputsSummary(s)}>
                        {formatInputsSummary(s)}
                      </td>
                      <td className="px-2 py-2 whitespace-nowrap text-tc-text-muted">
                        {formatDate(s.updatedAt, { dateStyle: "short" })}
                      </td>
                      <td className="px-2 py-2">
                        <div className="flex flex-wrap items-center gap-1">
                          {s.tags.map((t) => (
                            <span
                              key={t}
                              className="inline-flex items-center gap-0.5 rounded bg-tc-blue/10 px-1.5 py-0.5 text-[10px] text-tc-blue"
                            >
                              {t}
                              <button
                                type="button"
                                aria-label={`Remove tag ${t}`}
                                onClick={() => removeSessionTag(s.id, t)}
                                className="hover:text-tc-diff"
                              >
                                <X size={9} />
                              </button>
                            </span>
                          ))}
                          {tagTargetId === s.id ? (
                            <input
                              autoFocus
                              value={tagDraft}
                              placeholder="tag"
                              onChange={(e) => setTagDraft(e.target.value)}
                              onBlur={() => {
                                if (tagDraft.trim()) addSessionTag(s.id, tagDraft);
                                setTagTargetId(null);
                                setTagDraft("");
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  if (tagDraft.trim()) addSessionTag(s.id, tagDraft);
                                  setTagTargetId(null);
                                  setTagDraft("");
                                } else if (e.key === "Escape") {
                                  setTagTargetId(null);
                                  setTagDraft("");
                                }
                              }}
                              className="w-16 rounded border border-tc-blue bg-tc-bg px-1 text-[10px] outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              title="Add tag"
                              aria-label={`Add tag to ${s.name}`}
                              onClick={() => {
                                setTagTargetId(s.id);
                                setTagDraft("");
                              }}
                              className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
                            >
                              <Tag size={11} />
                            </button>
                          )}
                        </div>
                      </td>
                      <td className="px-2 py-2">
                        <button
                          type="button"
                          title={s.locked ? LOCKED_TOOLTIP : "Lock session (read-only)"}
                          aria-label={s.locked ? `Unlock ${s.name}` : `Lock ${s.name}`}
                          onClick={() => setSessionLocked(s.id, !s.locked)}
                          className={clsx(
                            "inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px]",
                            s.locked
                              ? "bg-amber-500/15 font-medium text-amber-700 dark:text-amber-300"
                              : "text-tc-text-muted hover:bg-tc-panel hover:text-tc-text"
                          )}
                        >
                          {s.locked ? <Lock size={11} /> : <Unlock size={11} />}
                          {s.locked ? "Locked" : "Unlocked"}
                        </button>
                      </td>
                      <td className="px-3 py-2 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1">
                          {folders.length > 0 && (
                            <select
                              aria-label={`Move ${s.name} to folder`}
                              value={s.folderId ?? ""}
                              onChange={(e) =>
                                moveSessionToFolder(s.id, e.target.value || null)
                              }
                              className="max-w-[90px] rounded border border-tc-border bg-tc-bg px-1 py-0.5 text-[10px]"
                            >
                              <option value="">Unfiled</option>
                              {folders.map((f) => (
                                <option key={f.id} value={f.id}>
                                  {f.name}
                                </option>
                              ))}
                            </select>
                          )}
                          <button
                            type="button"
                            title="Open session"
                            onClick={() => {
                              openSavedSession(s.id);
                              setActiveModal(null);
                            }}
                            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-blue"
                          >
                            <ExternalLink size={12} />
                          </button>
                          <button
                            type="button"
                            title="Rename session"
                            onClick={() => {
                              setRenamingId(s.id);
                              setRenameDraft(s.name);
                            }}
                            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            title="Duplicate session"
                            onClick={() => duplicateSession(s.id)}
                            className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text"
                          >
                            <Copy size={12} />
                          </button>
                          {confirmDeleteId === s.id ? (
                            <button
                              type="button"
                              onClick={() => {
                                removeSession(s.id);
                                setConfirmDeleteId(null);
                              }}
                              className="rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-medium text-white hover:bg-red-700"
                            >
                              Confirm
                            </button>
                          ) : (
                            <button
                              type="button"
                              title="Delete session"
                              onClick={() => setConfirmDeleteId(s.id)}
                              className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-diff"
                            >
                              <Trash2 size={12} />
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
                {filtered.length === 0 && (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-tc-text-muted">
                      No sessions match your filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Footer: Storage & Auto-Restore Settings */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-tc-border bg-tc-panel/60 px-4 py-2 text-xs text-tc-text-muted">
          <div className="flex items-center gap-2">
            <HardDrive size={13} />
            <span>
              Storage:{" "}
              {storagePersisted === true
                ? "Persistent storage granted"
                : storagePersisted === false
                  ? "Best-effort storage (not persistent)"
                  : "Standard browser storage"}
            </span>
            {storagePersisted === false && (
              <button
                type="button"
                onClick={() => {
                  void requestPersistentStorage().then(setStoragePersisted);
                }}
                className="underline hover:text-tc-text"
              >
                Request again
              </button>
            )}
          </div>
          <label className="flex cursor-pointer items-center gap-2">
            <input
              type="checkbox"
              checked={autoRestore}
              onChange={(e) => setAutoRestore(e.target.checked)}
            />
            <span>Auto-restore last workspace on startup</span>
          </label>
        </div>
      </div>
    </div>
  );
}
