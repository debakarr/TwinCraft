import { useState, useCallback, useId } from "react";
import { FolderOpen, FileText } from "lucide-react";
import { clsx } from "clsx";
import { pickFile, pickFolder } from "@/lib/api";
import { isStoredKey, displayName } from "@/lib/fileStore";
import { ephemeralDisplayName, isEphemeralKey } from "@/lib/search";
import { useT } from "@/lib/i18n";

interface PathPickerProps {
  label?: string;
  value: string;
  onChange: (v: string) => void;
  type: "file" | "folder";
  placeholder?: string;
}

export function PathPicker({ label, value, onChange, type, placeholder }: PathPickerProps) {
  const tr = useT();
  const inputId = useId();
  const [focused, setFocused] = useState(false);
  const displayValue = isEphemeralKey(value)
    ? ephemeralDisplayName(value)
    : isStoredKey(value)
      ? displayName(value)
      : value;

  const handleBrowse = useCallback(async () => {
    if (type === "folder") {
      const target = label ?? tr("pathPicker.defaultTarget.folder");
      const path = await pickFolder(tr("pathPicker.selectTitle", { target }));
      if (path) onChange(path);
    } else {
      const target = label ?? tr("pathPicker.defaultTarget.file");
      const path = await pickFile(tr("pathPicker.selectTitle", { target }));
      if (path) onChange(path);
    }
  }, [type, label, onChange, tr]);

  const resolvedPlaceholder =
    placeholder ??
    (type === "folder" ? tr("pathPicker.placeholder.folder") : tr("pathPicker.placeholder.file"));

  return (
    <div className="flex items-center gap-1.5 flex-1 min-w-0">
      {label && (
        <label htmlFor={inputId} className="text-xs text-tc-text-muted whitespace-nowrap select-none">
          {label}:
        </label>
      )}
      <div
        className={clsx(
          "flex items-center gap-1 flex-1 min-w-0 rounded border bg-tc-bg px-2 py-1",
          focused ? "border-tc-blue" : "border-tc-border"
        )}
      >
        {type === "folder" ? (
          <FolderOpen size={14} className="text-tc-text-muted shrink-0" />
        ) : (
          <FileText size={14} className="text-tc-text-muted shrink-0" />
        )}
        <input
          id={inputId}
          type="text"
          dir="ltr"
          value={displayValue}
          onChange={(e) => onChange(e.target.value)}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          placeholder={resolvedPlaceholder}
          className="bidi-ltr-isolate flex-1 min-w-0 bg-transparent text-sm text-tc-text outline-none placeholder:text-tc-text-muted"
          spellCheck={false}
        />
        <button
          onClick={handleBrowse}
          className="toolbar-btn shrink-0 rounded px-1.5 py-0.5 text-tc-text-muted hover:text-tc-text"
          title={tr("common.action.browse")}
          aria-label={label ? `${tr("common.action.browse")}: ${label}` : tr("common.action.browse")}
        >
          <FolderOpen size={14} />
        </button>
      </div>
    </div>
  );
}
