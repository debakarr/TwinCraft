import { X } from "lucide-react";
import { commandRegistry, formatChordForDisplay, resolveCommandKeybindings } from "@/lib/commands";
import { useT } from "@/lib/i18n";
import { sampleKindOf } from "@/lib/samples";
import type { SessionDescriptor } from "@/lib/views";
import { detectCommandPlatform, getEffectiveKeybindingOverrides } from "@/stores/commandStore";
import { useOnboardingStore } from "@/stores/onboardingStore";
import { asCommandId } from "@/lib/commands";

const SAMPLE_DIFFERENCES = { text: 4, folder: 3, merge: 4 } as const;

function nextDiffShortcut(): string {
  const def = commandRegistry.get(asCommandId("compare.nextDiff"));
  if (!def) return "Alt+↓";
  const chord = resolveCommandKeybindings(def, getEffectiveKeybindingOverrides(), detectCommandPlatform())[0];
  return chord ? formatChordForDisplay(chord, detectCommandPlatform()) : "Alt+↓";
}

/**
 * One dismissible hint above a view: a sample callout for sample sessions,
 * otherwise a one-time tip for the view (#34). Never blocks the comparison.
 */
export function ContextHints({ session }: { session: SessionDescriptor }) {
  const tr = useT();
  const dismissed = useOnboardingStore((s) => s.dismissedTips);
  const dismiss = useOnboardingStore((s) => s.dismissTip);

  const sample = sampleKindOf(session);
  const view = session.view;
  const tipView = view === "text" || view === "folder" || view === "merge" ? view : null;
  const id = sample ? `sample-${sample}` : tipView ? `view-${tipView}` : null;
  if (!id || dismissed.includes(id)) return null;

  const shortcut = nextDiffShortcut();
  const text = sample
    ? tr(`onboarding.sample.${sample}`, { count: SAMPLE_DIFFERENCES[sample], shortcut })
    : tr(`onboarding.tip.${tipView!}`, { shortcut });

  return (
    <div
      role="note"
      data-testid={sample ? "sample-callout" : "view-tip"}
      className="flex items-start justify-between gap-3 border-b border-bc-border bg-bc-blue/5 px-4 py-2 text-xs"
    >
      <p>
        {sample && <strong className="me-1">{tr("onboarding.sample.badge")}</strong>}
        {text}
      </p>
      <button
        type="button"
        data-testid="hint-dismiss"
        onClick={() => dismiss(id)}
        aria-label={tr("onboarding.hint.dismiss")}
        className="toolbar-btn shrink-0 rounded p-0.5 text-bc-text-muted hover:text-bc-text"
      >
        <X size={13} />
      </button>
    </div>
  );
}
