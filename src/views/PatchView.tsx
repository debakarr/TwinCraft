import { useState, useCallback, useMemo, useEffect } from "react";
import { ComparisonShell, ToolButton, ToolSeparator } from "@/components/ComparisonShell";
import { parsePatch, applyPatch, readTextFile, pickFile, writeTextFile, pickSaveFile } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { PatchResult } from "@/types";
import { clsx } from "clsx";
import { FileUp, Play, Save, Plus, Minus } from "lucide-react";

export function PatchView() {
  const { activeParams, fontSize } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [patchContent, setPatchContent] = useState("");
  const [result, setResult] = useState<PatchResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [output, setOutput] = useState<string | null>(null);

  useEffect(() => {
    if (rightPath) {
      readTextFile(rightPath).then((c) => {
        setPatchContent(c);
        parsePatch(c).then(setResult).catch((e) => setError(String(e)));
      }).catch((e) => setError(String(e)));
    }
  }, []);

  const handleLoadPatch = useCallback(async () => {
    const path = await pickFile("Select patch file");
    if (path) {
      setRightPath(path);
      try {
        const content = await readTextFile(path);
        setPatchContent(content);
        const r = await parsePatch(content);
        setResult(r);
      } catch (e) {
        setError(String(e));
      }
    }
  }, []);

  const handleParse = useCallback(async () => {
    if (!patchContent) return;
    setLoading(true);
    setError(null);
    try {
      const r = await parsePatch(patchContent);
      setResult(r);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [patchContent]);

  const handleApply = useCallback(async () => {
    if (!leftPath || !patchContent) return;
    setLoading(true);
    setError(null);
    try {
      const original = await readTextFile(leftPath);
      const result = await applyPatch(original, patchContent);
      setOutput(result);
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, [leftPath, patchContent]);

  const handleSaveOutput = useCallback(async () => {
    if (!output) return;
    const path = await pickSaveFile("Save patched file", "patched_output.txt");
    if (path) {
      await writeTextFile(path, output);
    }
  }, [output]);

  const stats = useMemo(() => {
    if (!result) return null;
    return {
      additions: result.total_additions,
      deletions: result.total_deletions,
      files: result.files.length,
    };
  }, [result]);

  return (
    <ComparisonShell
      type="patch"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={(v) => {
        setRightPath(v);
        if (v) {
          readTextFile(v).then((c) => {
            setPatchContent(c);
            parsePatch(c).then(setResult).catch(() => {});
          }).catch(() => {});
        }
      }}
      onRefresh={handleParse}
      loading={loading}
      toolbar={
        <>
          <ToolButton title="Load patch file" onClick={handleLoadPatch}>
            <FileUp size={16} /> Load
          </ToolButton>
          <ToolSeparator />
          <ToolButton title="Apply patch to left file" onClick={handleApply} disabled={!leftPath}>
            <Play size={16} /> Apply
          </ToolButton>
          <ToolButton title="Save patched output" onClick={handleSaveOutput} disabled={!output}>
            <Save size={16} /> Save
          </ToolButton>
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {stats && (
            <>
              <span>Files: {stats.files}</span>
              <span className="text-bc-equal flex items-center gap-1"><Plus size={12} /> {stats.additions}</span>
              <span className="text-bc-diff flex items-center gap-1"><Minus size={12} /> {stats.deletions}</span>
            </>
          )}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full">
        <div className="flex-1 overflow-auto p-2" style={{ fontFamily: "var(--font-mono)" }}>
          <div style={{ fontSize: fontSize * 0.85 }} className="whitespace-pre">
            {patchContent || "Load a .patch or .diff file, or paste patch content here..."}
          </div>
        </div>
        <div className="w-px bg-bc-border" />
        <div className="flex-1 overflow-auto" style={{ fontFamily: "var(--font-mono)" }}>
          {output ? (
            <pre className="p-2 whitespace-pre-wrap" style={{ fontSize: fontSize * 0.85 }}>
              {output}
            </pre>
          ) : result ? (
            <div style={{ fontSize: fontSize * 0.85 }}>
              {result.files.map((file, fi) => (
                <div key={fi} className="mb-4">
                  <div className="px-2 py-1 bg-bc-panel text-xs text-bc-text-muted border-b border-bc-border">
                    <span className="text-bc-diff">{file.old_path}</span>
                    {" → "}
                    <span className="text-bc-equal">{file.new_path}</span>
                  </div>
                  {file.hunks.map((hunk, hi) => (
                    <div key={hi}>
                      <div className="px-2 py-0.5 text-xs text-bc-blue bg-blue-50 dark:bg-blue-950/20">
                        {`@@ -${hunk.old_start},${hunk.old_count} +${hunk.new_start},${hunk.new_count} @@`}
                      </div>
                      {hunk.lines.map((line, li) => (
                        <div
                          key={li}
                          className={clsx(
                            "px-2 whitespace-pre",
                            line.line_type === "added" && "bg-bc-add-bg dark:bg-bc-add-bg-dark text-bc-equal",
                            line.line_type === "removed" && "bg-bc-del-bg dark:bg-bc-del-bg-dark text-bc-diff",
                            line.line_type === "no_newline" && "text-bc-text-muted italic"
                          )}
                        >
                          {line.line_type === "added" ? "+" : line.line_type === "removed" ? "-" : " "}
                          {line.content}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          ) : (
            <div className="flex items-center justify-center h-full text-bc-text-muted">
              Patch output will appear here
            </div>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}
