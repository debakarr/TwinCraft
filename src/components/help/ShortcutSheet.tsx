import { useEffect, useMemo, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { commandRegistry } from "@/lib/commands";
import { buildShortcutRows, filterShortcutRows, shortcutsToMarkdown } from "@/lib/help/shortcuts";
import { useT } from "@/lib/i18n";
import { activeSessionOf, useAppStore } from "@/stores/appStore";
import { detectCommandPlatform, getEffectiveKeybindingOverrides } from "@/stores/commandStore";
import { useHelpStore } from "@/stores/helpStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { DialogFrame } from "./DialogFrame";

/** Read-only shortcut list generated from the command registry (#34). Rebinding lives in Settings. */
export function ShortcutSheet() {
  const open = useHelpStore((s) => s.shortcutsOpen);
  if (!open) return null;
  return <ShortcutSheetDialog />;
}

function ShortcutSheetDialog() {
  const tr = useT();
  const close = useHelpStore((s) => s.closeShortcuts);
  const [query, setQuery] = useState("");
  const [thisView, setThisView] = useState(false);
  const [copied, setCopied] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const view = useAppStore((s) => activeSessionOf(s.navigation)?.view ?? "home");
  // Re-render when the user changes a shortcut while the sheet is open.
  useSettingsStore((s) => s.global);

  useEffect(() => searchRef.current?.focus(), []);

  const rows = buildShortcutRows(
    commandRegistry.list().filter((d) => d.defaultKeybindings || getEffectiveKeybindingOverrides()[d.id]),
    detectCommandPlatform(),
    getEffectiveKeybindingOverrides()
  );
  const visible = useMemo(() => filterShortcutRows(rows, query, thisView ? view : null), [rows, query, thisView, view]);
  const grouped = useMemo(() => {
    const map = new Map<string, typeof visible>();
    for (const r of visible) map.set(r.categoryLabel, [...(map.get(r.categoryLabel) ?? []), r]);
    return [...map.entries()];
  }, [visible]);

  const copy = () => {
    void navigator.clipboard?.writeText(shortcutsToMarkdown(rows)).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {}
    );
  };

  return (
    <DialogFrame titleId="shortcut-sheet-title" title={tr("help.shortcuts.title")} testId="shortcut-sheet" onClose={close} wide>
      <div className="flex flex-wrap items-center gap-3 border-b border-bc-border px-5 py-2 text-xs">
        <input
          ref={searchRef}
          type="search"
          data-testid="shortcut-search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={tr("help.shortcuts.searchPlaceholder")}
          aria-label={tr("help.shortcuts.searchPlaceholder")}
          className="min-w-[14rem] flex-1 rounded border border-bc-border bg-bc-bg px-2 py-1"
        />
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={thisView} onChange={(e) => setThisView(e.target.checked)} />
          {tr("help.shortcuts.thisViewOnly")}
        </label>
        <button type="button" data-testid="shortcut-copy" onClick={copy} className="toolbar-btn inline-flex items-center gap-1 rounded border border-bc-border px-2 py-1">
          <Copy size={12} /> {copied ? tr("help.shortcuts.copied") : tr("help.shortcuts.copyMarkdown")}
        </button>
        <button
          type="button"
          data-testid="shortcut-open-settings"
          onClick={() => {
            close();
            useSettingsStore.getState().openSettings({ section: "commands" });
          }}
          className="rounded border border-bc-border px-2 py-1 text-bc-blue"
        >
          {tr("help.shortcuts.customize")}
        </button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-5 text-sm" tabIndex={0} role="region" aria-label={tr("help.shortcuts.title")}>
        {grouped.length === 0 && <p className="text-bc-text-muted">{tr("help.shortcuts.none")}</p>}
        {grouped.map(([category, items]) => (
          <section key={category} className="mb-4">
            <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-bc-text-muted">{category}</h3>
            <table className="w-full text-start">
              <tbody>
                {items.map((r) => (
                  <tr key={r.id} data-testid={`shortcut-row-${r.id}`} className="border-t border-bc-border/50">
                    <th scope="row" className="py-1 pe-3 text-start font-normal">
                      {r.title}
                      {r.conflictsWith.length > 0 && (
                        <span className="ms-2 text-xs text-amber-600 dark:text-amber-400">
                          {tr("help.shortcuts.conflict", { names: r.conflictsWith.join(", ") })}
                        </span>
                      )}
                    </th>
                    <td className="py-1 text-end">
                      {r.chords.length === 0 ? (
                        <span className="text-xs text-bc-text-muted">{tr("help.shortcuts.unbound")}</span>
                      ) : (
                        r.chords.map((c) => (
                          <kbd key={c} className="ms-1 rounded border border-bc-border px-1.5 py-0.5 font-mono text-xs">
                            {c}
                          </kbd>
                        ))
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ))}
      </div>
    </DialogFrame>
  );
}
