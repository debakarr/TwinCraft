import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy, Download, Pencil, Plus, RotateCcw, Search, Trash2, Upload, X } from "lucide-react";
import { clsx } from "clsx";
import { requestConfirmation } from "@/lib/commands";
import {
  applyFormatPackImport,
  exportFormatPack,
  isFormatOverridden,
  listFormats,
  previewFormatPackImport,
  registerFormat,
  resetBuiltinFormat,
  subscribeFormats,
  summarizeFormatRules,
  unregisterFormat,
  MAX_FORMAT_PACK_BYTES,
  type FileFormat,
  type FormatImportPreviewItem,
  type FormatImportResolution,
} from "@/lib/formats";
import { serializeFormatState } from "@/lib/formats/persistence";
import { useT } from "@/lib/i18n";
import { useFormatManagerStore } from "@/stores/formatManagerStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { DetectionTester } from "./DetectionTester";
import { FormatEditor } from "./FormatEditor";

type Filter = "all" | "builtin" | "custom" | "enabled" | "disabled" | "modified";
type SortKey = "name" | "extension" | "source";
const FILTERS: readonly Filter[] = ["all", "builtin", "custom", "enabled", "disabled", "modified"];
const SORT_STORAGE_KEY = "twincraft.formats.sort";

function readSort(): SortKey {
  try {
    const v = localStorage.getItem(SORT_STORAGE_KEY);
    return v === "extension" || v === "source" ? v : "name";
  } catch {
    return "name";
  }
}

function blankFormat(): FileFormat {
  return {
    id: `custom.format-${Date.now().toString(36)}`,
    label: "",
    category: "custom",
    masks: [],
    view: "text",
    rules: {},
    priority: 10,
    builtin: false,
    enabled: true,
    version: 1,
  };
}

function downloadJson(filename: string, data: unknown): void {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}

function useFormats(): FileFormat[] {
  const [formats, setFormats] = useState<FileFormat[]>(() => listFormats());
  useEffect(() => subscribeFormats(() => setFormats(listFormats())), []);
  return formats;
}

/** Full-screen manager for the file-format registry (#38). */
export function FormatManager() {
  const open = useFormatManagerStore((s) => s.open);
  if (!open) return null;
  return <FormatManagerDialog />;
}

function FormatManagerDialog() {
  const tr = useT();
  const close = useFormatManagerStore((s) => s.closeManager);
  const formats = useFormats();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<SortKey>(readSort);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ format: FileFormat; isNew: boolean } | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = formats.filter((f) => {
      if (filter === "builtin" && !f.builtin) return false;
      if (filter === "custom" && f.builtin) return false;
      if (filter === "enabled" && !f.enabled) return false;
      if (filter === "disabled" && f.enabled) return false;
      if (filter === "modified" && !(f.builtin && isFormatOverridden(f.id))) return false;
      if (!q) return true;
      const hay = [f.label, f.id, f.category ?? "", f.view, ...f.masks, ...(f.detection ?? []).map((r) => r.pattern ?? "")]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
    const key = (f: FileFormat) =>
      sort === "extension" ? (f.masks[0] ?? "") : sort === "source" ? (f.builtin ? "1" : "0") + f.label : f.label;
    return list.sort((a, b) => key(a).localeCompare(key(b)));
  }, [formats, query, filter, sort]);

  const changeSort = (next: SortKey) => {
    setSort(next);
    try {
      localStorage.setItem(SORT_STORAGE_KEY, next);
    } catch {
      // Remembering the sort is a convenience only.
    }
  };

  const toggleEnabled = useCallback((f: FileFormat) => registerFormat({ ...f, enabled: !f.enabled }), []);

  const duplicate = useCallback(
    (f: FileFormat) => {
      const copy: FileFormat = {
        ...f,
        id: `custom.${f.id.replace(/[^a-zA-Z0-9._-]/g, "-")}-${Date.now().toString(36)}`.slice(0, 80),
        label: `${f.label} ${tr("formats.ui.copySuffix")}`,
        builtin: false,
        enabled: true,
        version: 1,
        updatedAt: undefined,
      };
      setEditing({ format: copy, isNew: true });
    },
    [tr]
  );

  const remove = useCallback(
    async (f: FileFormat) => {
      if (f.builtin) return;
      const ok = await requestConfirmation({
        title: tr("formats.ui.deleteTitle"),
        message: tr("formats.manager.deleteConfirm", { name: f.label }),
        confirmLabel: tr("formats.ui.action.delete"),
        destructive: true,
      });
      if (ok) {
        unregisterFormat(f.id);
        setSelectedId(null);
      }
    },
    [tr]
  );

  const exportOne = useCallback(
    (f: FileFormat) => {
      const pack = exportFormatPack([f]);
      downloadJson(`${f.id}.twincraft-formats.json`, pack);
      setNotice(tr("formats.ui.export.done", { count: pack.formats.length }));
    },
    [tr]
  );

  const exportAll = () => {
    const pack = exportFormatPack(formats.filter((f) => !f.builtin));
    downloadJson("twincraft-formats.json", pack);
    setNotice(tr("formats.ui.export.done", { count: pack.formats.length }));
  };

  const onListKey = (e: React.KeyboardEvent) => {
    const idx = visible.findIndex((f) => f.id === selectedId);
    const sel = idx >= 0 ? visible[idx] : undefined;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = Math.max(0, Math.min(visible.length - 1, idx + (e.key === "ArrowDown" ? 1 : -1)));
      setSelectedId(visible[next]?.id ?? null);
    } else if (e.key === "Enter" && sel) {
      e.preventDefault();
      setEditing({ format: sel, isNew: false });
    } else if (e.key === " " && sel) {
      e.preventDefault();
      toggleEnabled(sel);
    } else if (e.key === "Delete" && sel && !sel.builtin) {
      e.preventDefault();
      void remove(sel);
    }
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape" && !editing && !importOpen) {
        close();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close, editing, importOpen]);

  const saveEdited = (f: FileFormat) => {
    const prev = formats.find((x) => x.id === f.id);
    registerFormat({ ...f, version: (prev?.version ?? 0) + 1 });
    setEditing(null);
    setNotice(tr("formats.session.updatedNotice", { name: f.label }));
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-4" onClick={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="format-manager-title"
        data-testid="format-manager"
        onClick={(e) => e.stopPropagation()}
        className="flex h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-xl border border-tc-border bg-tc-panel text-tc-text shadow-2xl"
      >
        {editing ? (
          <FormatEditor
            key={editing.format.id}
            initial={editing.format}
            isNew={editing.isNew}
            onSave={saveEdited}
            onCancel={() => setEditing(null)}
            onDuplicate={duplicate}
          />
        ) : (
          <>
            <div className="flex items-start justify-between gap-3 border-b border-tc-border px-5 py-3">
              <div>
                <h2 id="format-manager-title" className="text-base font-semibold">
                  {tr("formats.manager.title")}
                </h2>
                <p className="text-xs text-tc-text-muted">{tr("formats.manager.subtitle")}</p>
              </div>
              <div className="flex items-center gap-2">
                <button type="button" data-testid="format-new-btn" onClick={() => setEditing({ format: blankFormat(), isNew: true })} className="inline-flex items-center gap-1 rounded bg-tc-blue px-3 py-1.5 text-xs font-medium text-white">
                  <Plus size={13} /> {tr("formats.manager.newFormat")}
                </button>
                <button type="button" data-testid="format-import-btn" onClick={() => setImportOpen(true)} className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-3 py-1.5 text-xs">
                  <Upload size={13} /> {tr("formats.manager.import")}
                </button>
                <button type="button" data-testid="format-export-all-btn" onClick={exportAll} className="toolbar-btn inline-flex items-center gap-1 rounded border border-tc-border px-3 py-1.5 text-xs">
                  <Download size={13} /> {tr("formats.manager.export")}
                </button>
                <button type="button" data-testid="format-manager-close" onClick={close} aria-label={tr("formats.ui.close")} className="toolbar-btn rounded p-1 text-tc-text-muted hover:text-tc-text">
                  <X size={16} />
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 border-b border-tc-border px-5 py-2 text-xs">
              <label className="relative min-w-[16rem] flex-1">
                <Search size={13} className="absolute left-2 top-1.5 text-tc-text-muted" />
                <input
                  ref={searchRef}
                  data-testid="format-search"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={tr("formats.manager.searchPlaceholder")}
                  aria-label={tr("formats.manager.searchPlaceholder")}
                  className="w-full rounded border border-tc-border bg-tc-bg py-1 pl-7 pr-2"
                />
              </label>
              <div role="group" aria-label={tr("formats.ui.filter.aria")} className="flex gap-1">
                {FILTERS.map((f) => (
                  <button
                    key={f}
                    type="button"
                    data-testid={`format-filter-${f}`}
                    aria-pressed={filter === f}
                    onClick={() => setFilter(f)}
                    className={clsx("rounded px-2 py-1", filter === f ? "bg-tc-blue/15 text-tc-blue" : "text-tc-text-muted hover:text-tc-text")}
                  >
                    {tr(`formats.manager.filter.${f}`)}
                  </button>
                ))}
              </div>
              <label className="flex items-center gap-1">
                {tr("formats.ui.sort.label")}
                <select data-testid="format-sort" value={sort} onChange={(e) => changeSort(e.target.value as SortKey)} className="rounded border border-tc-border bg-tc-bg px-1 py-1">
                  <option value="name">{tr("formats.ui.sort.name")}</option>
                  <option value="extension">{tr("formats.ui.sort.extension")}</option>
                  <option value="source">{tr("formats.ui.sort.source")}</option>
                </select>
              </label>
            </div>

            {notice && (
              <p role="status" data-testid="format-notice" className="border-b border-tc-border bg-tc-bg px-5 py-1.5 text-xs">
                {notice}
              </p>
            )}

            <div
              role="listbox"
              tabIndex={0}
              aria-label={tr("formats.ui.list.aria")}
              data-testid="format-list"
              onKeyDown={onListKey}
              className="min-h-0 flex-1 overflow-auto outline-none"
            >
              {visible.length === 0 ? (
                <p className="p-6 text-center text-sm text-tc-text-muted">
                  {formats.every((f) => f.builtin) && filter !== "builtin" && !query
                    ? tr("formats.manager.emptyCustom")
                    : tr("formats.manager.emptySearch")}
                </p>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-tc-panel text-tc-text-muted">
                    <tr>
                      <th className="px-4 py-2">{tr("formats.ui.col.name")}</th>
                      <th className="px-2 py-2">{tr("formats.ui.col.masks")}</th>
                      <th className="px-2 py-2">{tr("formats.ui.col.view")}</th>
                      <th className="px-2 py-2">{tr("formats.ui.col.rules")}</th>
                      <th className="px-2 py-2">{tr("formats.ui.col.source")}</th>
                      <th className="px-2 py-2">{tr("formats.ui.col.enabled")}</th>
                      <th className="px-2 py-2">{tr("formats.ui.col.actions")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visible.map((f) => {
                      const modified = f.builtin && isFormatOverridden(f.id);
                      return (
                        <tr
                          key={f.id}
                          role="option"
                          aria-selected={selectedId === f.id}
                          data-testid={`format-row-${f.id}`}
                          onClick={() => setSelectedId(f.id)}
                          onDoubleClick={() => setEditing({ format: f, isNew: false })}
                          className={clsx("cursor-default border-t border-tc-border/60", selectedId === f.id && "bg-tc-blue/10", !f.enabled && "opacity-60")}
                        >
                          <td className="px-4 py-1.5 font-medium">{f.label}</td>
                          <td className="max-w-[14rem] truncate px-2 py-1.5 font-mono" title={f.masks.join(", ")}>{f.masks.join(", ")}</td>
                          <td className="px-2 py-1.5">{f.view}</td>
                          <td className="max-w-[12rem] truncate px-2 py-1.5 text-tc-text-muted" title={summarizeFormatRules(f.rules)}>{summarizeFormatRules(f.rules)}</td>
                          <td className="px-2 py-1.5">
                            {f.builtin ? tr("formats.ui.source.builtin") : tr("formats.ui.source.custom")}
                            {modified && <span className="ml-1 rounded bg-amber-500/20 px-1 text-amber-700 dark:text-amber-300">{tr("formats.ui.source.modified")}</span>}
                          </td>
                          <td className="px-2 py-1.5">
                            <input type="checkbox" data-testid={`format-enabled-${f.id}`} checked={f.enabled} aria-label={f.enabled ? tr("formats.ui.action.disable") : tr("formats.ui.action.enable")} onChange={() => toggleEnabled(f)} />
                          </td>
                          <td className="px-2 py-1.5">
                            <span className="flex gap-1">
                              <button type="button" title={tr("formats.ui.action.edit")} aria-label={`${tr("formats.ui.action.edit")} ${f.label}`} data-testid={`format-edit-${f.id}`} onClick={() => setEditing({ format: f, isNew: false })}><Pencil size={13} /></button>
                              <button type="button" title={tr("formats.ui.action.duplicate")} aria-label={`${tr("formats.ui.action.duplicate")} ${f.label}`} data-testid={`format-duplicate-${f.id}`} onClick={() => duplicate(f)}><Copy size={13} /></button>
                              <button type="button" title={tr("formats.ui.action.export")} aria-label={`${tr("formats.ui.action.export")} ${f.label}`} onClick={() => exportOne(f)}><Download size={13} /></button>
                              {f.builtin && modified && (
                                <button type="button" title={tr("formats.ui.action.reset")} aria-label={`${tr("formats.ui.action.reset")} ${f.label}`} data-testid={`format-reset-${f.id}`} onClick={() => resetBuiltinFormat(f.id)}><RotateCcw size={13} /></button>
                              )}
                              {!f.builtin && (
                                <button type="button" title={tr("formats.ui.action.delete")} aria-label={`${tr("formats.ui.action.delete")} ${f.label}`} data-testid={`format-delete-${f.id}`} onClick={() => void remove(f)}><Trash2 size={13} /></button>
                              )}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
            <div className="max-h-56 overflow-auto border-t border-tc-border p-4">
              <h3 className="mb-2 text-xs font-semibold">{tr("formats.manager.testDetection")}</h3>
              <DetectionTester />
            </div>
          </>
        )}
        {importOpen && (
          <ImportPanel
            formats={formats}
            onClose={() => setImportOpen(false)}
            onDone={(msg) => {
              setImportOpen(false);
              setNotice(msg);
            }}
          />
        )}
      </div>
    </div>
  );
}

interface ImportPanelProps {
  formats: FileFormat[];
  onClose: () => void;
  onDone: (message: string) => void;
}

function ImportPanel({ formats, onClose, onDone }: ImportPanelProps) {
  const tr = useT();
  const [text, setText] = useState("");
  const [items, setItems] = useState<FormatImportPreviewItem[] | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [hasConversions, setHasConversions] = useState(false);

  const preview = (raw: string) => {
    const res = previewFormatPackImport(raw, formats);
    setProblems([...res.errors, ...res.warnings]);
    setItems(res.ok ? res.items : null);
    setHasConversions(res.hasConversions);
  };

  const loadFile = async (file: File | undefined) => {
    if (!file) return;
    if (file.size > MAX_FORMAT_PACK_BYTES) {
      setProblems([`Format pack exceeds ${Math.round(MAX_FORMAT_PACK_BYTES / 1024)} KB.`]);
      return;
    }
    const raw = await file.text();
    setText(raw);
    preview(raw);
  };

  const setResolution = (idx: number, resolution: FormatImportResolution) =>
    setItems((prev) => prev && prev.map((it, i) => (i === idx ? { ...it, resolution } : it)));

  const apply = () => {
    if (!items) return;
    // Keep a restore point so a bad import can be undone from the settings backup.
    useSettingsStore.getState().set("formats.backupJson", serializeFormatState().userFormatsJson);
    const { nextFormats, appliedCount } = applyFormatPackImport(formats, items, { enableConversions: false });
    for (const f of nextFormats) registerFormat(f);
    onDone(tr("formats.ui.import.applied", { count: appliedCount }));
  };

  return (
    <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/40 p-4" data-testid="format-import-panel">
      <div role="dialog" aria-modal="true" aria-label={tr("formats.ui.import.title")} className="flex max-h-full w-full max-w-2xl flex-col gap-3 overflow-auto rounded-lg border border-tc-border bg-tc-panel p-4 text-xs shadow-xl">
        <h3 className="text-sm font-semibold">{tr("formats.ui.import.title")}</h3>
        <p className="text-tc-text-muted">{tr("formats.ui.import.help")}</p>
        <textarea data-testid="format-import-text" aria-label={tr("formats.ui.import.textAria")} rows={6} value={text} onChange={(e) => { setText(e.target.value); setItems(null); }} className="w-full rounded border border-tc-border bg-tc-bg p-2 font-mono" />
        <div className="flex gap-2">
          <label className="cursor-pointer rounded border border-tc-border px-2 py-1">
            {tr("formats.ui.import.loadFile")}
            <input type="file" accept="application/json,.json" className="sr-only" onChange={(e) => void loadFile(e.target.files?.[0])} />
          </label>
          <button type="button" data-testid="format-import-preview" onClick={() => preview(text)} className="rounded border border-tc-border px-2 py-1">
            {tr("formats.ui.import.preview")}
          </button>
        </div>
        {problems.length > 0 && (
          <ul data-testid="format-import-problems" className="space-y-0.5 text-amber-600 dark:text-amber-400">
            {problems.map((p, i) => <li key={i}>{p}</li>)}
          </ul>
        )}
        {hasConversions && <p className="text-amber-600 dark:text-amber-400">{tr("formats.ui.import.conversionWarning")}</p>}
        {items && (
          <ul data-testid="format-import-items" className="space-y-1">
            {items.map((it, i) => (
              <li key={it.incoming.id} className="flex items-center justify-between gap-2 rounded border border-tc-border px-2 py-1">
                <span><strong>{it.incoming.label}</strong> <span className="text-tc-text-muted">({it.conflictKind})</span></span>
                <select aria-label={tr("formats.ui.import.resolution")} value={it.resolution} onChange={(e) => setResolution(i, e.target.value as FormatImportResolution)} className="rounded border border-tc-border bg-tc-bg px-1 py-0.5">
                  <option value="replace">{tr("formats.ui.import.res.replace")}</option>
                  <option value="merge">{tr("formats.ui.import.res.merge")}</option>
                  <option value="skip">{tr("formats.ui.import.res.skip")}</option>
                </select>
              </li>
            ))}
          </ul>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded border border-tc-border px-3 py-1">{tr("formats.ui.cancel")}</button>
          <button type="button" data-testid="format-import-apply" disabled={!items || items.length === 0} onClick={apply} className="rounded bg-tc-blue px-3 py-1 font-medium text-white disabled:opacity-40">
            {tr("formats.ui.import.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}
