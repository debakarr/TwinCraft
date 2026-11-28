import { useEffect, useRef, useState } from "react";
import { ComparisonShell, ToolButton } from "@/components/ComparisonShell";
import { RestoreBanner } from "@/components/RestoreBanner";
import { useSessionFeedback } from "@/components/feedback";
import { formatBytes } from "@/lib/format";
import {
  aliveOrEmpty,
  deadDisplayNames,
  displayName,
} from "@/lib/fileStore";
import { readPathBytes, statPath } from "@/lib/fs";
import { getFormat, isBinarySample } from "@/lib/formats";
import { createSession, makeSessionInput, type ViewProps } from "@/lib/views";
import { Binary, FileText } from "lucide-react";

const HEX_PREVIEW_BYTES = 4096;
const TEXT_PREVIEW_BYTES = 256 * 1024;
const MAX_TABLE_ROWS = 200;

interface LoadedSide {
  name: string;
  size: number;
  bytes: Uint8Array;
  isBinary: boolean;
  text: string | null;
  objectUrl: string | null;
}

function formatHexRows(bytes: Uint8Array, limit = HEX_PREVIEW_BYTES): string[] {
  const len = Math.min(bytes.byteLength, limit);
  const rows: string[] = [];
  for (let offset = 0; offset < len; offset += 16) {
    const addr = offset.toString(16).padStart(8, "0");
    const hexParts: string[] = [];
    let ascii = "";
    for (let i = 0; i < 16; i++) {
      if (offset + i < len) {
        const b = bytes[offset + i];
        hexParts.push(b.toString(16).padStart(2, "0"));
        ascii += b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : ".";
      } else {
        hexParts.push("  ");
        ascii += " ";
      }
    }
    rows.push(`${addr}  ${hexParts.slice(0, 8).join(" ")}  ${hexParts.slice(8).join(" ")}  |${ascii}|`);
  }
  return rows;
}

function parseTableRows(text: string): string[][] {
  const rawLines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").filter((l) => l.length > 0);
  const delim = rawLines[0]?.includes("\t") && !rawLines[0].includes(",") ? "\t" : ",";
  return rawLines.slice(0, MAX_TABLE_ROWS).map((line) => {
    const cells: string[] = [];
    let current = "";
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === delim && !inQuotes) {
        cells.push(current);
        current = "";
      } else {
        current += ch;
      }
    }
    cells.push(current);
    return cells;
  });
}

async function loadSide(path: string, createImageUrl: boolean): Promise<LoadedSide | null> {
  if (!path) return null;
  let st;
  try {
    st = await statPath(path);
  } catch {
    return null;
  }
  if (st.kind === "dir") return null;
  const bytes = await readPathBytes(path, { offset: 0, length: TEXT_PREVIEW_BYTES, maxBytes: TEXT_PREVIEW_BYTES });
  const binary = isBinarySample(bytes);
  let text: string | null = null;
  if (!binary) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      text = null;
    }
  }
  let objectUrl: string | null = null;
  if (createImageUrl && typeof URL.createObjectURL === "function") {
    const fullBytes = st.size <= TEXT_PREVIEW_BYTES ? bytes : await readPathBytes(path);
    const copy = new Uint8Array(fullBytes.byteLength);
    copy.set(fullBytes);
    objectUrl = URL.createObjectURL(new Blob([copy]));
  }
  return {
    name: st.name,
    size: st.size,
    bytes,
    isBinary: binary || text === null,
    text,
    objectUrl,
  };
}

export function FormatPreviewView({ session, onUpdateSession, onOpen }: ViewProps) {
  const [leftPath, setLeftPath] = useState(() => aliveOrEmpty(session.inputs.left?.path));
  const [rightPath, setRightPath] = useState(() => aliveOrEmpty(session.inputs.right?.path));
  const [unrestorable] = useState(() =>
    deadDisplayNames([session.inputs.left?.path, session.inputs.right?.path])
  );
  const [leftData, setLeftData] = useState<LoadedSide | null>(null);
  const [rightData, setRightData] = useState<LoadedSide | null>(null);
  const [loading, setLoading] = useState(false);
  const { error, setError } = useSessionFeedback({
    sessionId: session.id,
    category: "comparison",
    operation: "preview.load",
  });
  const scrollRef = useRef<HTMLDivElement>(null);

  const isPicture = session.view === "picture";
  const format = session.formatId ? getFormat(session.formatId) : undefined;
  const isSingleSide =
    session.view === "editor" ||
    (Boolean(session.inputs.left?.path) !== Boolean(session.inputs.right?.path));

  useEffect(() => {
    let cancelled = false;
    const urlsToRevoke: string[] = [];
    setLoading(true);
    setError(null);

    void Promise.all([
      loadSide(leftPath, isPicture),
      loadSide(rightPath, isPicture),
    ])
      .then(([l, r]) => {
        if (cancelled) {
          if (l?.objectUrl) URL.revokeObjectURL(l.objectUrl);
          if (r?.objectUrl) URL.revokeObjectURL(r.objectUrl);
          return;
        }
        if (l?.objectUrl) urlsToRevoke.push(l.objectUrl);
        if (r?.objectUrl) urlsToRevoke.push(r.objectUrl);
        setLeftData(l);
        setRightData(r);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
      for (const u of urlsToRevoke) URL.revokeObjectURL(u);
    };
  }, [leftPath, rightPath, isPicture]);

  // Restore scroll position from session options once loaded.
  useEffect(() => {
    const saved = session.options?.scrollTop;
    if (typeof saved === "number" && saved > 0 && scrollRef.current) {
      scrollRef.current.scrollTop = saved;
    }
  }, [leftData, rightData, session.options?.scrollTop]);

  const handleLeftChange = (p: string) => {
    setLeftPath(p);
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { left: makeSessionInput("left", p, undefined, "file") } : { left: undefined }),
      },
    });
  };

  const handleRightChange = (p: string) => {
    setRightPath(p);
    onUpdateSession({
      inputs: {
        ...session.inputs,
        ...(p ? { right: makeSessionInput("right", p, undefined, "file") } : { right: undefined }),
      },
    });
  };

  const openAsText = () => {
    onOpen(
      createSession(session.inputs, {
        view: "text",
        formatId: session.formatId,
      })
    );
  };

  const openAsHex = () => {
    onOpen(
      createSession(session.inputs, {
        view: "hex",
        formatId: "hex.binary",
      })
    );
  };

  const canOpenAsText =
    (session.view === "table" || session.view === "patch") &&
    Boolean(leftPath && rightPath) &&
    !leftData?.isBinary &&
    !rightData?.isBinary;

  const canOpenAsHex = session.view !== "hex" && Boolean(leftPath || rightPath);

  const renderSideBody = (side: "left" | "right", data: LoadedSide | null) => {
    if (!data) {
      return (
        <div className="flex flex-1 items-center justify-center p-6 text-sm text-tc-text-muted">
          No {side} file loaded
        </div>
      );
    }

    if (session.view === "picture") {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6">
          {data.objectUrl && (
            <img
              src={data.objectUrl}
              alt={data.name}
              className="max-h-[60vh] max-w-full rounded border border-tc-border object-contain bg-tc-panel/40"
            />
          )}
          <div className="text-xs text-tc-text-muted">
            {data.name} · {formatBytes(data.size)}
          </div>
        </div>
      );
    }

    if (session.view === "table" && !data.isBinary && data.text !== null) {
      const rows = parseTableRows(data.text);
      return (
        <div className="flex-1 overflow-auto p-3">
          <div className="mb-2 text-xs text-tc-text-muted">
            {data.name} · {rows.length} row(s) · {formatBytes(data.size)}
          </div>
          <table className="w-full border-collapse text-xs font-mono">
            <tbody>
              {rows.map((cells, rIdx) => (
                <tr
                  key={rIdx}
                  className={rIdx === 0 ? "bg-tc-panel font-semibold" : "border-t border-tc-border/40"}
                >
                  <td className="px-2 py-1 text-right text-tc-text-muted select-none border-r border-tc-border/40">
                    {rIdx + 1}
                  </td>
                  {cells.map((cell, cIdx) => (
                    <td key={cIdx} className="px-2 py-1 border-r border-tc-border/30 whitespace-pre">
                      {cell}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    if (session.view === "patch" && !data.isBinary && data.text !== null) {
      const lines = data.text.replace(/\r\n/g, "\n").split("\n");
      return (
        <div className="flex-1 overflow-auto p-3 font-mono text-xs">
          <div className="mb-2 font-sans text-xs text-tc-text-muted">
            {data.name} · {lines.length} lines · {formatBytes(data.size)}
          </div>
          {lines.map((line, idx) => (
            <div
              key={idx}
              className={
                line.startsWith("+") && !line.startsWith("+++")
                  ? "diff-added-right whitespace-pre px-2"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "diff-deleted-left whitespace-pre px-2"
                    : line.startsWith("@@")
                      ? "bg-tc-blue/10 text-tc-blue whitespace-pre px-2"
                      : "whitespace-pre px-2"
              }
            >
              {line || "\u00a0"}
            </div>
          ))}
        </div>
      );
    }

    if (session.view === "archive") {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
          <div className="text-sm font-semibold">{data.name}</div>
          <div className="text-xs text-tc-text-muted">
            Archive · {formatBytes(data.size)}
          </div>
          <p className="max-w-sm text-xs text-tc-text-muted">
            Archive contents are never decoded as plain text. Full archive browsing lands with the Archive provider.
          </p>
        </div>
      );
    }

    if (session.view === "editor" && !data.isBinary && data.text !== null) {
      const lines = data.text.replace(/\r\n/g, "\n").split("\n");
      return (
        <div className="flex-1 overflow-auto p-3 font-mono text-xs">
          <div className="mb-2 font-sans text-xs text-tc-text-muted">
            {data.name} · {lines.length} lines · {formatBytes(data.size)} (single-side preview)
          </div>
          {lines.map((line, idx) => (
            <div key={idx} className="flex">
              <span className="w-10 shrink-0 select-none pr-2 text-right text-tc-text-muted">
                {idx + 1}
              </span>
              <span className="whitespace-pre">{line || "\u00a0"}</span>
            </div>
          ))}
        </div>
      );
    }

    // Default safe representation for `hex` or any binary content: hex dump, never mojibake.
    const hexRows = formatHexRows(data.bytes);
    return (
      <div className="flex-1 overflow-auto p-3 font-mono text-xs">
        <div className="mb-2 font-sans text-xs text-tc-text-muted">
          {data.name} · {formatBytes(data.size)}
          {data.size > HEX_PREVIEW_BYTES ? ` (showing first ${formatBytes(HEX_PREVIEW_BYTES)})` : ""}
        </div>
        {hexRows.length === 0 ? (
          <div className="text-tc-text-muted italic">Empty file (0 bytes)</div>
        ) : (
          <pre className="leading-5">{hexRows.join("\n")}</pre>
        )}
      </div>
    );
  };

  return (
    <ComparisonShell
      type={session.view}
      leftPath={leftPath}
      rightPath={rightPath}
      onLeftPathChange={!isSingleSide || Boolean(leftPath) ? handleLeftChange : undefined}
      onRightPathChange={!isSingleSide || Boolean(rightPath) ? handleRightChange : undefined}
      readOnly={session.readOnly}
      loading={loading}
      toolbar={
        canOpenAsText || canOpenAsHex ? (
          <>
            {canOpenAsText && (
              <ToolButton title="Open in Text Compare" onClick={openAsText}>
                <FileText size={15} /> Open in Text
              </ToolButton>
            )}
            {canOpenAsHex && (
              <ToolButton title="Open in Hex Compare" onClick={openAsHex}>
                <Binary size={15} /> Open in Hex
              </ToolButton>
            )}
          </>
        ) : undefined
      }
      footer={
        <div className="flex items-center gap-4">
          {format && <span>Format: {format.label}</span>}
          {leftPath && <span>Left: {displayName(leftPath)}</span>}
          {rightPath && <span>Right: {displayName(rightPath)}</span>}
          {error && <span className="text-tc-diff">Error: {error}</span>}
        </div>
      }
    >
      <div className="flex h-full flex-col">
        <RestoreBanner names={unrestorable} />
        <div
          ref={scrollRef}
          onScroll={() => {
            if (scrollRef.current) {
              onUpdateSession({ options: { scrollTop: scrollRef.current.scrollTop } });
            }
          }}
          className="flex flex-1 overflow-auto divide-x divide-tc-border"
          data-view-kind={session.view}
        >
          {error ? (
            <div className="flex flex-1 items-center justify-center p-4 text-tc-diff">{error}</div>
          ) : loading ? (
            <div className="flex flex-1 items-center justify-center text-tc-text-muted">Loading…</div>
          ) : isSingleSide ? (
            leftData
              ? renderSideBody("left", leftData)
              : renderSideBody("right", rightData)
          ) : (
            <>
              <div className="flex min-w-0 flex-1 flex-col overflow-auto">
                {renderSideBody("left", leftData)}
              </div>
              <div className="flex min-w-0 flex-1 flex-col overflow-auto">
                {renderSideBody("right", rightData)}
              </div>
            </>
          )}
        </div>
      </div>
    </ComparisonShell>
  );
}

export default FormatPreviewView;
