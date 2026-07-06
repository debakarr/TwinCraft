import { useState, useEffect, useCallback, useMemo } from "react";
import { ComparisonShell, ToolButton } from "@/components/ComparisonShell";
import { compareHexFiles } from "@/lib/api";
import { toHex } from "@/lib/api";
import { useAppStore } from "@/stores/appStore";
import type { HexCompareResult } from "@/types";
import { clsx } from "clsx";
import { ChevronUp, ChevronDown } from "lucide-react";

const BYTES_PER_LINE = 16;

export function HexCompareView() {
  const { activeParams, fontSize } = useAppStore();
  const [leftPath, setLeftPath] = useState(activeParams?.left ?? "");
  const [rightPath, setRightPath] = useState(activeParams?.right ?? "");
  const [result, setResult] = useState<HexCompareResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [currentDiff, setCurrentDiff] = useState(0);

  const runCompare = useCallback(async () => {
    if (!leftPath || !rightPath) return;
    setLoading(true);
    setError(null);
    try {
      const r = await compareHexFiles(leftPath, rightPath);
      setResult(r);
      setCurrentDiff(0);
    } catch (e) {
      setError(String(e));
      setResult(null);
    } finally {
      setLoading(false);
    }
  }, [leftPath, rightPath]);

  useEffect(() => {
    if (leftPath && rightPath) runCompare();
  }, [runCompare]);

  const leftBytes = useMemo(() => {
    if (!result) return [];
    const maxLen = Math.min(Math.max(result.left_size, result.right_size), 65536);
    const bytes: { byte: number; isDiff: boolean }[] = [];
    let blockIdx = 0;
    for (let i = 0; i < maxLen; i++) {
      const block = result.blocks[blockIdx];
      const isDiff = block && i >= block.offset && i < block.offset + block.left_bytes.length;
      if (block && i >= block.offset + block.left_bytes.length) {
        blockIdx++;
      }
      bytes.push({ byte: isDiff ? block.left_bytes[i - block.offset] : readByteAt(i, result, "left"), isDiff });
    }
    return bytes;
  }, [result]);

  const rightBytes = useMemo(() => {
    if (!result) return [];
    const maxLen = Math.min(Math.max(result.left_size, result.right_size), 65536);
    const bytes: { byte: number; isDiff: boolean }[] = [];
    let blockIdx = 0;
    for (let i = 0; i < maxLen; i++) {
      const block = result.blocks[blockIdx];
      const isDiff = block && i >= block.offset && i < block.offset + block.right_bytes.length;
      if (block && i >= block.offset + block.right_bytes.length) {
        blockIdx++;
      }
      bytes.push({ byte: isDiff ? block.right_bytes[i - block.offset] : readByteAt(i, result, "right"), isDiff });
    }
    return bytes;
  }, [result]);

  const lines = useMemo(() => {
    const maxLen = Math.max(leftBytes.length, rightBytes.length);
    const out: { offset: number; left: typeof leftBytes; right: typeof rightBytes }[] = [];
    for (let i = 0; i < maxLen; i += BYTES_PER_LINE) {
      out.push({
        offset: i,
        left: leftBytes.slice(i, i + BYTES_PER_LINE),
        right: rightBytes.slice(i, i + BYTES_PER_LINE),
      });
    }
    return out;
  }, [leftBytes, rightBytes]);

  const goToDiff = useCallback(
    (dir: "next" | "prev") => {
      if (!result || result.blocks.length === 0) return;
      if (dir === "next") {
        const next = result.blocks.findIndex((b) => b.offset > currentDiff);
        setCurrentDiff(next >= 0 ? result.blocks[next].offset : result.blocks[0].offset);
      } else {
        const prev = [...result.blocks].reverse().find((b) => b.offset < currentDiff);
        setCurrentDiff(prev ? prev.offset : result.blocks[result.blocks.length - 1].offset);
      }
    },
    [result, currentDiff]
  );

  return (
    <ComparisonShell
      type="hex"
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={setLeftPath}
      onRightPathChange={setRightPath}
      onRefresh={runCompare}
      loading={loading}
      toolbar={
        <>
          <ToolButton title="Previous difference" onClick={() => goToDiff("prev")}>
            <ChevronUp size={16} />
          </ToolButton>
          <ToolButton title="Next difference" onClick={() => goToDiff("next")}>
            <ChevronDown size={16} />
          </ToolButton>
          {result && (
            <span className="text-xs text-bc-text-muted px-1">
              {result.blocks.length} diff blocks
            </span>
          )}
        </>
      }
      footer={
        <div className="flex items-center gap-4">
          {result && (
            <>
              <span>Left: {result.left_size} bytes</span>
              <span>Right: {result.right_size} bytes</span>
              <span className="text-bc-diff">Diff bytes: {result.total_diffs}</span>
            </>
          )}
          {error && <span className="text-bc-diff">Error: {error}</span>}
        </div>
      }
    >
      {error ? (
        <div className="flex items-center justify-center h-full text-bc-diff p-4 text-center">
          {error}
        </div>
      ) : !result ? (
        <div className="flex items-center justify-center h-full text-bc-text-muted">
          {loading ? "Comparing..." : "Select binary files to compare"}
        </div>
      ) : (
        <div className="h-full overflow-auto" style={{ fontFamily: "var(--font-mono)" }}>
          <div style={{ fontSize: fontSize * 0.85 }}>
            {lines.map((line, i) => (
              <div key={i} className="flex items-center gap-2 px-2 hover:bg-bc-panel/50">
                <span className="text-bc-text-muted w-32 shrink-0">
                  {toHex(line.offset)}:
                </span>
                <HexBytes bytes={line.left} isLeft />
                <span className="text-bc-text-muted/50 w-2">|</span>
                <HexAscii bytes={line.left} />
                <span className="text-bc-text-muted/30 w-4" />
                <HexBytes bytes={line.right} isLeft={false} />
                <span className="text-bc-text-muted/50 w-2">|</span>
                <HexAscii bytes={line.right} />
              </div>
            ))}
          </div>
        </div>
      )}
    </ComparisonShell>
  );
}

function readByteAt(index: number, result: HexCompareResult, side: "left" | "right"): number {
  for (const block of result.blocks) {
    const arr = side === "left" ? block.left_bytes : block.right_bytes;
    if (index >= block.offset && index < block.offset + arr.length) {
      return arr[index - block.offset];
    }
  }
  return 0;
}

function HexBytes({ bytes, isLeft }: { bytes: { byte: number; isDiff: boolean }[]; isLeft: boolean }) {
  return (
    <span className="shrink-0">
      {Array.from({ length: BYTES_PER_LINE }).map((_, i) => {
        const b = bytes[i];
        if (!b) return <span key={i} className="inline-block w-[2.4em] text-bc-text-muted/20">··</span>;
        return (
          <span
            key={i}
            className={clsx(
              "inline-block w-[2.4em]",
              b.isDiff && (isLeft ? "bg-bc-diff-bg dark:bg-bc-diff-bg-dark text-bc-diff" : "bg-bc-diff-bg dark:bg-bc-diff-bg-dark text-bc-diff")
            )}
          >
            {b.byte.toString(16).toUpperCase().padStart(2, "0")}
          </span>
        );
      })}
    </span>
  );
}

function HexAscii({ bytes }: { bytes: { byte: number; isDiff: boolean }[] }) {
  return (
    <span className="shrink-0">
      {Array.from({ length: BYTES_PER_LINE }).map((_, i) => {
        const b = bytes[i];
        if (!b) return <span key={i} className="inline-block w-[0.7em] text-bc-text-muted/20">.</span>;
        const ch = b.byte >= 32 && b.byte <= 126 ? String.fromCharCode(b.byte) : ".";
        return (
          <span
            key={i}
            className={clsx(
              "inline-block w-[0.7em]",
              b.isDiff && "bg-bc-diff-bg dark:bg-bc-diff-bg-dark"
            )}
          >
            {ch}
          </span>
        );
      })}
    </span>
  );
}
