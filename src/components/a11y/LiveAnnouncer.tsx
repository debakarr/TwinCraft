import { useAnnouncement } from "@/lib/a11y";

/**
 * Two visually hidden live regions fed by `announce()` (#32): polite for progress
 * and results, assertive for errors that need immediate attention. Never takes focus.
 */
export function LiveAnnouncer() {
  const a = useAnnouncement();
  return (
    <>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only" data-testid="a11y-polite">
        {a.polite}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="true" className="sr-only" data-testid="a11y-assertive">
        {a.assertive}
      </div>
    </>
  );
}
