import { useEffect, useMemo, useState } from "react";
import { clsx } from "clsx";
import { AlertTriangle, BookmarkPlus, Check, RotateCcw, Trash2, X } from "lucide-react";
import {
  ALL_STATUS_GROUPS,
  BUILTIN_DISPLAY_FILTERS,
  BUILTIN_FILTER_PRESETS,
  STATUS_GROUP_LABELS,
  applyFilterPreset,
  createDefaultFilterState,
  createDefaultNameFilter,
  parseFilterExpressionText,
  parseMaskInputList,
  parseSizeWithUnit,
  validateNameFilter,
  type FilterPreset,
  type FilterState,
  type NameFilter,
  type StatusGroup,
} from "@/lib/folder";

export type FilterDialogTab = "display" | "name" | "other" | "presets";

export interface FolderFilterDialogProps {
  initialTab?: FilterDialogTab;
  filterState: FilterState;
  workspacePresets: readonly FilterPreset[];
  onApply: (next: FilterState) => void;
  onSavePreset: (preset: FilterPreset) => void;
  onDeletePreset: (presetId: string) => void;
  onClose: () => void;
}

function joinMasks(list: readonly string[]): string {
  return list.join("; ");
}

function msToDateInput(ms?: number | null): string {
  if (!ms || !Number.isFinite(ms)) return "";
  const d = new Date(ms);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function dateInputToMs(val: string, endOfDay = false): number | null {
  if (!val.trim()) return null;
  const parsed = Date.parse(endOfDay ? `${val}T23:59:59.999` : `${val}T00:00:00.000`);
  return Number.isFinite(parsed) ? parsed : null;
}

export function FolderFilterDialog({
  initialTab = "display",
  filterState,
  workspacePresets,
  onApply,
  onSavePreset,
  onDeletePreset,
  onClose,
}: FolderFilterDialogProps) {
  const [tab, setTab] = useState<FilterDialogTab>(initialTab);
  const [draft, setDraft] = useState<FilterState>(() => ({
    ...createDefaultFilterState(),
    ...filterState,
    includeGroups: [...filterState.includeGroups],
    excludeGroups: [...filterState.excludeGroups],
    nameFilter: { ...createDefaultNameFilter(), ...(filterState.nameFilter ?? {}) },
    otherFilters: { ...(filterState.otherFilters ?? {}) },
  }));

  // Raw text inputs for masks, extensions, size, and custom expression
  const [incFilesText, setIncFilesText] = useState(() =>
    joinMasks(filterState.nameFilter?.includeFiles ?? [])
  );
  const [excFilesText, setExcFilesText] = useState(() =>
    joinMasks(filterState.nameFilter?.excludeFiles ?? [])
  );
  const [incFoldersText, setIncFoldersText] = useState(() =>
    joinMasks(filterState.nameFilter?.includeFolders ?? [])
  );
  const [excFoldersText, setExcFoldersText] = useState(() =>
    joinMasks(filterState.nameFilter?.excludeFolders ?? [])
  );
  const [exprText, setExprText] = useState(() =>
    filterState.customExpressionText ??
    (filterState.customExpression ? JSON.stringify(filterState.customExpression) : "")
  );
  const [minSizeText, setMinSizeText] = useState(() =>
    filterState.otherFilters?.sizeRange?.minBytes != null
      ? String(filterState.otherFilters.sizeRange.minBytes)
      : ""
  );
  const [maxSizeText, setMaxSizeText] = useState(() =>
    filterState.otherFilters?.sizeRange?.maxBytes != null
      ? String(filterState.otherFilters.sizeRange.maxBytes)
      : ""
  );
  const [extText, setExtText] = useState(() =>
    (filterState.otherFilters?.extensions ?? []).join(", ")
  );
  const [presetName, setPresetName] = useState("");
  const [presetDesc, setPresetDesc] = useState("");

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const parsedExpr = useMemo(() => {
    const trimmed = exprText.trim();
    if (!trimmed) return { empty: true as const };
    return parseFilterExpressionText(trimmed);
  }, [exprText]);

  const compiledNameDraft = useMemo<NameFilter>(
    () => ({
      ...(draft.nameFilter ?? createDefaultNameFilter()),
      includeFiles: parseMaskInputList(incFilesText),
      excludeFiles: parseMaskInputList(excFilesText),
      includeFolders: parseMaskInputList(incFoldersText),
      excludeFolders: parseMaskInputList(excFoldersText),
    }),
    [draft.nameFilter, incFilesText, excFilesText, incFoldersText, excFoldersText]
  );

  const nameValidation = useMemo(
    () => validateNameFilter(compiledNameDraft),
    [compiledNameDraft]
  );

  const sizeError = useMemo(() => {
    if (minSizeText.trim() && parseSizeWithUnit(minSizeText) === null) {
      return `Invalid minimum size "${minSizeText}". Examples: 512, 10 KB, 2 MB.`;
    }
    if (maxSizeText.trim() && parseSizeWithUnit(maxSizeText) === null) {
      return `Invalid maximum size "${maxSizeText}". Examples: 512, 10 KB, 2 MB.`;
    }
    const minB = minSizeText.trim() ? parseSizeWithUnit(minSizeText) : null;
    const maxB = maxSizeText.trim() ? parseSizeWithUnit(maxSizeText) : null;
    if (minB !== null && maxB !== null && minB > maxB) {
      return "Minimum size cannot exceed maximum size.";
    }
    return null;
  }, [minSizeText, maxSizeText]);

  const exprError = "error" in parsedExpr ? parsedExpr.error : null;
  const hasValidationError = Boolean(exprError || !nameValidation.valid || sizeError);

  const buildFinalState = (): FilterState => {
    const minB = minSizeText.trim() ? parseSizeWithUnit(minSizeText) : null;
    const maxB = maxSizeText.trim() ? parseSizeWithUnit(maxSizeText) : null;
    const exts = extText
      .split(/[,;\s]+/)
      .map((s) => s.trim().replace(/^\./, "").toLowerCase())
      .filter(Boolean);

    return {
      ...draft,
      customExpression: "expression" in parsedExpr ? parsedExpr.expression : null,
      customExpressionText: exprText.trim(),
      nameFilter: compiledNameDraft,
      otherFilters: {
        ...(draft.otherFilters ?? {}),
        sizeRange: minB !== null || maxB !== null ? { minBytes: minB, maxBytes: maxB } : undefined,
        extensions: exts.length > 0 ? Array.from(new Set(exts)) : undefined,
      },
    };
  };

  const handleApply = () => {
    if (hasValidationError) return;
    onApply(buildFinalState());
    onClose();
  };

  const handleSavePreset = () => {
    const name = presetName.trim();
    if (!name || hasValidationError) return;
    const finalState = buildFinalState();
    const preset: FilterPreset = {
      id: `preset_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name,
      ...(presetDesc.trim() ? { description: presetDesc.trim() } : {}),
      filterState: {
        ...finalState,
        activePresetId: null,
        activePresetName: null,
      },
    };
    onSavePreset(preset);
    setPresetName("");
    setPresetDesc("");
  };

  const handleSelectPreset = (preset: FilterPreset) => {
    const applied = applyFilterPreset(preset);
    onApply(applied);
    onClose();
  };

  const toggleGroup = (listKey: "includeGroups" | "excludeGroups", group: StatusGroup) => {
    const otherKey = listKey === "includeGroups" ? "excludeGroups" : "includeGroups";
    setDraft((prev) => {
      const has = prev[listKey].includes(group);
      return {
        ...prev,
        [listKey]: has ? prev[listKey].filter((g) => g !== group) : [...prev[listKey], group],
        [otherKey]: prev[otherKey].filter((g) => g !== group),
        activePresetId: null,
        activePresetName: null,
      };
    });
  };

  const handleReset = () => {
    const def = createDefaultFilterState();
    setDraft(def);
    setIncFilesText("");
    setExcFilesText("");
    setIncFoldersText("");
    setExcFoldersText("");
    setExprText("");
    setMinSizeText("");
    setMaxSizeText("");
    setExtText("");
  };

  return (
    <div
      className="fixed inset-0 z-40 flex items-center justify-center bg-black/45 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-filter-dialog-title"
        data-testid="folder-filter-dialog"
        onClick={(e) => e.stopPropagation()}
        className="flex max-h-[88vh] w-full max-w-2xl flex-col rounded-lg border border-bc-border bg-bc-panel shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-bc-border px-4 py-3">
          <h2 id="folder-filter-dialog-title" className="text-sm font-semibold text-bc-text">
            Folder Filters &amp; Presets
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close filter dialog"
            className="rounded p-1 text-bc-text-muted hover:bg-bc-bg hover:text-bc-text"
          >
            <X size={16} />
          </button>
        </div>

        {/* Tabs */}
        <div
          role="tablist"
          aria-label="Filter settings tabs"
          className="flex border-b border-bc-border bg-bc-bg/40 px-4"
        >
          {(
            [
              { id: "display", label: "Display" },
              { id: "name", label: "Name" },
              { id: "other", label: "Other" },
              { id: "presets", label: "Presets" },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              aria-selected={tab === t.id}
              data-testid={`filter-tab-${t.id}`}
              onClick={() => setTab(t.id)}
              className={clsx(
                "border-b-2 px-3 py-2 text-xs font-medium transition-colors",
                tab === t.id
                  ? "border-bc-blue text-bc-blue"
                  : "border-transparent text-bc-text-muted hover:text-bc-text"
              )}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* Tab panels */}
        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3 text-xs">
          {tab === "display" && (
            <div className="space-y-4">
              <label className="block space-y-1">
                <span className="font-medium text-bc-text-muted">Active display filter</span>
                <select
                  data-testid="filter-dialog-active-select"
                  value={draft.activeId}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      activeId: e.target.value,
                      activePresetId: null,
                      activePresetName: null,
                    }))
                  }
                  className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 text-sm text-bc-text"
                >
                  {BUILTIN_DISPLAY_FILTERS.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.label}
                    </option>
                  ))}
                </select>
              </label>

              <fieldset className="space-y-2 rounded border border-bc-border p-3">
                <legend className="px-1 font-semibold uppercase tracking-wide text-bc-text-muted">
                  Status group overrides
                </legend>
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-3">
                  {ALL_STATUS_GROUPS.map((g) => (
                    <div
                      key={g}
                      className="flex items-center justify-between rounded border border-bc-border/60 bg-bc-bg/50 px-2 py-1"
                    >
                      <span className="font-medium">{STATUS_GROUP_LABELS[g]}</span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => toggleGroup("includeGroups", g)}
                          aria-pressed={draft.includeGroups.includes(g)}
                          className={clsx(
                            "rounded px-1.5 py-px text-[10px] font-semibold",
                            draft.includeGroups.includes(g)
                              ? "bg-bc-blue text-white"
                              : "border border-bc-border text-bc-text-muted hover:text-bc-text"
                          )}
                        >
                          +In
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleGroup("excludeGroups", g)}
                          aria-pressed={draft.excludeGroups.includes(g)}
                          className={clsx(
                            "rounded px-1.5 py-px text-[10px] font-semibold",
                            draft.excludeGroups.includes(g)
                              ? "bg-bc-error text-white"
                              : "border border-bc-border text-bc-text-muted hover:text-bc-text"
                          )}
                        >
                          −Ex
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </fieldset>

              <div className="space-y-1.5">
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">
                    Custom filter expression (DSL or JSON; never eval&apos;d)
                  </span>
                  <textarea
                    rows={3}
                    data-testid="filter-custom-expression-input"
                    value={exprText}
                    onChange={(e) => {
                      setExprText(e.target.value);
                      if (e.target.value.trim() && draft.activeId === "all") {
                        setDraft((d) => ({ ...d, activeId: "custom" }));
                      }
                    }}
                    placeholder='ext == "ts" AND size > 10KB AND NOT status == "equal"'
                    className="w-full rounded border border-bc-border bg-bc-bg p-2 font-mono text-xs text-bc-text outline-none focus:border-bc-blue"
                    spellCheck={false}
                  />
                </label>
                <p className="text-[11px] text-bc-text-muted">
                  Fields: <code>name, path, ext, size, mtime, status, mode, crc32</code>. Ops:{" "}
                  <code>==, !=, contains, matches, &gt;, &gt;=, &lt;, &lt;=</code>. Combinators:{" "}
                  <code>AND, OR, NOT, ( )</code>.
                </p>
                {exprError && (
                  <div
                    role="alert"
                    data-testid="filter-expression-validation-error"
                    className="flex items-center gap-1.5 rounded border border-bc-error/40 bg-bc-error/10 px-2.5 py-1.5 text-bc-error"
                  >
                    <AlertTriangle size={13} className="shrink-0" />
                    <span>{exprError}</span>
                  </div>
                )}
              </div>

              <div className="flex flex-wrap gap-4 pt-1">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={draft.showSuppressed}
                    onChange={(e) => setDraft((d) => ({ ...d, showSuppressed: e.target.checked }))}
                  />
                  <span>Show suppressed items (dimmed, non-operable)</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={draft.showEmptyFolders}
                    onChange={(e) => setDraft((d) => ({ ...d, showEmptyFolders: e.target.checked }))}
                  />
                  <span>Show empty folders</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={draft.showIgnored}
                    onChange={(e) => setDraft((d) => ({ ...d, showIgnored: e.target.checked }))}
                  />
                  <span>Show gitignored items</span>
                </label>
              </div>
            </div>
          )}

          {tab === "name" && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">Include files</span>
                  <input
                    type="text"
                    data-testid="filter-name-include-files"
                    value={incFilesText}
                    onChange={(e) => setIncFilesText(e.target.value)}
                    placeholder="*.ts; *.tsx; !*.test.ts"
                    className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 font-mono text-xs text-bc-text"
                    spellCheck={false}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">Exclude files</span>
                  <input
                    type="text"
                    data-testid="filter-name-exclude-files"
                    value={excFilesText}
                    onChange={(e) => setExcFilesText(e.target.value)}
                    placeholder="*.log; *.map; ./secret.env"
                    className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 font-mono text-xs text-bc-text"
                    spellCheck={false}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">Include folders</span>
                  <input
                    type="text"
                    data-testid="filter-name-include-folders"
                    value={incFoldersText}
                    onChange={(e) => setIncFoldersText(e.target.value)}
                    placeholder="src/; packages/**"
                    className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 font-mono text-xs text-bc-text"
                    spellCheck={false}
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">Exclude folders</span>
                  <input
                    type="text"
                    data-testid="filter-name-exclude-folders"
                    value={excFoldersText}
                    onChange={(e) => setExcFoldersText(e.target.value)}
                    placeholder="node_modules/; dist/; build/"
                    className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 font-mono text-xs text-bc-text"
                    spellCheck={false}
                  />
                </label>
              </div>

              <div className="flex flex-wrap gap-4">
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={draft.nameFilter?.relative ?? true}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        nameFilter: { ...(d.nameFilter ?? createDefaultNameFilter()), relative: e.target.checked },
                      }))
                    }
                  />
                  <span>Anchor relative masks (<code>p/f</code>) to compared root</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={draft.nameFilter?.caseSensitive ?? false}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        nameFilter: { ...(d.nameFilter ?? createDefaultNameFilter()), caseSensitive: e.target.checked },
                      }))
                    }
                  />
                  <span>Case-sensitive</span>
                </label>
                <label className="flex items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={draft.nameFilter?.excludeWins ?? true}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        nameFilter: { ...(d.nameFilter ?? createDefaultNameFilter()), excludeWins: e.target.checked },
                      }))
                    }
                  />
                  <span>Exclude wins over include</span>
                </label>
              </div>

              <div className="rounded border border-bc-border/60 bg-bc-bg/50 p-2.5 text-[11px] text-bc-text-muted">
                <strong>Mask syntax:</strong> separate patterns with <code>;</code> or <code>|</code>.{" "}
                <code>*</code> within segment, <code>**</code> across segments, <code>?</code> single char,{" "}
                <code>./f</code> root only, <code>.../f</code> any depth, trailing <code>/</code> folders only,{" "}
                leading <code>!</code> negates within list, escape literals with <code>\*</code>, <code>\?</code>,{" "}
                <code>\\</code>.
              </div>

              {!nameValidation.valid && (
                <div
                  role="alert"
                  className="rounded border border-bc-error/40 bg-bc-error/10 px-2.5 py-1.5 text-bc-error"
                >
                  {nameValidation.errors.join(" ")}
                </div>
              )}
            </div>
          )}

          {tab === "other" && (
            <div className="space-y-4">
              {/* Modified date range */}
              <fieldset className="space-y-2 rounded border border-bc-border p-3">
                <legend className="px-1 font-semibold uppercase tracking-wide text-bc-text-muted">
                  Modified date
                </legend>
                <div className="flex flex-wrap items-center gap-3">
                  <select
                    aria-label="Date filter mode"
                    data-testid="filter-other-date-mode"
                    value={draft.otherFilters?.dateRange?.mode ?? "none"}
                    onChange={(e) => {
                      const mode = e.target.value as "none" | "absolute" | "relative";
                      setDraft((d) => ({
                        ...d,
                        otherFilters: {
                          ...(d.otherFilters ?? {}),
                          dateRange:
                            mode === "none"
                              ? { mode: "none" }
                              : mode === "relative"
                                ? { mode: "relative", relativeDays: d.otherFilters?.dateRange?.relativeDays ?? 7 }
                                : { mode: "absolute", fromMs: d.otherFilters?.dateRange?.fromMs ?? null, toMs: d.otherFilters?.dateRange?.toMs ?? null },
                        },
                      }));
                    }}
                    className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                  >
                    <option value="none">Any date</option>
                    <option value="relative">Relative (last N days)</option>
                    <option value="absolute">Absolute date range</option>
                  </select>

                  {draft.otherFilters?.dateRange?.mode === "relative" && (
                    <label className="flex items-center gap-1.5">
                      <span>Within last</span>
                      <input
                        type="number"
                        min={1}
                        max={3650}
                        data-testid="filter-other-date-days"
                        value={draft.otherFilters.dateRange.relativeDays ?? 7}
                        onChange={(e) =>
                          setDraft((d) => ({
                            ...d,
                            otherFilters: {
                              ...(d.otherFilters ?? {}),
                              dateRange: {
                                mode: "relative",
                                relativeDays: Math.max(1, Number(e.target.value) || 1),
                              },
                            },
                          }))
                        }
                        className="w-20 rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                      />
                      <span>day(s)</span>
                    </label>
                  )}

                  {draft.otherFilters?.dateRange?.mode === "absolute" && (
                    <div className="flex flex-wrap items-center gap-2">
                      <label className="flex items-center gap-1">
                        <span>From:</span>
                        <input
                          type="date"
                          value={msToDateInput(draft.otherFilters.dateRange.fromMs)}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              otherFilters: {
                                ...(d.otherFilters ?? {}),
                                dateRange: {
                                  ...(d.otherFilters?.dateRange ?? { mode: "absolute" }),
                                  mode: "absolute",
                                  fromMs: dateInputToMs(e.target.value, false),
                                },
                              },
                            }))
                          }
                          className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                        />
                      </label>
                      <label className="flex items-center gap-1">
                        <span>To:</span>
                        <input
                          type="date"
                          value={msToDateInput(draft.otherFilters.dateRange.toMs)}
                          onChange={(e) =>
                            setDraft((d) => ({
                              ...d,
                              otherFilters: {
                                ...(d.otherFilters ?? {}),
                                dateRange: {
                                  ...(d.otherFilters?.dateRange ?? { mode: "absolute" }),
                                  mode: "absolute",
                                  toMs: dateInputToMs(e.target.value, true),
                                },
                              },
                            }))
                          }
                          className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                        />
                      </label>
                    </div>
                  )}
                </div>
              </fieldset>

              {/* Size range & Extensions */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">Min size (e.g. 10 KB, 2 MB)</span>
                  <input
                    type="text"
                    data-testid="filter-other-min-size"
                    value={minSizeText}
                    onChange={(e) => setMinSizeText(e.target.value)}
                    placeholder="e.g. 1 KB"
                    className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 text-xs"
                  />
                </label>
                <label className="block space-y-1">
                  <span className="font-medium text-bc-text-muted">Max size (e.g. 50 MB)</span>
                  <input
                    type="text"
                    data-testid="filter-other-max-size"
                    value={maxSizeText}
                    onChange={(e) => setMaxSizeText(e.target.value)}
                    placeholder="e.g. 10 MB"
                    className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 text-xs"
                  />
                </label>
              </div>
              {sizeError && (
                <div role="alert" className="text-bc-error">
                  {sizeError}
                </div>
              )}

              <label className="block space-y-1">
                <span className="font-medium text-bc-text-muted">Extensions (comma-separated, without dots)</span>
                <input
                  type="text"
                  data-testid="filter-other-extensions"
                  value={extText}
                  onChange={(e) => setExtText(e.target.value)}
                  placeholder="ts, tsx, md, json"
                  className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1.5 font-mono text-xs"
                />
              </label>

              {/* Attributes & Owner/Group */}
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <fieldset className="space-y-1.5 rounded border border-bc-border p-2.5">
                  <legend className="px-1 font-semibold uppercase tracking-wide text-bc-text-muted">
                    Attributes (where supported)
                  </legend>
                  {(
                    [
                      { key: "readOnly", label: "Read-only" },
                      { key: "hidden", label: "Hidden" },
                      { key: "system", label: "System" },
                      { key: "archive", label: "Archive" },
                    ] as const
                  ).map(({ key, label }) => {
                    const val = draft.otherFilters?.attributes?.[key];
                    return (
                      <label key={key} className="flex items-center justify-between gap-2">
                        <span>{label}</span>
                        <select
                          aria-label={`${label} attribute filter`}
                          value={val === true ? "yes" : val === false ? "no" : "any"}
                          onChange={(e) => {
                            const nextVal =
                              e.target.value === "yes" ? true : e.target.value === "no" ? false : null;
                            setDraft((d) => ({
                              ...d,
                              otherFilters: {
                                ...(d.otherFilters ?? {}),
                                attributes: {
                                  ...(d.otherFilters?.attributes ?? {}),
                                  [key]: nextVal,
                                },
                              },
                            }));
                          }}
                          className="rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-xs"
                        >
                          <option value="any">Any</option>
                          <option value="yes">Required</option>
                          <option value="no">Exclude</option>
                        </select>
                      </label>
                    );
                  })}
                </fieldset>

                <fieldset className="space-y-2 rounded border border-bc-border p-2.5">
                  <legend className="px-1 font-semibold uppercase tracking-wide text-bc-text-muted">
                    Owner / Group (desktop)
                  </legend>
                  <label className="block space-y-1">
                    <span className="text-bc-text-muted">Owner UID</span>
                    <input
                      type="number"
                      min={0}
                      value={draft.otherFilters?.ownerUid ?? ""}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          otherFilters: {
                            ...(d.otherFilters ?? {}),
                            ownerUid: e.target.value === "" ? null : Number(e.target.value),
                          },
                        }))
                      }
                      placeholder="Any"
                      className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                    />
                  </label>
                  <label className="block space-y-1">
                    <span className="text-bc-text-muted">Group GID</span>
                    <input
                      type="number"
                      min={0}
                      value={draft.otherFilters?.groupGid ?? ""}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          otherFilters: {
                            ...(d.otherFilters ?? {}),
                            groupGid: e.target.value === "" ? null : Number(e.target.value),
                          },
                        }))
                      }
                      placeholder="Any"
                      className="w-full rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                    />
                  </label>
                </fieldset>
              </div>
            </div>
          )}

          {tab === "presets" && (
            <div className="space-y-4">
              <div className="space-y-1.5">
                <h3 className="font-semibold uppercase tracking-wide text-bc-text-muted">
                  Built-in presets
                </h3>
                <div className="space-y-1.5">
                  {BUILTIN_FILTER_PRESETS.map((p) => {
                    const active = filterState.activePresetId === p.id;
                    return (
                      <div
                        key={p.id}
                        className={clsx(
                          "flex items-center justify-between gap-2 rounded border px-3 py-2",
                          active ? "border-bc-blue bg-bc-blue/10" : "border-bc-border bg-bc-bg/40"
                        )}
                      >
                        <div>
                          <div className="font-semibold text-bc-text">{p.name}</div>
                          {p.description && (
                            <div className="text-[11px] text-bc-text-muted">{p.description}</div>
                          )}
                        </div>
                        <button
                          type="button"
                          data-testid={`apply-preset-${p.id}`}
                          onClick={() => handleSelectPreset(p)}
                          className="toolbar-btn inline-flex items-center gap-1 rounded border border-bc-border px-2.5 py-1 text-xs font-medium text-bc-text hover:bg-bc-panel"
                        >
                          {active && <Check size={12} className="text-bc-blue" />} Apply
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <h3 className="font-semibold uppercase tracking-wide text-bc-text-muted">
                  Workspace presets ({workspacePresets.length})
                </h3>
                {workspacePresets.length === 0 ? (
                  <p className="text-bc-text-muted">
                    No saved workspace presets yet. Save your current filter configuration below.
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {workspacePresets.map((p) => {
                      const active = filterState.activePresetId === p.id;
                      return (
                        <div
                          key={p.id}
                          data-testid={`workspace-preset-row-${p.name}`}
                          className={clsx(
                            "flex items-center justify-between gap-2 rounded border px-3 py-2",
                            active ? "border-bc-blue bg-bc-blue/10" : "border-bc-border bg-bc-bg/40"
                          )}
                        >
                          <div>
                            <div className="font-semibold text-bc-text">{p.name}</div>
                            {p.description && (
                              <div className="text-[11px] text-bc-text-muted">{p.description}</div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              data-testid={`apply-workspace-preset-${p.name}`}
                              onClick={() => handleSelectPreset(p)}
                              className="toolbar-btn rounded border border-bc-border px-2.5 py-1 text-xs font-medium text-bc-text hover:bg-bc-panel"
                            >
                              Apply
                            </button>
                            <button
                              type="button"
                              aria-label={`Delete preset ${p.name}`}
                              onClick={() => onDeletePreset(p.id)}
                              className="toolbar-btn rounded p-1 text-bc-text-muted hover:text-bc-diff"
                            >
                              <Trash2 size={13} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="space-y-2 rounded border border-bc-border p-3">
                <div className="font-semibold text-bc-text">Save current filters as workspace preset</div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  <input
                    type="text"
                    data-testid="filter-preset-name-input"
                    value={presetName}
                    onChange={(e) => setPresetName(e.target.value)}
                    placeholder="Preset name (e.g. Review TS diffs)"
                    className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                  />
                  <input
                    type="text"
                    value={presetDesc}
                    onChange={(e) => setPresetDesc(e.target.value)}
                    placeholder="Optional description"
                    className="rounded border border-bc-border bg-bc-bg px-2 py-1 text-xs"
                  />
                </div>
                <button
                  type="button"
                  data-testid="filter-save-preset-btn"
                  disabled={!presetName.trim() || hasValidationError}
                  onClick={handleSavePreset}
                  className="toolbar-btn inline-flex items-center gap-1.5 rounded border border-bc-blue/40 bg-bc-blue/10 px-3 py-1 text-xs font-medium text-bc-blue disabled:opacity-40"
                >
                  <BookmarkPlus size={13} /> Save preset
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-bc-border px-4 py-3">
          <button
            type="button"
            onClick={handleReset}
            className="toolbar-btn inline-flex items-center gap-1.5 rounded-md border border-bc-border px-2.5 py-1.5 text-xs text-bc-text-muted hover:text-bc-text"
          >
            <RotateCcw size={13} /> Reset all
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="toolbar-btn rounded-md border border-bc-border px-3 py-1.5 text-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="filter-dialog-apply-btn"
              disabled={hasValidationError}
              onClick={handleApply}
              className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white disabled:opacity-40"
            >
              Apply
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
