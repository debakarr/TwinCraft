import { X } from "lucide-react";
import { useT } from "@/lib/i18n";
import { useHelpStore } from "@/stores/helpStore";
import { useOnboardingStore } from "@/stores/onboardingStore";

/** Compact one-time notice on Home after an update. Never interrupts an active comparison. */
export function WhatsNewBanner() {
  const tr = useT();
  const pending = useOnboardingStore((s) => s.whatsNewPending);
  const dismiss = useOnboardingStore((s) => s.dismissWhatsNew);
  if (!pending) return null;
  return (
    <div
      role="note"
      data-testid="whats-new-banner"
      className="mt-4 flex max-w-2xl items-center justify-between gap-3 rounded-lg border border-bc-border bg-bc-panel/70 px-3 py-2 text-xs"
    >
      <span>{tr("onboarding.whatsNew.message", { version: __APP_VERSION__ })}</span>
      <span className="flex shrink-0 items-center gap-2">
        <button
          type="button"
          onClick={() => {
            useHelpStore.getState().openHelp("whats-new");
            dismiss();
          }}
          className="text-bc-blue underline"
        >
          {tr("onboarding.whatsNew.open")}
        </button>
        <button type="button" onClick={dismiss} aria-label={tr("onboarding.hint.dismiss")} className="toolbar-btn rounded p-0.5 text-bc-text-muted">
          <X size={13} />
        </button>
      </span>
    </div>
  );
}
