import { useEffect, useState } from "react";
import {
  DEFAULT_FOLDER_CRITERIA,
  DEFAULT_VERSION_FIELDS,
  cloneFolderCriteria,
  type ContentTest,
  type FolderCriteria,
} from "@/lib/folder";
import { X, RotateCcw } from "lucide-react";

interface FolderCriteriaModalProps {
  criteria: FolderCriteria;
  onApply: (next: FolderCriteria) => void;
  onClose: () => void;
}

const CONTENT_OPTIONS: Array<{ value: ContentTest; label: string; hint: string }> = [
  { value: "none", label: "None (quick metadata only)", hint: "Never reads file contents." },
  {
    value: "auto",
    label: "Auto (binary < 64 MiB, CRC-32 >= 64 MiB)",
    hint: "Fast exact binary check for normal files, streaming CRC-32 for huge files.",
  },
  { value: "binary", label: "Binary (byte-for-byte)", hint: "Exact streamed equality with early exit." },
  {
    value: "crc32",
    label: "CRC-32 checksum",
    hint: "Streaming IEEE 802.3 checksum (not cryptographic; choose Binary for certainty).",
  },
  {
    value: "rules",
    label: "Rules-based (format & grammar)",
    hint: "Resolves format symmetrically, extracts document text when needed, applies comparison rules.",
  },
  {
    value: "structure",
    label: "Structure (JSON & YAML data)",
    hint: "JSON, YAML and TOML files are equal when their parsed data matches, ignoring formatting and key order. Other files use the rules-based test.",
  },
  {
    value: "version",
    label: "Version info (PE / Info.plist)",
    hint: "Compares selected version fields; files without version info report Unknown.",
  },
];

const VERSION_FIELD_CHOICES = [
  { id: "fileVersion", label: "File version" },
  { id: "productVersion", label: "Product version" },
  { id: "company", label: "Company" },
  { id: "product", label: "Product" },
  { id: "description", label: "Description" },
  { id: "copyright", label: "Copyright" },
];

export function FolderCriteriaModal({ criteria, onApply, onClose }: FolderCriteriaModalProps) {
  const [draft, setDraft] = useState<FolderCriteria>(() => cloneFolderCriteria(criteria));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const versionFields = draft.versionFields ?? [...DEFAULT_VERSION_FIELDS];

  const toggleVersionField = (field: string) => {
    const has = versionFields.includes(field);
    const next = has ? versionFields.filter((f) => f !== field) : [...versionFields, field];
    if (next.length === 0) return;
    setDraft((d) => ({ ...d, versionFields: next }));
  };

  return (
    <div
      className="absolute inset-0 z-40 flex items-center justify-center bg-black/45 p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="folder-criteria-title"
        data-testid="folder-criteria-dialog"
        className="flex max-h-[90vh] w-full max-w-xl flex-col rounded-lg border border-tc-border bg-tc-panel shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-tc-border px-4 py-3">
          <h2 id="folder-criteria-title" className="text-sm font-semibold">
            Folder Comparison Criteria
          </h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close criteria dialog"
            className="rounded p-1 text-tc-text-muted hover:bg-tc-bg hover:text-tc-text"
          >
            <X size={16} />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto px-4 py-3 text-sm">
          {/* Quick tests */}
          <fieldset className="space-y-2 rounded-md border border-tc-border p-3">
            <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-tc-text-muted">
              Quick tests (metadata)
            </legend>

            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={draft.quick.size}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, quick: { ...d.quick, size: e.target.checked } }))
                }
              />
              <span>Compare file size</span>
            </label>

            <div className="space-y-1.5">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={draft.quick.mtime.enabled}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      quick: { ...d.quick, mtime: { ...d.quick.mtime, enabled: e.target.checked } },
                    }))
                  }
                />
                <span>Compare timestamps (modified time)</span>
              </label>

              {draft.quick.mtime.enabled && (
                <div className="ml-6 grid grid-cols-1 gap-2 text-xs sm:grid-cols-2">
                  <label className="flex items-center gap-2">
                    <span className="text-tc-text-muted">Tolerance (ms):</span>
                    <input
                      type="number"
                      min={0}
                      step={500}
                      aria-label="Timestamp tolerance in milliseconds"
                      value={draft.quick.mtime.toleranceMs}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          quick: {
                            ...d.quick,
                            mtime: {
                              ...d.quick.mtime,
                              toleranceMs: Math.max(0, Number(e.target.value) || 0),
                            },
                          },
                        }))
                      }
                      className="w-24 rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs"
                    />
                  </label>
                  <label className="flex items-center gap-2">
                    <span className="text-tc-text-muted">Timezone:</span>
                    <select
                      aria-label="Timestamp timezone mode"
                      value={draft.quick.mtime.timezone}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          quick: {
                            ...d.quick,
                            mtime: {
                              ...d.quick.mtime,
                              timezone: e.target.value as "local" | "utc",
                            },
                          },
                        }))
                      }
                      className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs"
                    >
                      <option value="utc">UTC (absolute)</option>
                      <option value="local">Local wall-clock</option>
                    </select>
                  </label>
                  <label className="flex items-center gap-2 sm:col-span-2">
                    <input
                      type="checkbox"
                      checked={draft.quick.mtime.ignoreDst}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          quick: {
                            ...d.quick,
                            mtime: { ...d.quick.mtime, ignoreDst: e.target.checked },
                          },
                        }))
                      }
                    />
                    <span>Ignore 1-hour daylight-saving (DST) differences</span>
                  </label>
                </div>
              )}
            </div>

            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={draft.quick.caseSensitiveNames}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    quick: { ...d.quick, caseSensitiveNames: e.target.checked },
                  }))
                }
              />
              <span>Case-sensitive filenames</span>
            </label>

            <div className="space-y-1.5">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={draft.quick.attributes.enabled}
                  onChange={(e) =>
                    setDraft((d) => ({
                      ...d,
                      quick: {
                        ...d.quick,
                        attributes: { ...d.quick.attributes, enabled: e.target.checked },
                      },
                    }))
                  }
                />
                <span>Compare file attributes &amp; Unix metadata</span>
              </label>
              {draft.quick.attributes.enabled && (
                <div className="ml-6 flex flex-wrap gap-4 text-xs">
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={draft.quick.attributes.unixMode}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          quick: {
                            ...d.quick,
                            attributes: { ...d.quick.attributes, unixMode: e.target.checked },
                          },
                        }))
                      }
                    />
                    <span>Unix mode</span>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={draft.quick.attributes.uid}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          quick: {
                            ...d.quick,
                            attributes: { ...d.quick.attributes, uid: e.target.checked },
                          },
                        }))
                      }
                    />
                    <span>Owner (uid)</span>
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input
                      type="checkbox"
                      checked={draft.quick.attributes.gid}
                      onChange={(e) =>
                        setDraft((d) => ({
                          ...d,
                          quick: {
                            ...d.quick,
                            attributes: { ...d.quick.attributes, gid: e.target.checked },
                          },
                        }))
                      }
                    />
                    <span>Group (gid)</span>
                  </label>
                </div>
              )}
            </div>
          </fieldset>

          {/* Content comparison */}
          <fieldset className="space-y-2 rounded-md border border-tc-border p-3">
            <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-tc-text-muted">
              Content comparison
            </legend>

            <label className="block space-y-1">
              <span className="text-xs text-tc-text-muted">Content test</span>
              <select
                aria-label="Content comparison method"
                data-testid="criteria-content-select"
                value={draft.content}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, content: e.target.value as ContentTest }))
                }
                className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1.5 text-sm"
              >
                {CONTENT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <p className="text-xs text-tc-text-muted">
              {CONTENT_OPTIONS.find((o) => o.value === draft.content)?.hint}
            </p>

            {draft.content === "version" && (
              <div className="space-y-1 pt-1">
                <div className="text-xs font-medium text-tc-text-muted">Version fields to compare</div>
                <div className="flex flex-wrap gap-3 text-xs">
                  {VERSION_FIELD_CHOICES.map((f) => (
                    <label key={f.id} className="flex items-center gap-1.5">
                      <input
                        type="checkbox"
                        checked={versionFields.includes(f.id)}
                        onChange={() => toggleVersionField(f.id)}
                      />
                      <span>{f.label}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}

            {draft.content !== "none" && (
              <div className="grid grid-cols-1 gap-2 pt-1 sm:grid-cols-2">
                <label className="block space-y-1">
                  <span className="text-xs text-tc-text-muted">Run content test</span>
                  <select
                    aria-label="When to run content test"
                    data-testid="criteria-content-when-select"
                    value={draft.contentWhen}
                    onChange={(e) =>
                      setDraft((d) => ({
                        ...d,
                        contentWhen: e.target.value as FolderCriteria["contentWhen"],
                      }))
                    }
                    className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs"
                  >
                    <option value="if-quick-same">When quick tests match</option>
                    <option value="always">Always</option>
                    <option value="if-quick-different">Only when quick tests differ</option>
                  </select>
                </label>

                <label className="flex items-center gap-2 self-end pb-1 text-xs">
                  <input
                    type="checkbox"
                    data-testid="criteria-override-quick-checkbox"
                    checked={draft.overrideQuick}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, overrideQuick: e.target.checked }))
                    }
                  />
                  <span>Override quick-test differences</span>
                </label>
              </div>
            )}
          </fieldset>

          {/* Symlinks & OS files */}
          <fieldset className="space-y-2 rounded-md border border-tc-border p-3">
            <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-tc-text-muted">
              Symlinks &amp; OS files
            </legend>

            <label className="block space-y-1">
              <span className="text-xs text-tc-text-muted">Symbolic links</span>
              <select
                aria-label="Symbolic link handling"
                data-testid="criteria-symlinks-select"
                value={draft.followSymlinks}
                onChange={(e) =>
                  setDraft((d) => ({
                    ...d,
                    followSymlinks: e.target.value as FolderCriteria["followSymlinks"],
                  }))
                }
                className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1.5 text-sm"
              >
                <option value="never">Never follow (compare as links)</option>
                <option value="within-root">Follow only within root folder</option>
                <option value="always">Always follow (detect cycles)</option>
              </select>
            </label>

            <label className="flex items-center gap-2 text-xs">
              <input
                type="checkbox"
                checked={draft.ignoreProtectedOsFiles}
                onChange={(e) =>
                  setDraft((d) => ({ ...d, ignoreProtectedOsFiles: e.target.checked }))
                }
              />
              <span>Ignore OS-protected system files (desktop provider only)</span>
            </label>
          </fieldset>
        </div>

        <div className="flex items-center justify-between border-t border-tc-border px-4 py-3">
          <button
            type="button"
            onClick={() => setDraft(cloneFolderCriteria(DEFAULT_FOLDER_CRITERIA))}
            className="toolbar-btn flex items-center gap-1.5 rounded-md border border-tc-border px-2.5 py-1.5 text-xs text-tc-text-muted hover:text-tc-text"
          >
            <RotateCcw size={13} /> Reset defaults
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="toolbar-btn rounded-md border border-tc-border px-3 py-1.5 text-sm"
            >
              Cancel
            </button>
            <button
              type="button"
              data-testid="criteria-apply-btn"
              onClick={() => {
                onApply(draft);
                onClose();
              }}
              className="btn-primary rounded-md px-3 py-1.5 text-sm font-medium text-white"
            >
              Apply
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
