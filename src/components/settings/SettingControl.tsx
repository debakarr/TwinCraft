import { useState, type KeyboardEvent } from "react";
import { clsx } from "clsx";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  FolderOpen,
  Plus,
  RotateCcw,
  X,
} from "lucide-react";
import {
  contrastRatio,
  t,
  type FontSettingValue,
  type SettingDefinition,
} from "@/lib/settings";
import {
  detectSystemLocales,
  getLocaleDefinition,
  listLocales,
  LOCALE_SYSTEM,
  resolveLocale,
  useT,
  type LocaleStatus,
} from "@/lib/i18n";

export interface SettingControlProps {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  error?: string | null;
  disabled?: boolean;
  /** Used by keybinding controls to flag conflicts against other keybindings. */
  allKeybindings?: ReadonlyMap<string, string>;
  /** Surface background hex for WCAG contrast check on color controls. */
  surfaceHex?: string;
  labelId: string;
  descriptionId: string;
  errorId: string;
}

const FONT_FAMILY_PRESETS = [
  '"Cascadia Code", "JetBrains Mono", "Fira Code", Consolas, monospace',
  '"JetBrains Mono", monospace',
  '"Fira Code", monospace',
  'Menlo, Monaco, Consolas, monospace',
  'system-ui, -apple-system, sans-serif',
];

const COLOR_PRESETS = [
  "#3b82f6",
  "#2563eb",
  "#8b5cf6",
  "#0ea5e9",
  "#10b981",
  "#ef4444",
  "#f59e0b",
];

function formatKeyEventToChord(e: KeyboardEvent<HTMLButtonElement>): string | null {
  const key = e.key;
  if (key === "Control" || key === "Shift" || key === "Alt" || key === "Meta") {
    return null;
  }
  const parts: string[] = [];
  if (e.metaKey || e.ctrlKey) parts.push("Mod");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey && key.length > 1) parts.push("Shift");
  else if (e.shiftKey && /^[a-zA-Z]$/.test(key)) parts.push("Shift");

  const normalizedKey =
    key === " "
      ? "Space"
      : key.length === 1 && /^[a-z]$/.test(key)
        ? key.toUpperCase()
        : key;
  parts.push(normalizedKey);
  return parts.join("+");
}

function LanguagePickerControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  labelId: string;
  describedBy: string;
}) {
  const tr = useT();
  const locales = listLocales();
  const detectedCode = resolveLocale({ systemLocales: detectSystemLocales() });
  const detectedDef = getLocaleDefinition(detectedCode);
  const statusLabel = (status: LocaleStatus): string => {
    switch (status) {
      case "complete":
        return tr("common.language.status.complete");
      case "partial":
        return tr("common.language.status.partial");
      case "experimental":
        return tr("common.language.status.experimental");
      case "pseudo":
        return tr("common.language.status.pseudo");
    }
  };
  const systemOptionLabel = detectedDef
    ? tr("common.language.systemDefaultWithDetected", { language: detectedDef.nativeName })
    : tr("common.language.systemDefault");

  return (
    <select
      aria-labelledby={labelId}
      aria-describedby={describedBy}
      aria-invalid={isInvalid || undefined}
      disabled={disabled}
      data-testid={`setting-control-${def.id}`}
      value={String(value ?? LOCALE_SYSTEM)}
      onChange={(e) => onChange(e.target.value)}
      className="max-w-full rounded-md border border-tc-border bg-tc-bg px-2.5 py-1.5 text-xs text-tc-text outline-none focus:border-tc-blue"
    >
      <option value={LOCALE_SYSTEM}>{systemOptionLabel}</option>
      {locales.map((loc) => {
        const secondary = loc.englishName !== loc.nativeName ? ` — ${loc.englishName}` : "";
        const badge = ` (${statusLabel(loc.status)})`;
        return (
          <option key={loc.code} value={loc.code} lang={loc.code} dir={loc.direction}>
            {`${loc.nativeName}${secondary}${badge}`}
          </option>
        );
      })}
    </select>
  );
}

export function SettingControl({
  def,
  value,
  onChange,
  error,
  disabled,
  allKeybindings,
  surfaceHex = "#ffffff",
  labelId,
  descriptionId,
  errorId,
}: SettingControlProps) {
  const describedBy = error ? `${descriptionId} ${errorId}` : descriptionId;
  const isInvalid = Boolean(error);

  if (def.id === "appearance.language") {
    return (
      <LanguagePickerControl
        def={def}
        value={value}
        onChange={onChange}
        disabled={disabled}
        isInvalid={isInvalid}
        labelId={labelId}
        describedBy={describedBy}
      />
    );
  }

  if (def.kind === "boolean") {
    const checked = Boolean(value);
    return (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        aria-invalid={isInvalid || undefined}
        disabled={disabled}
        data-testid={`setting-control-${def.id}`}
        onClick={() => onChange(!checked)}
        className={clsx(
          "relative inline-flex h-6 w-11 shrink-0 items-center rounded-full border transition-colors",
          checked
            ? "border-tc-blue bg-tc-blue"
            : "border-tc-border bg-tc-text/15",
          disabled && "cursor-not-allowed opacity-50"
        )}
      >
        <span
          className={clsx(
            "inline-block h-4 w-4 rounded-full bg-white shadow transition-transform",
            checked ? "translate-x-5" : "translate-x-1"
          )}
        />
      </button>
    );
  }

  if (def.kind === "enum") {
    const options = def.options ?? [];
    if (options.length >= 2 && options.length <= 4) {
      return (
        <div
          role="radiogroup"
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={isInvalid || undefined}
          data-testid={`setting-control-${def.id}`}
          className="segmented flex-wrap"
        >
          {options.map((opt) => {
            const selected = Object.is(opt.value, value);
            return (
              <button
                key={String(opt.value)}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                onClick={() => onChange(opt.value)}
                className={clsx(
                  "rounded-lg px-2.5 py-1 text-xs font-medium transition-colors",
                  selected
                    ? "bg-tc-panel text-tc-text shadow-sm ring-1 ring-tc-border"
                    : "text-tc-text-muted hover:text-tc-text"
                )}
              >
                {t(opt.labelKey)}
              </button>
            );
          })}
        </div>
      );
    }

    return (
      <select
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        aria-invalid={isInvalid || undefined}
        disabled={disabled}
        data-testid={`setting-control-${def.id}`}
        value={String(value ?? "")}
        onChange={(e) => {
          const matched = options.find((o) => String(o.value) === e.target.value);
          onChange(matched ? matched.value : e.target.value);
        }}
        className="rounded-md border border-tc-border bg-tc-bg px-2.5 py-1.5 text-xs text-tc-text outline-none focus:border-tc-blue"
      >
        {options.map((opt) => (
          <option key={String(opt.value)} value={String(opt.value)}>
            {t(opt.labelKey)}
          </option>
        ))}
      </select>
    );
  }

  if (def.kind === "number") {
    return (
      <NumberControl
        def={def}
        value={value}
        onChange={onChange}
        disabled={disabled}
        isInvalid={isInvalid}
        labelId={labelId}
        describedBy={describedBy}
      />
    );
  }

  if (def.kind === "string") {
    return (
      <input
        type="text"
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        aria-invalid={isInvalid || undefined}
        disabled={disabled}
        data-testid={`setting-control-${def.id}`}
        value={typeof value === "string" ? value : ""}
        maxLength={def.constraints?.maxLength}
        onChange={(e) => onChange(e.target.value)}
        className={clsx(
          "w-56 rounded-md border bg-tc-bg px-2.5 py-1.5 text-xs text-tc-text outline-none focus:border-tc-blue",
          isInvalid ? "border-tc-diff" : "border-tc-border"
        )}
      />
    );
  }

  if (def.kind === "path") {
    return (
      <PathControl
        def={def}
        value={value}
        onChange={onChange}
        disabled={disabled}
        isInvalid={isInvalid}
        labelId={labelId}
        describedBy={describedBy}
      />
    );
  }

  if (def.kind === "color") {
    return (
      <ColorControl
        def={def}
        value={value}
        onChange={onChange}
        disabled={disabled}
        isInvalid={isInvalid}
        surfaceHex={surfaceHex}
        labelId={labelId}
        describedBy={describedBy}
      />
    );
  }

  if (def.kind === "font") {
    return (
      <FontControl
        def={def}
        value={value}
        onChange={onChange}
        disabled={disabled}
        isInvalid={isInvalid}
        labelId={labelId}
        describedBy={describedBy}
      />
    );
  }

  if (def.kind === "keybinding") {
    return (
      <KeybindingControl
        def={def}
        value={value}
        onChange={onChange}
        disabled={disabled}
        isInvalid={isInvalid}
        allKeybindings={allKeybindings}
        labelId={labelId}
        describedBy={describedBy}
      />
    );
  }

  return (
    <StringListControl
      def={def}
      value={value}
      onChange={onChange}
      disabled={disabled}
      isInvalid={isInvalid}
      labelId={labelId}
      describedBy={describedBy}
    />
  );
}

function NumberControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  labelId: string;
  describedBy: string;
}) {
  const min = def.constraints?.min;
  const max = def.constraints?.max;
  const step = def.constraints?.step ?? 1;
  const unit = def.constraints?.unitKey ? t(def.constraints.unitKey) : null;
  const num = typeof value === "number" && Number.isFinite(value) ? value : Number(value);

  const clampAndCommit = (raw: number) => {
    if (!Number.isFinite(raw)) return;
    let clamped = raw;
    if (min !== undefined && clamped < min) clamped = min;
    if (max !== undefined && clamped > max) clamped = max;
    onChange(clamped);
  };

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1">
        <button
          type="button"
          disabled={disabled || (min !== undefined && num <= min)}
          aria-label={`Decrease ${t(def.labelKey)}`}
          onClick={() => clampAndCommit((Number.isFinite(num) ? num : 0) - step)}
          className="toolbar-btn rounded border border-tc-border px-2 py-1 text-xs text-tc-text disabled:opacity-40"
        >
          −
        </button>
        <input
          type="number"
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={isInvalid || undefined}
          disabled={disabled}
          data-testid={`setting-control-${def.id}`}
          value={typeof value === "number" ? value : String(value ?? "")}
          min={min}
          max={max}
          step={step}
          onChange={(e) => {
            const parsed = e.target.value === "" ? Number.NaN : Number(e.target.value);
            onChange(parsed);
          }}
          onBlur={() => {
            if (typeof value === "number" && Number.isFinite(value)) {
              clampAndCommit(value);
            }
          }}
          className={clsx(
            "w-20 rounded-md border bg-tc-bg px-2 py-1 text-right font-mono text-xs text-tc-text outline-none focus:border-tc-blue",
            isInvalid ? "border-tc-diff" : "border-tc-border"
          )}
        />
        <button
          type="button"
          disabled={disabled || (max !== undefined && num >= max)}
          aria-label={`Increase ${t(def.labelKey)}`}
          onClick={() => clampAndCommit((Number.isFinite(num) ? num : 0) + step)}
          className="toolbar-btn rounded border border-tc-border px-2 py-1 text-xs text-tc-text disabled:opacity-40"
        >
          +
        </button>
        {unit && <span className="min-w-8 text-xs text-tc-text-muted">{unit}</span>}
      </div>
      {(min !== undefined || max !== undefined) && (
        <span className="text-[10px] text-tc-text-muted">
          {min !== undefined ? min : "−∞"}–{max !== undefined ? max : "∞"}
          {unit ? ` ${unit}` : ""}
        </span>
      )}
    </div>
  );
}

function PathControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  labelId: string;
  describedBy: string;
}) {
  const handleBrowse = async () => {
    try {
      if (window.twincraftDesktop?.fs?.pickFolder) {
        const picked = await window.twincraftDesktop.fs.pickFolder(t(def.labelKey));
        if (picked?.rootId) onChange(`desktop://${picked.rootId}/${picked.name}`);
        return;
      }
      const win = window as unknown as {
        showDirectoryPicker?: () => Promise<{ name?: string }>;
      };
      if (typeof win.showDirectoryPicker === "function") {
        const handle = await win.showDirectoryPicker();
        if (handle?.name) onChange(handle.name);
      }
    } catch {
      // User cancelled or picker unavailable.
    }
  };

  return (
    <div className="flex items-center gap-1.5">
      <input
        type="text"
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        aria-invalid={isInvalid || undefined}
        disabled={disabled}
        data-testid={`setting-control-${def.id}`}
        value={typeof value === "string" ? value : ""}
        placeholder="/path/to/folder"
        onChange={(e) => onChange(e.target.value)}
        className={clsx(
          "w-52 rounded-md border bg-tc-bg px-2.5 py-1.5 font-mono text-xs text-tc-text outline-none focus:border-tc-blue",
          isInvalid ? "border-tc-diff" : "border-tc-border"
        )}
      />
      <button
        type="button"
        disabled={disabled}
        onClick={() => void handleBrowse()}
        aria-label={`Browse for ${t(def.labelKey)}`}
        className="toolbar-btn flex items-center gap-1 rounded-md border border-tc-border px-2 py-1.5 text-xs text-tc-text-muted hover:text-tc-text"
      >
        <FolderOpen size={13} />
      </button>
    </div>
  );
}

function ColorControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  surfaceHex,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  surfaceHex: string;
  labelId: string;
  describedBy: string;
}) {
  const str = typeof value === "string" ? value : "#3b82f6";
  const pickerHex = /^#[0-9a-fA-F]{6}$/.test(str) ? str : "#3b82f6";
  const ratio = contrastRatio(str, surfaceHex);
  const lowContrast = ratio !== null && ratio < 4.5;

  return (
    <div className="flex flex-col items-end gap-1.5">
      <div className="flex items-center gap-2">
        <input
          type="color"
          aria-label={`${t(def.labelKey)} color picker`}
          disabled={disabled}
          value={pickerHex}
          onChange={(e) => onChange(e.target.value)}
          className="h-7 w-7 cursor-pointer rounded border border-tc-border bg-transparent p-0.5"
        />
        <input
          type="text"
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={isInvalid || undefined}
          disabled={disabled}
          data-testid={`setting-control-${def.id}`}
          value={str}
          onChange={(e) => onChange(e.target.value)}
          className={clsx(
            "w-24 rounded-md border bg-tc-bg px-2 py-1 font-mono text-xs text-tc-text outline-none focus:border-tc-blue",
            isInvalid ? "border-tc-diff" : "border-tc-border"
          )}
        />
      </div>
      <div className="flex flex-wrap items-center justify-end gap-1">
        {COLOR_PRESETS.map((preset) => (
          <button
            key={preset}
            type="button"
            disabled={disabled}
            aria-label={`Set color ${preset}`}
            onClick={() => onChange(preset)}
            className={clsx(
              "h-6 w-6 rounded-full border",
              str.toLowerCase() === preset
                ? "border-tc-text ring-2 ring-tc-blue/40"
                : "border-tc-border"
            )}
            style={{ backgroundColor: preset }}
          />
        ))}
      </div>
      {lowContrast && (
        <span
          role="status"
          className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle size={11} />
          {t("settings.ui.lowContrast", "Low contrast ({ratio}:1)", { ratio })}
        </span>
      )}
    </div>
  );
}

function FontControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  labelId: string;
  describedBy: string;
}) {
  const font: FontSettingValue =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as FontSettingValue)
      : (def.defaultValue as FontSettingValue);

  const update = (patch: Partial<FontSettingValue>) => {
    onChange({ ...font, ...patch });
  };

  return (
    <div
      data-testid={`setting-control-${def.id}`}
      className="flex w-72 flex-col gap-2"
    >
      <div className="flex items-center gap-1.5">
        <select
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={isInvalid || undefined}
          disabled={disabled}
          value={FONT_FAMILY_PRESETS.includes(font.family) ? font.family : "__custom__"}
          onChange={(e) => {
            if (e.target.value !== "__custom__") update({ family: e.target.value });
          }}
          className="min-w-0 flex-1 rounded-md border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text outline-none focus:border-tc-blue"
        >
          {FONT_FAMILY_PRESETS.map((fam) => (
            <option key={fam} value={fam}>
              {fam.split(",")[0].replace(/"/g, "")}
            </option>
          ))}
          {!FONT_FAMILY_PRESETS.includes(font.family) && (
            <option value="__custom__">{font.family}</option>
          )}
        </select>
        <input
          type="number"
          aria-label={`${t(def.labelKey)} size`}
          disabled={disabled}
          min={def.constraints?.min ?? 8}
          max={def.constraints?.max ?? 32}
          value={font.size}
          onChange={(e) => update({ size: Number(e.target.value) })}
          className="w-16 rounded-md border border-tc-border bg-tc-bg px-2 py-1 text-right font-mono text-xs text-tc-text outline-none focus:border-tc-blue"
        />
        <select
          aria-label={`${t(def.labelKey)} weight`}
          disabled={disabled}
          value={font.weight}
          onChange={(e) => update({ weight: Number(e.target.value) })}
          className="w-20 rounded-md border border-tc-border bg-tc-bg px-1.5 py-1 text-xs text-tc-text outline-none focus:border-tc-blue"
        >
          {[300, 400, 500, 600, 700].map((w) => (
            <option key={w} value={w}>
              {w}
            </option>
          ))}
        </select>
      </div>
      <div
        className="truncate rounded border border-tc-border bg-tc-bg px-2.5 py-1.5 text-tc-text"
        style={{
          fontFamily: font.family,
          fontSize: Math.max(10, Math.min(24, font.size)),
          fontWeight: font.weight,
        }}
      >
        const diff = left !== right; // 0O1lI
      </div>
    </div>
  );
}

function KeybindingControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  allKeybindings,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  allKeybindings?: ReadonlyMap<string, string>;
  labelId: string;
  describedBy: string;
}) {
  const [capturing, setCapturing] = useState(false);
  const chord = typeof value === "string" ? value : "";

  let conflictWith: string | null = null;
  if (chord && allKeybindings) {
    for (const [otherId, otherChord] of allKeybindings.entries()) {
      if (otherId !== def.id && otherChord && otherChord.toLowerCase() === chord.toLowerCase()) {
        conflictWith = otherId;
        break;
      }
    }
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={isInvalid || undefined}
          disabled={disabled}
          data-testid={`setting-control-${def.id}`}
          onClick={() => setCapturing((c) => !c)}
          onBlur={() => setCapturing(false)}
          onKeyDown={(e) => {
            if (!capturing) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Escape") {
              setCapturing(false);
              return;
            }
            const captured = formatKeyEventToChord(e);
            if (captured) {
              onChange(captured);
              setCapturing(false);
            }
          }}
          className={clsx(
            "min-w-28 rounded-md border px-2.5 py-1 font-mono text-xs transition-colors",
            capturing
              ? "border-tc-blue bg-tc-blue/10 text-tc-blue"
              : "border-tc-border bg-tc-bg text-tc-text hover:border-tc-blue/50"
          )}
        >
          {capturing ? "Press keys…" : chord || "Unbound"}
        </button>
        {chord && (
          <button
            type="button"
            disabled={disabled}
            aria-label={`Unbind ${t(def.labelKey)}`}
            onClick={() => onChange("")}
            className="toolbar-btn rounded border border-tc-border p-1 text-tc-text-muted hover:text-tc-text"
            title="Unbind shortcut"
          >
            <X size={12} />
          </button>
        )}
        {chord !== def.defaultValue && (
          <button
            type="button"
            disabled={disabled}
            aria-label={`Reset shortcut ${t(def.labelKey)}`}
            onClick={() => onChange(def.defaultValue)}
            className="toolbar-btn rounded border border-tc-border p-1 text-tc-text-muted hover:text-tc-text"
            title="Reset shortcut"
          >
            <RotateCcw size={12} />
          </button>
        )}
      </div>
      {conflictWith && (
        <span
          role="status"
          className="inline-flex items-center gap-1 text-[11px] text-amber-700 dark:text-amber-300"
        >
          <AlertTriangle size={11} />
          {t("settings.ui.conflictShortcut", "Conflicts with {other}", {
            other: conflictWith,
          })}
        </span>
      )}
    </div>
  );
}

function StringListControl({
  def,
  value,
  onChange,
  disabled,
  isInvalid,
  labelId,
  describedBy,
}: {
  def: SettingDefinition;
  value: unknown;
  onChange: (next: unknown) => void;
  disabled?: boolean;
  isInvalid: boolean;
  labelId: string;
  describedBy: string;
}) {
  const items = Array.isArray(value) ? (value as string[]) : [];
  const [draft, setDraft] = useState("");

  const addItem = () => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (!items.includes(trimmed)) {
      onChange([...items, trimmed]);
    }
    setDraft("");
  };

  const removeAt = (idx: number) => {
    onChange(items.filter((_, i) => i !== idx));
  };

  const move = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= items.length) return;
    const copy = items.slice();
    const [el] = copy.splice(idx, 1);
    copy.splice(nextIdx, 0, el);
    onChange(copy);
  };

  return (
    <div
      data-testid={`setting-control-${def.id}`}
      className="flex w-72 flex-col gap-1.5"
    >
      <div className="flex flex-wrap gap-1">
        {items.map((item, idx) => (
          <span
            key={`${item}-${idx}`}
            className="inline-flex items-center gap-1 rounded-md border border-tc-border bg-tc-bg px-1.5 py-0.5 font-mono text-[11px] text-tc-text"
          >
            <span>{item}</span>
            <button
              type="button"
              disabled={disabled || idx === 0}
              aria-label={`Move ${item} up`}
              onClick={() => move(idx, -1)}
              className="text-tc-text-muted hover:text-tc-text disabled:opacity-30"
            >
              <ArrowUp size={10} />
            </button>
            <button
              type="button"
              disabled={disabled || idx === items.length - 1}
              aria-label={`Move ${item} down`}
              onClick={() => move(idx, 1)}
              className="text-tc-text-muted hover:text-tc-text disabled:opacity-30"
            >
              <ArrowDown size={10} />
            </button>
            <button
              type="button"
              disabled={disabled}
              aria-label={`Remove ${item}`}
              onClick={() => removeAt(idx)}
              className="text-tc-text-muted hover:text-tc-diff"
            >
              <X size={10} />
            </button>
          </span>
        ))}
      </div>
      <div className="flex items-center gap-1">
        <input
          type="text"
          aria-labelledby={labelId}
          aria-describedby={describedBy}
          aria-invalid={isInvalid || undefined}
          disabled={disabled}
          value={draft}
          placeholder="Add item…"
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              addItem();
            }
          }}
          className="min-w-0 flex-1 rounded-md border border-tc-border bg-tc-bg px-2 py-1 text-xs text-tc-text outline-none focus:border-tc-blue"
        />
        <button
          type="button"
          disabled={disabled || !draft.trim()}
          aria-label={`Add item to ${t(def.labelKey)}`}
          onClick={addItem}
          className="toolbar-btn flex items-center gap-0.5 rounded-md border border-tc-border px-2 py-1 text-xs text-tc-text disabled:opacity-40"
        >
          <Plus size={12} /> Add
        </button>
      </div>
    </div>
  );
}
