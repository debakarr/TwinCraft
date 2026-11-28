import { useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { clsx } from "clsx";
import {
  COMPARISON_RULE_PRESETS,
  DETECTION_RULE_KINDS,
  FORMAT_CATEGORIES,
  VALID_FORMAT_VIEWS,
  applyRulesPreset,
  detectFormatConflicts,
  detectRulesPreset,
  listFormats,
  resolveInheritedRulesForFormat,
  sanitizeImportedFormat,
  validateFormatDefinition,
  type ConversionFailureMode,
  type DetectionRule,
  type DetectionRuleKind,
  type FileFormat,
  type FormatValidationIssue,
  type RulesPresetId,
} from "@/lib/formats";
import { useT } from "@/lib/i18n";
import { DetectionTester } from "./DetectionTester";

type EditorTab = "general" | "detection" | "comparison" | "grammar" | "conversion" | "advanced";
const TABS: readonly EditorTab[] = [
  "general",
  "detection",
  "comparison",
  "grammar",
  "conversion",
  "advanced",
];

const FAILURE_MODES: readonly ConversionFailureMode[] = ["compare-raw", "show-unsupported", "fail"];

let ruleSeq = 0;
function newRule(kind: DetectionRuleKind): DetectionRule {
  ruleSeq += 1;
  return { id: `rule-${Date.now().toString(36)}-${ruleSeq}`, kind, include: true, score: 10, pattern: "" };
}

interface FormatEditorProps {
  initial: FileFormat;
  isNew: boolean;
  onSave: (format: FileFormat) => void;
  onCancel: () => void;
  onDuplicate: (format: FileFormat) => void;
}

const inputCls = "w-full rounded border border-dv-border bg-dv-bg px-2 py-1 text-xs disabled:opacity-60";
const labelCls = "block text-xs";
const captionCls = "mb-1 block font-medium text-dv-text-muted";

/** Tabbed format editor with live validation and detection preview (#38). */
export function FormatEditor({ initial, isNew, onSave, onCancel, onDuplicate }: FormatEditorProps) {
  const tr = useT();
  const [draft, setDraft] = useState<FileFormat>(initial);
  const [tab, setTab] = useState<EditorTab>("general");
  const [rulesText, setRulesText] = useState(() => JSON.stringify(initial.rules, null, 2));
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [defText, setDefText] = useState(() => JSON.stringify(initial, null, 2));
  const [defError, setDefError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const readOnly = draft.builtin;

  const patch = (changes: Partial<FileFormat>) => setDraft((d) => ({ ...d, ...changes }));
  const patchRules = (rules: FileFormat["rules"]) => {
    patch({ rules });
    setRulesText(JSON.stringify(rules, null, 2));
    setRulesError(null);
  };

  const others = useMemo(() => listFormats().filter((f) => f.id !== draft.id), [draft.id]);
  const issues: FormatValidationIssue[] = useMemo(
    () =>
      validateFormatDefinition(draft, {
        existingIds: new Set(others.map((f) => f.id)),
        requireUniqueId: isNew,
      }),
    [draft, others, isNew]
  );
  const conflicts = useMemo(
    () => detectFormatConflicts([...others, draft]).filter((c) => c.formatId === draft.id),
    [others, draft]
  );
  const errors = issues.filter((i) => i.severity === "error");
  const effectiveRules = useMemo(
    () => resolveInheritedRulesForFormat(draft, [...others, draft]),
    [others, draft]
  );
  const presetId: RulesPresetId = detectRulesPreset(draft.rules);
  const detectionRules = draft.detection ?? [];

  const setDetection = (next: DetectionRule[]) => patch({ detection: next });
  const updateRule = (idx: number, changes: Partial<DetectionRule>) =>
    setDetection(detectionRules.map((r, i) => (i === idx ? { ...r, ...changes } : r)));
  const moveRule = (idx: number, delta: -1 | 1) => {
    const to = idx + delta;
    if (to < 0 || to >= detectionRules.length) return;
    const next = [...detectionRules];
    [next[idx], next[to]] = [next[to], next[idx]];
    setDetection(next);
  };

  const applyRulesJson = () => {
    try {
      const parsed: unknown = JSON.parse(rulesText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("object expected");
      patch({ rules: parsed as FileFormat["rules"] });
      setRulesError(null);
    } catch (err) {
      setRulesError(err instanceof Error ? err.message : String(err));
    }
  };

  const applyDefinitionJson = () => {
    try {
      const res = sanitizeImportedFormat(JSON.parse(defText));
      if (!res.format) throw new Error(res.errors[0] ?? "invalid");
      // The id and built-in flag are not editable through JSON.
      setDraft({ ...res.format, id: draft.id, builtin: draft.builtin });
      setRulesText(JSON.stringify(res.format.rules, null, 2));
      setDefError(null);
    } catch (err) {
      setDefError(err instanceof Error ? err.message : String(err));
    }
  };

  const issueList = (list: FormatValidationIssue[]) =>
    list.length === 0 ? (
      <p className="text-dv-text-muted">{tr("formats.ui.editor.noIssues")}</p>
    ) : (
      <ul className="space-y-0.5" data-testid="format-editor-issues">
        {list.map((i, n) => (
          <li
            key={`${i.code}-${n}`}
            className={clsx(
              i.severity === "error" ? "text-red-500" : "text-amber-600 dark:text-amber-400"
            )}
          >
            {i.message}
          </li>
        ))}
      </ul>
    );

  return (
    <div data-testid="format-editor" className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between gap-2 border-b border-dv-border px-4 py-2">
        <h3 className="text-sm font-semibold">
          {isNew ? tr("formats.ui.editor.title.new") : tr("formats.ui.editor.title.edit")}: {draft.label}
        </h3>
        <div className="flex gap-2">
          <button type="button" data-testid="format-editor-cancel" onClick={onCancel} className="toolbar-btn rounded border border-dv-border px-3 py-1 text-xs">
            {tr("formats.ui.back")}
          </button>
          {!readOnly && (
            <button
              type="button"
              data-testid="format-editor-save"
              disabled={errors.length > 0}
              title={errors.length > 0 ? tr("formats.ui.editor.saveError") : undefined}
              onClick={() => onSave({ ...draft, label: draft.label.trim(), updatedAt: Date.now() })}
              className="rounded bg-dv-blue px-3 py-1 text-xs font-medium text-white disabled:opacity-40"
            >
              {tr("formats.ui.save")}
            </button>
          )}
        </div>
      </div>

      {readOnly && (
        <div className="flex items-center justify-between gap-2 border-b border-dv-border bg-dv-bg px-4 py-2 text-xs">
          <span>{tr("formats.manager.builtinReadOnly")}</span>
          <button type="button" data-testid="format-editor-duplicate" onClick={() => onDuplicate(draft)} className="rounded border border-dv-blue px-2 py-1 text-dv-blue">
            {tr("formats.manager.duplicateToCustomize")}
          </button>
        </div>
      )}

      <div role="tablist" className="flex gap-1 border-b border-dv-border px-3 pt-2">
        {TABS.map((id) => (
          <button
            key={id}
            role="tab"
            type="button"
            aria-selected={tab === id}
            data-testid={`format-tab-${id}`}
            onClick={() => setTab(id)}
            className={clsx(
              "rounded-t px-3 py-1.5 text-xs font-medium",
              tab === id ? "bg-dv-bg text-dv-blue" : "text-dv-text-muted hover:text-dv-text"
            )}
          >
            {tr(`formats.editor.tab.${id}`)}
          </button>
        ))}
      </div>

      <div className="grid min-h-0 flex-1 gap-4 overflow-auto p-4 md:grid-cols-[1fr_20rem]">
        <div role="tabpanel" className="min-w-0 space-y-3 text-xs">
          {tab === "general" && (
            <>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.general.name")}</span>
                <input data-testid="format-field-label" disabled={readOnly} value={draft.label} onChange={(e) => patch({ label: e.target.value })} className={inputCls} />
              </label>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.general.id")}</span>
                <input data-testid="format-field-id" disabled={readOnly || !isNew} value={draft.id} onChange={(e) => patch({ id: e.target.value.trim() })} className={clsx(inputCls, "font-mono")} />
              </label>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.general.description")}</span>
                <input disabled={readOnly} value={draft.description ?? ""} onChange={(e) => patch({ description: e.target.value })} className={inputCls} />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className={labelCls}>
                  <span className={captionCls}>{tr("formats.ui.general.category")}</span>
                  <select disabled={readOnly} value={draft.category ?? "custom"} onChange={(e) => patch({ category: e.target.value as FileFormat["category"] })} className={inputCls}>
                    {FORMAT_CATEGORIES.map((c) => (
                      <option key={c} value={c}>
                        {tr(`formats.ui.cat.${c}`)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={labelCls}>
                  <span className={captionCls}>{tr("formats.ui.general.view")}</span>
                  <select data-testid="format-field-view" disabled={readOnly} value={draft.view} onChange={(e) => patch({ view: e.target.value as FileFormat["view"] })} className={inputCls}>
                    {[...VALID_FORMAT_VIEWS].map((v) => (
                      <option key={v} value={v}>
                        {v}
                      </option>
                    ))}
                  </select>
                </label>
                <label className={labelCls}>
                  <span className={captionCls}>{tr("formats.ui.general.priority")}</span>
                  <input type="number" disabled={readOnly} value={draft.priority} onChange={(e) => patch({ priority: Number(e.target.value) || 0 })} className={inputCls} />
                </label>
                <label className={labelCls}>
                  <span className={captionCls}>{tr("formats.ui.general.parent")}</span>
                  <select disabled={readOnly} value={draft.parentFormatId ?? ""} onChange={(e) => patch({ parentFormatId: e.target.value || undefined })} className={inputCls}>
                    <option value="">{tr("formats.ui.general.parentNone")}</option>
                    {others.map((f) => (
                      <option key={f.id} value={f.id}>
                        {f.label}
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="flex items-center gap-2">
                <input type="checkbox" disabled={readOnly} checked={draft.enabled} onChange={(e) => patch({ enabled: e.target.checked })} />
                {tr("formats.ui.general.enabled")}
              </label>
            </>
          )}

          {tab === "detection" && (
            <>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.detection.masks")}</span>
                <textarea
                  data-testid="format-field-masks"
                  disabled={readOnly}
                  rows={4}
                  value={draft.masks.join("\n")}
                  onChange={(e) => patch({ masks: e.target.value.split("\n").map((m) => m.trim()).filter(Boolean) })}
                  className={clsx(inputCls, "font-mono")}
                />
              </label>
              <div className="flex items-center justify-between">
                <h4 className="font-semibold">{tr("formats.ui.detection.rules")}</h4>
                {!readOnly && (
                  <button type="button" data-testid="format-add-rule" onClick={() => setDetection([...detectionRules, newRule("filename")])} className="inline-flex items-center gap-1 rounded border border-dv-border px-2 py-1">
                    <Plus size={12} /> {tr("formats.ui.detection.add")}
                  </button>
                )}
              </div>
              {detectionRules.length === 0 && <p className="text-dv-text-muted">{tr("formats.ui.detection.none")}</p>}
              <ol className="space-y-2">
                {detectionRules.map((rule, idx) => (
                  <li key={rule.id} data-testid="format-rule" className="space-y-1.5 rounded border border-dv-border p-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <select aria-label={tr("formats.ui.detection.kind")} disabled={readOnly} value={rule.kind} onChange={(e) => updateRule(idx, { kind: e.target.value as DetectionRuleKind })} className="rounded border border-dv-border bg-dv-bg px-1 py-0.5">
                        {DETECTION_RULE_KINDS.map((k) => (
                          <option key={k} value={k}>
                            {tr(`formats.ui.kind.${k}`)}
                          </option>
                        ))}
                      </select>
                      <select aria-label={tr("formats.ui.detection.include")} disabled={readOnly} value={rule.include ? "include" : "exclude"} onChange={(e) => updateRule(idx, { include: e.target.value === "include" })} className="rounded border border-dv-border bg-dv-bg px-1 py-0.5">
                        <option value="include">{tr("formats.ui.detection.include")}</option>
                        <option value="exclude">{tr("formats.ui.detection.exclude")}</option>
                      </select>
                      <label className="flex items-center gap-1">
                        {tr("formats.ui.detection.score")}
                        <input type="number" disabled={readOnly} value={rule.score} onChange={(e) => updateRule(idx, { score: Number(e.target.value) || 0 })} className="w-16 rounded border border-dv-border bg-dv-bg px-1 py-0.5" />
                      </label>
                      {!readOnly && (
                        <span className="ml-auto flex gap-1">
                          <button type="button" aria-label={tr("formats.ui.detection.moveUp")} onClick={() => moveRule(idx, -1)} disabled={idx === 0}><ArrowUp size={13} /></button>
                          <button type="button" aria-label={tr("formats.ui.detection.moveDown")} onClick={() => moveRule(idx, 1)} disabled={idx === detectionRules.length - 1}><ArrowDown size={13} /></button>
                          <button type="button" aria-label={tr("formats.ui.detection.remove")} onClick={() => setDetection(detectionRules.filter((_, i) => i !== idx))}><Trash2 size={13} /></button>
                        </span>
                      )}
                    </div>
                    {rule.kind === "magic" ? (
                      <div className="flex gap-2">
                        <input aria-label={tr("formats.ui.detection.signature")} placeholder={tr("formats.ui.detection.signature")} disabled={readOnly} value={rule.signature ?? ""} onChange={(e) => updateRule(idx, { signature: e.target.value, signatureEncoding: "hex" })} className={clsx(inputCls, "font-mono")} />
                        <input type="number" aria-label={tr("formats.ui.detection.offset")} placeholder={tr("formats.ui.detection.offset")} disabled={readOnly} value={rule.offset ?? 0} onChange={(e) => updateRule(idx, { offset: Number(e.target.value) || 0 })} className="w-24 rounded border border-dv-border bg-dv-bg px-1 py-0.5" />
                      </div>
                    ) : rule.kind === "size" ? (
                      <div className="flex gap-2">
                        <input type="number" aria-label={tr("formats.ui.detection.minBytes")} placeholder={tr("formats.ui.detection.minBytes")} disabled={readOnly} value={rule.minBytes ?? ""} onChange={(e) => updateRule(idx, { minBytes: e.target.value === "" ? undefined : Number(e.target.value) })} className={inputCls} />
                        <input type="number" aria-label={tr("formats.ui.detection.maxBytes")} placeholder={tr("formats.ui.detection.maxBytes")} disabled={readOnly} value={rule.maxBytes ?? ""} onChange={(e) => updateRule(idx, { maxBytes: e.target.value === "" ? undefined : Number(e.target.value) })} className={inputCls} />
                      </div>
                    ) : (
                      <input data-testid="format-rule-pattern" aria-label={tr("formats.ui.detection.pattern")} placeholder={tr("formats.ui.detection.pattern")} disabled={readOnly} value={rule.pattern ?? ""} onChange={(e) => updateRule(idx, { pattern: e.target.value })} className={clsx(inputCls, "font-mono")} />
                    )}
                    <input aria-label={tr("formats.ui.detection.comment")} placeholder={tr("formats.ui.detection.comment")} disabled={readOnly} value={rule.comment ?? ""} onChange={(e) => updateRule(idx, { comment: e.target.value })} className={inputCls} />
                  </li>
                ))}
              </ol>
            </>
          )}

          {tab === "comparison" && (
            <>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.comparison.preset")}</span>
                <select
                  data-testid="format-field-preset"
                  disabled={readOnly}
                  value={presetId}
                  onChange={(e) => {
                    if (e.target.value !== "custom") {
                      patchRules(applyRulesPreset(draft.rules, e.target.value as Exclude<RulesPresetId, "custom">));
                    }
                  }}
                  className={inputCls}
                >
                  {COMPARISON_RULE_PRESETS.map((p) => (
                    <option key={p.id} value={p.id} title={p.description}>
                      {p.label}
                    </option>
                  ))}
                  <option value="custom">{tr("formats.ui.comparison.custom")}</option>
                </select>
              </label>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.comparison.json")}</span>
                <textarea data-testid="format-field-rules-json" disabled={readOnly} rows={10} value={rulesText} onChange={(e) => setRulesText(e.target.value)} className={clsx(inputCls, "font-mono")} />
              </label>
              {rulesError && <p role="alert" className="text-red-500">{tr("formats.ui.comparison.jsonInvalid", { message: rulesError })}</p>}
              {!readOnly && (
                <button type="button" data-testid="format-apply-rules-json" onClick={applyRulesJson} className="rounded border border-dv-border px-2 py-1">
                  {tr("formats.ui.comparison.apply")}
                </button>
              )}
              <details>
                <summary className="cursor-pointer font-medium">{tr("formats.ui.comparison.effective")}</summary>
                <pre className="mt-1 max-h-48 overflow-auto rounded border border-dv-border bg-dv-bg p-2 font-mono">{JSON.stringify(effectiveRules, null, 2)}</pre>
              </details>
            </>
          )}

          {tab === "grammar" && (
            <>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.grammar.grammarId")}</span>
                <input disabled={readOnly} value={draft.grammarId ?? ""} onChange={(e) => patch({ grammarId: e.target.value.trim() || undefined })} className={clsx(inputCls, "font-mono")} />
              </label>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.grammar.tabWidth")}</span>
                <input type="number" min={1} max={16} disabled={readOnly} value={draft.display?.tabWidth ?? draft.tabWidth ?? 4} onChange={(e) => patch({ display: { ...draft.display, tabWidth: Math.min(16, Math.max(1, Number(e.target.value) || 4)) } })} className={inputCls} />
              </label>
              {(
                [
                  ["showWhitespace", "formats.ui.grammar.showWhitespace"],
                  ["wordWrap", "formats.ui.grammar.wordWrap"],
                  ["showLineNumbers", "formats.ui.grammar.lineNumbers"],
                ] as const
              ).map(([key, label]) => (
                <label key={key} className="flex items-center gap-2">
                  <input type="checkbox" disabled={readOnly} checked={Boolean(draft.display?.[key])} onChange={(e) => patch({ display: { ...draft.display, [key]: e.target.checked } })} />
                  {tr(label)}
                </label>
              ))}
            </>
          )}

          {tab === "conversion" && (
            <>
              {!draft.conversion ? (
                <p className="text-dv-text-muted">{tr("formats.ui.conversion.none")}</p>
              ) : (
                <>
                  <p>
                    <span className="text-dv-text-muted">{tr("formats.ui.conversion.kind")}: </span>
                    <span className="font-mono">{draft.conversion.kind}{draft.conversion.id ? `:${draft.conversion.id}` : ""}</span>
                  </p>
                  <label className={labelCls}>
                    <span className={captionCls}>{tr("formats.ui.conversion.failure")}</span>
                    <select disabled={readOnly} value={draft.conversion.failureMode ?? "show-unsupported"} onChange={(e) => patch({ conversion: { ...draft.conversion!, failureMode: e.target.value as ConversionFailureMode } })} className={inputCls}>
                      {FAILURE_MODES.map((m) => (
                        <option key={m} value={m}>
                          {tr(`formats.ui.conversion.failure.${m}`)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className={labelCls}>
                    <span className={captionCls}>{tr("formats.ui.conversion.timeout")}</span>
                    <input type="number" min={1000} max={120000} disabled={readOnly} value={draft.conversion.timeoutMs ?? 15000} onChange={(e) => patch({ conversion: { ...draft.conversion!, timeoutMs: Math.min(120000, Math.max(1000, Number(e.target.value) || 15000)) } })} className={inputCls} />
                  </label>
                </>
              )}
              <p className="text-dv-text-muted">{tr("formats.ui.conversion.externalNote")}</p>
            </>
          )}

          {tab === "advanced" && (
            <>
              <p className="text-dv-text-muted">
                {tr("formats.ui.advanced.version")}: {draft.version ?? 1}
              </p>
              <label className={labelCls}>
                <span className={captionCls}>{tr("formats.ui.advanced.json")}</span>
                <textarea data-testid="format-field-definition-json" disabled={readOnly} rows={14} value={defText} onChange={(e) => setDefText(e.target.value)} className={clsx(inputCls, "font-mono")} />
              </label>
              {defError && <p role="alert" className="text-red-500">{tr("formats.ui.comparison.jsonInvalid", { message: defError })}</p>}
              <div className="flex gap-2">
                {!readOnly && (
                  <button type="button" onClick={applyDefinitionJson} className="rounded border border-dv-border px-2 py-1">
                    {tr("formats.ui.advanced.editJson")}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    void navigator.clipboard?.writeText(JSON.stringify(draft, null, 2)).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }, () => {});
                  }}
                  className="rounded border border-dv-border px-2 py-1"
                >
                  {copied ? tr("formats.ui.advanced.copied") : tr("formats.ui.advanced.copy")}
                </button>
              </div>
            </>
          )}
        </div>

        <aside className="min-w-0 space-y-3 text-xs">
          <section>
            <h4 className="mb-1 font-semibold">{tr("formats.ui.editor.issues")}</h4>
            {issueList(issues)}
          </section>
          {conflicts.length > 0 && (
            <section data-testid="format-editor-conflicts">
              <h4 className="mb-1 font-semibold">{tr("formats.ui.editor.conflicts")}</h4>
              <ul className="space-y-0.5 text-amber-600 dark:text-amber-400">
                {conflicts.map((c, n) => (
                  <li key={`${c.kind}-${n}`}>{c.message}</li>
                ))}
              </ul>
            </section>
          )}
          <DetectionTester draft={draft} />
        </aside>
      </div>
    </div>
  );
}
