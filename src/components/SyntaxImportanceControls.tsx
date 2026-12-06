import { useState, useEffect, useRef } from "react";
import { useT, type MessageKey } from "@/lib/i18n";
import { createPortal } from "react-dom";
import {
  DEFAULT_IMPORTANCE_RULES,
  listGrammars,
  type IgnorableTokenImportance,
  type ImportanceRules,
  type TokenImportance,
} from "@/lib/compare";
import { Code2, EyeOff, RotateCcw, Sparkles, X } from "lucide-react";
import { clsx } from "clsx";

export interface SyntaxDisplayOptions {
  /** Render syntax token foreground colors (persisted per session). */
  syntaxHighlighting: boolean;
  /** Highlight syntax tokens on changed lines as well as equal lines. */
  highlightChangedLines: boolean;
  /** Hide unimportant-only diffs from diff count, navigation, and highlights. */
  ignoreUnimportant: boolean;
  /** Optional explicit grammar ID override (empty/undefined = auto from file format). */
  grammarId?: string;
}

export const DEFAULT_SYNTAX_DISPLAY_OPTIONS: Readonly<SyntaxDisplayOptions> = Object.freeze({
  syntaxHighlighting: true,
  highlightChangedLines: true,
  ignoreUnimportant: false,
});

export function readPersistedSyntaxOptions(
  sessionOptions?: Record<string, unknown>
): SyntaxDisplayOptions {
  if (!sessionOptions || typeof sessionOptions !== "object") {
    return { ...DEFAULT_SYNTAX_DISPLAY_OPTIONS };
  }
  return {
    syntaxHighlighting:
      typeof sessionOptions.syntaxHighlighting === "boolean"
        ? sessionOptions.syntaxHighlighting
        : DEFAULT_SYNTAX_DISPLAY_OPTIONS.syntaxHighlighting,
    highlightChangedLines:
      typeof sessionOptions.highlightChangedLines === "boolean"
        ? sessionOptions.highlightChangedLines
        : DEFAULT_SYNTAX_DISPLAY_OPTIONS.highlightChangedLines,
    ignoreUnimportant:
      typeof sessionOptions.ignoreUnimportant === "boolean"
        ? sessionOptions.ignoreUnimportant
        : DEFAULT_SYNTAX_DISPLAY_OPTIONS.ignoreUnimportant,
    ...(typeof sessionOptions.grammarId === "string" && sessionOptions.grammarId.length > 0
      ? { grammarId: sessionOptions.grammarId }
      : {}),
  };
}

export interface SyntaxImportanceControlsProps {
  syntaxOptions: SyntaxDisplayOptions;
  onChangeSyntaxOptions: (next: SyntaxDisplayOptions) => void;
  importance: ImportanceRules;
  onChangeImportance: (next: ImportanceRules) => void;
  detectedGrammarLabel?: string;
  disabled?: boolean;
}

const IMPORTANCE_ROWS: ReadonlyArray<{
  key: keyof Omit<ImportanceRules, "unimportantLines">;
  label: MessageKey;
  testId: string;
  allowIgnore: boolean;
}> = [
  { key: "comments", label: "text.syntax.token.comments", testId: "importance-comments-select", allowIgnore: true },
  { key: "strings", label: "text.syntax.token.strings", testId: "importance-strings-select", allowIgnore: false },
  { key: "keywords", label: "text.syntax.token.keywords", testId: "importance-keywords-select", allowIgnore: false },
  { key: "numbers", label: "text.syntax.token.numbers", testId: "importance-numbers-select", allowIgnore: false },
  { key: "identifiers", label: "text.syntax.token.identifiers", testId: "importance-identifiers-select", allowIgnore: false },
  { key: "operators", label: "text.syntax.token.operators", testId: "importance-operators-select", allowIgnore: false },
  { key: "whitespace", label: "text.syntax.token.whitespace", testId: "importance-whitespace-select", allowIgnore: true },
];

function countCustomImportance(imp: ImportanceRules): number {
  let count = 0;
  for (const row of IMPORTANCE_ROWS) {
    if (imp[row.key] !== DEFAULT_IMPORTANCE_RULES[row.key]) count++;
  }
  if (imp.unimportantLines !== DEFAULT_IMPORTANCE_RULES.unimportantLines) count++;
  return count;
}

export function SyntaxImportanceControls({
  syntaxOptions,
  onChangeSyntaxOptions,
  importance,
  onChangeImportance,
  detectedGrammarLabel,
  disabled,
}: SyntaxImportanceControlsProps) {
  const [open, setOpen] = useState(false);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number } | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const updatePos = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = 300;
      const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width));
      setPopoverPos({ top: rect.bottom + 6, left });
    };
    updatePos();
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        containerRef.current?.contains(target) ||
        popoverRef.current?.contains(target)
      ) {
        return;
      }
      setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("resize", updatePos);
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("resize", updatePos);
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const tr = useT();
  const grammars = listGrammars();
  const customCount = countCustomImportance(importance);

  return (
    <div ref={containerRef} className="relative flex items-center gap-1">
      <button
        type="button"
        title={tr("text.syntax.toggleTitle")}
        aria-label={tr("text.syntax.toggleLabel")}
        aria-pressed={syntaxOptions.syntaxHighlighting}
        data-testid="syntax-highlight-toggle"
        disabled={disabled}
        onClick={() =>
          onChangeSyntaxOptions({
            ...syntaxOptions,
            syntaxHighlighting: !syntaxOptions.syntaxHighlighting,
          })
        }
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          syntaxOptions.syntaxHighlighting
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <Code2 size={14} />
        {tr("text.syntax.syntax")}
      </button>

      <button
        type="button"
        title={tr("text.syntax.minorTitle")}
        aria-label={tr("text.syntax.minorLabel")}
        aria-pressed={syntaxOptions.ignoreUnimportant}
        data-testid="ignore-unimportant-toggle"
        disabled={disabled}
        onClick={() =>
          onChangeSyntaxOptions({
            ...syntaxOptions,
            ignoreUnimportant: !syntaxOptions.ignoreUnimportant,
          })
        }
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          syntaxOptions.ignoreUnimportant
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <EyeOff size={14} />
        {tr("text.syntax.minor")}
      </button>

      <button
        ref={triggerRef}
        type="button"
        title={tr("text.syntax.rulesTitle")}
        aria-label={tr("text.syntax.rulesTitle")}
        aria-expanded={open}
        data-testid="importance-menu-btn"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={clsx(
          "toolbar-btn flex items-center gap-1 rounded-md px-2 py-1 text-xs font-medium",
          open || customCount > 0 || Boolean(syntaxOptions.grammarId)
            ? "bg-tc-blue/10 text-tc-blue ring-1 ring-tc-blue/20"
            : "text-tc-text-muted hover:text-tc-text",
          disabled && "cursor-not-allowed opacity-40"
        )}
      >
        <Sparkles size={14} />
        {customCount > 0 ? tr("text.syntax.rulesCount", { count: customCount }) : tr("text.syntax.rules")}
      </button>

      {open && popoverPos && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label={tr("text.syntax.dialogLabel")}
          data-testid="importance-popover"
          style={{ position: "fixed", top: popoverPos.top, left: popoverPos.left }}
          className="z-50 w-[300px] rounded-lg border border-tc-border bg-tc-panel p-3 text-xs text-tc-text shadow-xl"
        >
          <div className="mb-2 flex items-center justify-between">
            <span className="font-semibold">{tr("text.syntax.heading")}</span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                title={tr("text.syntax.reset")}
                aria-label={tr("text.syntax.reset")}
                data-testid="importance-reset-btn"
                onClick={() => onChangeImportance({ ...DEFAULT_IMPORTANCE_RULES })}
                className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
              >
                <RotateCcw size={13} />
              </button>
              <button
                type="button"
                aria-label={tr("text.syntax.close")}
                onClick={() => setOpen(false)}
                className="rounded p-0.5 text-tc-text-muted hover:text-tc-text"
              >
                <X size={14} />
              </button>
            </div>
          </div>

          <div className="space-y-2">
            <label className="flex items-center justify-between gap-2">
              <span className="text-tc-text-muted">{tr("text.syntax.grammar")}</span>
              <select
                aria-label={tr("text.syntax.grammarSelect")}
                data-testid="grammar-select"
                value={syntaxOptions.grammarId ?? ""}
                onChange={(e) =>
                  onChangeSyntaxOptions({
                    ...syntaxOptions,
                    grammarId: e.target.value || undefined,
                  })
                }
                className="rounded border border-tc-border bg-tc-bg px-2 py-1 text-xs"
              >
                <option value="">
                  {detectedGrammarLabel
                    ? tr("text.syntax.autoDetected", { grammar: detectedGrammarLabel })
                    : tr("text.syntax.auto")}
                </option>
                {grammars.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex items-center justify-between gap-2">
              <span className="text-tc-text-muted">{tr("text.syntax.highlightChanged")}</span>
              <input
                type="checkbox"
                aria-label={tr("text.syntax.highlightChanged")}
                data-testid="highlight-changed-lines-toggle"
                checked={syntaxOptions.highlightChangedLines}
                onChange={(e) =>
                  onChangeSyntaxOptions({
                    ...syntaxOptions,
                    highlightChangedLines: e.target.checked,
                  })
                }
              />
            </label>

            <div className="border-t border-tc-border pt-2 space-y-1.5">
              <div className="font-medium text-tc-text-muted">{tr("text.syntax.tokenImportance")}</div>
              {IMPORTANCE_ROWS.map((row) => (
                <label key={row.key} className="flex items-center justify-between gap-2">
                  <span>{tr(row.label)}</span>
                  <select
                    aria-label={tr("text.syntax.importanceOf", { token: tr(row.label) })}
                    data-testid={row.testId}
                    value={importance[row.key]}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (row.allowIgnore) {
                        onChangeImportance({
                          ...importance,
                          [row.key]: val as IgnorableTokenImportance,
                        });
                      } else {
                        onChangeImportance({
                          ...importance,
                          [row.key]: val as TokenImportance,
                        });
                      }
                    }}
                    className="rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-xs"
                  >
                    <option value="important">{tr("text.syntax.important")}</option>
                    <option value="unimportant">{tr("text.syntax.unimportant")}</option>
                    {row.allowIgnore && <option value="ignore">{tr("text.syntax.ignore")}</option>}
                  </select>
                </label>
              ))}

              <label className="flex items-center justify-between gap-2 pt-1 border-t border-tc-border/60">
                <span>{tr("text.syntax.unimportantLines")}</span>
                <select
                  aria-label={tr("text.syntax.unimportantLines")}
                  data-testid="importance-unimportant-lines-select"
                  value={importance.unimportantLines}
                  onChange={(e) =>
                    onChangeImportance({
                      ...importance,
                      unimportantLines: e.target.value as "compare" | "ignore",
                    })
                  }
                  className="rounded border border-tc-border bg-tc-bg px-2 py-0.5 text-xs"
                >
                  <option value="compare">{tr("text.syntax.compareMinor")}</option>
                  <option value="ignore">{tr("text.syntax.ignore")}</option>
                </select>
              </label>
            </div>
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
