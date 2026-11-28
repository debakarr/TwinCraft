import { useState } from "react";
import { useLocale, useT } from "@/lib/i18n";
import { REPO_URL } from "@/lib/product";
import { useHelpStore } from "@/stores/helpStore";
import { DialogFrame } from "./DialogFrame";

export { REPO_URL };

/** Plain-text diagnostics. Never includes file paths or session contents. */
export function buildDiagnostics(locale: string): string {
  const v = window.twincraftDesktop?.versions;
  const lines = [
    `TwinCraft ${__APP_VERSION__}`,
    `Build: ${typeof __BUILD_DATE__ === "string" ? __BUILD_DATE__ : "unknown"}`,
    `Runtime: ${window.twincraftDesktop?.isDesktop ? "desktop" : "web"}`,
    ...(v ? [`Electron ${v.electron}`, `Chromium ${v.chrome}`, `Node ${v.node}`] : []),
    `Platform: ${window.twincraftDesktop?.platform ?? navigator.platform}`,
    `Locale: ${locale}`,
    `User agent: ${navigator.userAgent}`,
  ];
  return lines.join("\n");
}

export function AboutDialog() {
  const open = useHelpStore((s) => s.aboutOpen);
  if (!open) return null;
  return <AboutDialogBody />;
}

function AboutDialogBody() {
  const tr = useT();
  const close = useHelpStore((s) => s.closeAbout);
  const { locale } = useLocale();
  const [copied, setCopied] = useState(false);
  const text = buildDiagnostics(locale);

  const copy = () => {
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => {}
    );
  };

  return (
    <DialogFrame titleId="about-title" title={tr("help.about.title")} testId="about-dialog" onClose={close}>
      <div className="space-y-3 overflow-auto p-5 text-sm" tabIndex={0} role="region" aria-label={tr("help.about.title")}>
        <p>{tr("app.about.description")}</p>
        <label className="block text-xs font-medium text-tc-text-muted" htmlFor="about-diagnostics">
          {tr("help.about.diagnostics")}
        </label>
        <textarea
          id="about-diagnostics"
          data-testid="about-diagnostics"
          readOnly
          rows={8}
          value={text}
          className="w-full rounded border border-tc-border bg-tc-bg p-2 font-mono text-xs"
        />
        <p className="text-xs text-tc-text-muted">{tr("help.about.privacy")}</p>
        <div className="flex flex-wrap gap-2 text-xs">
          <button type="button" data-testid="about-copy" onClick={copy} className="rounded border border-tc-border px-3 py-1">
            {copied ? tr("help.shortcuts.copied") : tr("help.about.copy")}
          </button>
          <a href={`${REPO_URL}/tree/main/docs`} target="_blank" rel="noopener noreferrer" className="rounded border border-tc-border px-3 py-1 text-tc-blue">
            {tr("help.about.docs")}
          </a>
          <a href={`${REPO_URL}/issues`} target="_blank" rel="noopener noreferrer" className="rounded border border-tc-border px-3 py-1 text-tc-blue">
            {tr("help.about.issues")}
          </a>
        </div>
      </div>
    </DialogFrame>
  );
}
