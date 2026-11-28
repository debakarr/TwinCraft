import { useDeferredValue, useMemo, useState } from "react";
import { explainFormat, listFormats, type FileFormat } from "@/lib/formats";
import { useT } from "@/lib/i18n";

/** Cap on pasted sample text; mirrors the detection scan limit. */
const MAX_SAMPLE_CHARS = 65_536;

interface DetectionTesterProps {
  /** Unsaved format to evaluate in place of its stored version, so edits show live. */
  draft?: FileFormat | null;
}

/**
 * Explains which format wins for a path and optional sample (#38). Sample text
 * lives only in component state and disappears when the tester closes.
 */
export function DetectionTester({ draft }: DetectionTesterProps) {
  const tr = useT();
  const [path, setPath] = useState("");
  const [sample, setSample] = useState("");
  const deferredPath = useDeferredValue(path.trim());
  const deferredSample = useDeferredValue(sample);

  const explanation = useMemo(() => {
    if (!deferredPath) return null;
    const formats = listFormats().filter((f) => !draft || f.id !== draft.id);
    if (draft) formats.push(draft);
    const bytes = deferredSample
      ? new TextEncoder().encode(deferredSample.slice(0, MAX_SAMPLE_CHARS))
      : undefined;
    return explainFormat({ path: deferredPath, ...(bytes ? { sample: bytes } : {}) }, formats);
  }, [deferredPath, deferredSample, draft]);

  return (
    <section data-testid="format-tester" className="space-y-2 text-xs">
      <label className="block">
        <span className="mb-1 block font-medium text-tc-text-muted">{tr("formats.ui.tester.path")}</span>
        <input
          data-testid="format-tester-path"
          value={path}
          onChange={(e) => setPath(e.target.value)}
          placeholder={tr("formats.ui.tester.pathPlaceholder")}
          className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1 font-mono"
        />
      </label>
      <label className="block">
        <span className="mb-1 block font-medium text-tc-text-muted">{tr("formats.ui.tester.sample")}</span>
        <textarea
          data-testid="format-tester-sample"
          value={sample}
          onChange={(e) => setSample(e.target.value.slice(0, MAX_SAMPLE_CHARS))}
          rows={3}
          className="w-full rounded border border-tc-border bg-tc-bg px-2 py-1 font-mono"
        />
      </label>
      {!explanation ? (
        <p className="text-tc-text-muted">{tr("formats.ui.tester.empty")}</p>
      ) : (
        <div className="space-y-2" aria-live="polite">
          <p data-testid="format-tester-winner">
            <span className="text-tc-text-muted">{tr("formats.ui.tester.winner")}: </span>
            <strong>{explanation.winner.label}</strong>{" "}
            <span className="text-tc-text-muted">
              ({tr("formats.ui.tester.view")} {explanation.view})
            </span>
          </p>
          <p className="text-tc-text-muted">
            {tr("formats.ui.tester.reason")}: {explanation.winnerReason}
          </p>
          <div>
            <h4 className="mb-1 font-semibold">{tr("formats.ui.tester.candidates")}</h4>
            <ul className="max-h-40 space-y-0.5 overflow-auto" data-testid="format-tester-candidates">
              {explanation.candidates
                .filter((c) => c.matched || c.excluded)
                .slice(0, 12)
                .map((c) => (
                  <li key={c.format.id} className="flex flex-wrap gap-x-2">
                    <span className="font-medium">{c.format.label}</span>
                    <span className="text-tc-text-muted">
                      {c.excluded
                        ? tr("formats.ui.tester.excluded")
                        : c.matched
                          ? tr("formats.ui.tester.matched")
                          : tr("formats.ui.tester.notMatched")}
                      , {tr("formats.ui.tester.score", { score: c.score })} — {c.reason}
                    </span>
                  </li>
                ))}
            </ul>
          </div>
        </div>
      )}
    </section>
  );
}
