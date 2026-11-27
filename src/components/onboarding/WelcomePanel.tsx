import { FileText, FolderOpen, PlayCircle } from "lucide-react";
import { useT } from "@/lib/i18n";
import type { SampleKind } from "@/lib/samples";
import { useOnboardingStore } from "@/stores/onboardingStore";

interface WelcomePanelProps {
  onChooseFiles: () => void;
  onChooseFolders: () => void;
  onTrySample: (kind: SampleKind) => void;
}

/**
 * First-run panel on Home (#34). A labelled region, never a modal: the launcher
 * below stays usable. Skip hides it for this launch; "Don't show again" persists.
 */
export function WelcomePanel({ onChooseFiles, onChooseFolders, onTrySample }: WelcomePanelProps) {
  const tr = useT();
  const dismissed = useOnboardingStore((s) => s.welcomeDismissed);
  const skipped = useOnboardingStore((s) => s.welcomeSkipped);
  const skip = useOnboardingStore((s) => s.skipWelcome);
  const never = useOnboardingStore((s) => s.dismissWelcomeForever);
  if (dismissed || skipped) return null;

  const action =
    "inline-flex items-center gap-2 rounded-lg border border-bc-border bg-bc-panel px-3 py-2 text-sm font-medium hover:border-bc-blue/60";

  return (
    <section
      aria-labelledby="welcome-title"
      data-testid="welcome-panel"
      onKeyDown={(e) => {
        if (e.key === "Escape") skip();
      }}
      className="mt-4 max-w-2xl rounded-xl border border-bc-blue/30 bg-bc-blue/5 p-4"
    >
      <h2 id="welcome-title" className="text-sm font-semibold">
        {tr("onboarding.welcome.title")}
      </h2>
      <p className="mt-1 text-xs text-bc-text-muted">{tr("onboarding.welcome.tagline")}</p>
      <div className="mt-3 flex flex-wrap gap-2">
        <button type="button" autoFocus={false} data-testid="welcome-files" onClick={onChooseFiles} className={action}>
          <FileText size={15} /> {tr("onboarding.welcome.files")}
        </button>
        <button type="button" data-testid="welcome-folders" onClick={onChooseFolders} className={action}>
          <FolderOpen size={15} /> {tr("onboarding.welcome.folders")}
        </button>
        <button
          type="button"
          data-testid="welcome-sample"
          onClick={() => onTrySample("text")}
          className={`${action} border-bc-blue/50 text-bc-blue`}
        >
          <PlayCircle size={15} /> {tr("onboarding.welcome.sample")}
        </button>
      </div>
      <p className="mt-2 text-xs text-bc-text-muted">
        {tr("onboarding.welcome.moreSamples")}{" "}
        <button type="button" data-testid="welcome-sample-folder" onClick={() => onTrySample("folder")} className="text-bc-blue underline">
          {tr("onboarding.welcome.sampleFolder")}
        </button>
        {" · "}
        <button type="button" data-testid="welcome-sample-merge" onClick={() => onTrySample("merge")} className="text-bc-blue underline">
          {tr("onboarding.welcome.sampleMerge")}
        </button>
      </p>
      <div className="mt-3 flex gap-3 text-xs">
        <button type="button" data-testid="welcome-skip" onClick={skip} className="text-bc-text-muted underline hover:text-bc-text">
          {tr("onboarding.welcome.skip")}
        </button>
        <button type="button" data-testid="welcome-never" onClick={never} className="text-bc-text-muted underline hover:text-bc-text">
          {tr("onboarding.welcome.never")}
        </button>
      </div>
    </section>
  );
}
