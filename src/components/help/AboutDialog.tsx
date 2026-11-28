import { useState } from "react";
import { useLocale, useT } from "@/lib/i18n";
import { useHelpStore } from "@/stores/helpStore";
import { DialogFrame } from "./DialogFrame";

export const REPO_URL = "https://github.com/debakarr/beyond-compare-clone";

/** Plain-text diagnostics. Never includes file paths or session contents. */
export function buildDiagnostics(locale: string): string {
  const v = window.divergeDesktop?.versions;
  const lines = [
    `Diverge ${__APP_VERSION__}`,
    `Build: ${typeof __BUILD_DATE__ === "string" ? __BUILD_DATE__ : "unknown"}`,
    `Runtime: ${window.divergeDesktop?.isDesktop ? "desktop" : "web"}`,
    ...(v ? [`Electron ${v.electron}`, `Chromium ${v.chrome}`, `Node ${v.node}`] : []),
    `Platform: ${window.divergeDesktop?.platform ?? navigator.platform}`,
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
        <label className="block text-xs font-medium text-bc-text-muted" htmlFor="about-diagnostics">
          {tr("help.about.diagnostics")}
        </label>
        <textarea
          id="about-diagnostics"
          data-testid="about-diagnostics"
          readOnly
          rows={8}
          value={text}
          className="w-full rounded border border-bc-border bg-bc-bg p-2 font-mono text-xs"
        />
        <p className="text-xs text-bc-text-muted">{tr("help.about.privacy")}</p>
        <div className="flex flex-wrap gap-2 text-xs">
          <button type="button" data-testid="about-copy" onClick={copy} className="rounded border border-bc-border px-3 py-1">
            {copied ? tr("help.shortcuts.copied") : tr("help.about.copy")}
          </button>
          <a href={`${REPO_URL}/tree/main/docs`} target="_blank" rel="noopener noreferrer" className="rounded border border-bc-border px-3 py-1 text-bc-blue">
            {tr("help.about.docs")}
          </a>
          <a href={`${REPO_URL}/issues`} target="_blank" rel="noopener noreferrer" className="rounded border border-bc-border px-3 py-1 text-bc-blue">
            {tr("help.about.issues")}
          </a>
        </div>
      </div>
    </DialogFrame>
  );
}
