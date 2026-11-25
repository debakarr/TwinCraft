import { useMemo, useState } from "react";
import { clsx } from "clsx";
import { formatBytes, formatTimestamp } from "@/lib/format";
import {
  BUILTIN_STRUCT_SCHEMAS,
  buildDiffRegionSummary,
  decodeEndianValues,
  evaluateStructSchema,
  formatByteBases,
  formatFloat,
  formatOffset,
  type ByteRange,
  type HexEndian,
  type HexStructSchema,
} from "@/lib/hex";

export interface HexFileMeta {
  name: string;
  size: number;
  mtime: number | null;
  provider: string;
  formatLabel: string;
  entropy: number | null;
}

export interface HexInspectorPanelProps {
  activeSide: "left" | "right";
  cursorOffset: number;
  cursorBytesLeft: Uint8Array;
  cursorBytesRight: Uint8Array;
  endian: HexEndian;
  onEndianChange: (endian: HexEndian) => void;
  selectionCount: number;
  selectionRange: [number, number] | null;
  leftMeta: HexFileMeta | null;
  rightMeta: HexFileMeta | null;
  differences: readonly ByteRange[];
  detectedSchema: HexStructSchema | null;
  headerBytesLeft: Uint8Array | null;
  headerBytesRight: Uint8Array | null;
  onJumpToOffset: (offset: number) => void;
}

type InspectorTab = "inspector" | "regions" | "structure";

export function HexInspectorPanel({
  activeSide,
  cursorOffset,
  cursorBytesLeft,
  cursorBytesRight,
  endian,
  onEndianChange,
  selectionCount,
  selectionRange,
  leftMeta,
  rightMeta,
  differences,
  detectedSchema,
  headerBytesLeft,
  headerBytesRight,
  onJumpToOffset,
}: HexInspectorPanelProps) {
  const [tab, setTab] = useState<InspectorTab>("inspector");
  const [selectedSchemaId, setSelectedSchemaId] = useState<string>("auto");

  const activeBytes = activeSide === "left" ? cursorBytesLeft : cursorBytesRight;
  const currentByte = activeBytes.byteLength > 0 ? activeBytes[0] : null;
  const bases = useMemo(() => formatByteBases(currentByte), [currentByte]);
  const endianValues = useMemo(
    () => decodeEndianValues(activeBytes, 0, endian),
    [activeBytes, endian]
  );

  const regions = useMemo(() => buildDiffRegionSummary(differences), [differences]);

  const activeSchema = useMemo(() => {
    if (selectedSchemaId === "auto") return detectedSchema;
    return BUILTIN_STRUCT_SCHEMAS.find((s) => s.id === selectedSchemaId) ?? null;
  }, [selectedSchemaId, detectedSchema]);

  const evaluatedFields = useMemo(() => {
    if (!activeSchema) return [];
    return evaluateStructSchema(activeSchema, headerBytesLeft, headerBytesRight);
  }, [activeSchema, headerBytesLeft, headerBytesRight]);

  const formatInt = (v: number | null) => (v === null ? "out of range" : String(v));

  return (
    <div
      data-testid="hex-inspector-panel"
      className="shrink-0 border-t border-bc-border bg-bc-panel/80 text-xs"
    >
      {/* Inspector tab header */}
      <div className="flex items-center justify-between border-b border-bc-border/60 px-3 py-1">
        <div className="flex items-center gap-1" role="tablist" aria-label="Hex inspector tabs">
          {(
            [
              ["inspector", "Inspector"],
              ["regions", `Diff Regions (${regions.length})`],
              ["structure", `Structure${activeSchema ? ` · ${activeSchema.name}` : ""}`],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={clsx(
                "rounded px-2 py-0.5 text-[11px] font-medium transition-colors",
                tab === id
                  ? "bg-bc-blue/15 text-bc-blue"
                  : "text-bc-text-muted hover:text-bc-text"
              )}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-3 text-[11px] text-bc-text-muted">
          <span className="font-mono">
            Cursor: <strong className="text-bc-text">0x{formatOffset(cursorOffset, 8, "hex")}</strong>{" "}
            ({cursorOffset})
          </span>
          {selectionCount > 0 && selectionRange && (
            <span data-testid="hex-selection-count" className="font-mono text-bc-blue">
              Sel: 0x{formatOffset(selectionRange[0], 8, "hex")}–0x{formatOffset(selectionRange[1], 8, "hex")} ({selectionCount}{" "}
              {selectionCount === 1 ? "byte" : "bytes"})
            </span>
          )}
          <div className="segmented text-[10px]">
            <button
              type="button"
              onClick={() => onEndianChange("little")}
              aria-pressed={endian === "little"}
              className={clsx(
                "rounded px-1.5 py-0.5 font-medium",
                endian === "little" ? "bg-bc-panel text-bc-text shadow-sm" : "text-bc-text-muted"
              )}
            >
              Little Endian
            </button>
            <button
              type="button"
              onClick={() => onEndianChange("big")}
              aria-pressed={endian === "big"}
              className={clsx(
                "rounded px-1.5 py-0.5 font-medium",
                endian === "big" ? "bg-bc-panel text-bc-text shadow-sm" : "text-bc-text-muted"
              )}
            >
              Big Endian
            </button>
          </div>
        </div>
      </div>

      {/* Tab body */}
      {tab === "inspector" && (
        <div className="grid grid-cols-1 gap-3 px-3 py-2 md:grid-cols-3">
          {/* Byte bases */}
          <div className="space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-bc-text-muted">
              Current Byte ({activeSide})
            </div>
            <div className="grid grid-cols-2 gap-x-3 gap-y-0.5 font-mono text-[11px]">
              <span className="text-bc-text-muted">Hex:</span>
              <span data-testid="insp-byte-hex">{bases.hex}</span>
              <span className="text-bc-text-muted">Decimal:</span>
              <span data-testid="insp-byte-dec">{bases.dec}</span>
              <span className="text-bc-text-muted">Octal:</span>
              <span data-testid="insp-byte-oct">{bases.oct}</span>
              <span className="text-bc-text-muted">Binary:</span>
              <span data-testid="insp-byte-bin">{bases.bin}</span>
              <span className="text-bc-text-muted">ASCII:</span>
              <span data-testid="insp-byte-ascii">{bases.ascii}</span>
            </div>
          </div>

          {/* Endian values */}
          <div className="space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-bc-text-muted">
              Decoded ({endian === "little" ? "LE" : "BE"})
            </div>
            <div className="grid grid-cols-4 gap-x-2 gap-y-0.5 font-mono text-[11px]">
              <span className="text-bc-text-muted">u8</span>
              <span data-testid="insp-u8">{formatInt(endianValues.u8)}</span>
              <span className="text-bc-text-muted">i8</span>
              <span data-testid="insp-i8">{formatInt(endianValues.i8)}</span>

              <span className="text-bc-text-muted">u16</span>
              <span data-testid="insp-u16">{formatInt(endianValues.u16)}</span>
              <span className="text-bc-text-muted">i16</span>
              <span data-testid="insp-i16">{formatInt(endianValues.i16)}</span>

              <span className="text-bc-text-muted">u32</span>
              <span data-testid="insp-u32">{formatInt(endianValues.u32)}</span>
              <span className="text-bc-text-muted">i32</span>
              <span data-testid="insp-i32">{formatInt(endianValues.i32)}</span>

              <span className="text-bc-text-muted">f32</span>
              <span data-testid="insp-f32" className="truncate">
                {formatFloat(endianValues.f32, 6)}
              </span>
              <span className="text-bc-text-muted">f64</span>
              <span data-testid="insp-f64" className="truncate">
                {formatFloat(endianValues.f64, 8)}
              </span>
            </div>
          </div>

          {/* File info */}
          <div className="space-y-1">
            <div className="text-[10px] font-semibold uppercase tracking-wider text-bc-text-muted">
              File Info
            </div>
            <div className="space-y-1 text-[11px]">
              {leftMeta && (
                <div className="truncate">
                  <span className="font-semibold text-bc-left">L:</span> {leftMeta.name} ·{" "}
                  {formatBytes(leftMeta.size)} ({leftMeta.size.toLocaleString()} B)
                  {leftMeta.entropy !== null ? ` · H=${leftMeta.entropy.toFixed(2)}` : ""}
                  {leftMeta.mtime ? ` · ${formatTimestamp(leftMeta.mtime)}` : ""}
                  {` · ${leftMeta.provider} · ${leftMeta.formatLabel}`}
                </div>
              )}
              {rightMeta && (
                <div className="truncate">
                  <span className="font-semibold text-bc-right">R:</span> {rightMeta.name} ·{" "}
                  {formatBytes(rightMeta.size)} ({rightMeta.size.toLocaleString()} B)
                  {rightMeta.entropy !== null ? ` · H=${rightMeta.entropy.toFixed(2)}` : ""}
                  {rightMeta.mtime ? ` · ${formatTimestamp(rightMeta.mtime)}` : ""}
                  {` · ${rightMeta.provider} · ${rightMeta.formatLabel}`}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {tab === "regions" && (
        <div className="max-h-28 overflow-auto px-3 py-2">
          {regions.length === 0 ? (
            <div className="text-bc-text-muted">No differing regions found.</div>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {regions.map((reg, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => onJumpToOffset(reg.startOffset)}
                  className="rounded border border-bc-border bg-bc-bg px-2 py-1 font-mono text-[11px] hover:border-bc-blue hover:text-bc-blue"
                >
                  0x{formatOffset(reg.startOffset, 8, "hex")}–0x{formatOffset(reg.endOffset - 1, 8, "hex")}{" "}
                  <span className="text-bc-diff">({reg.differingBytes} B)</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === "structure" && (
        <div className="max-h-32 overflow-auto px-3 py-2">
          <div className="mb-1.5 flex items-center gap-2">
            <label htmlFor="hex-struct-select" className="text-[11px] text-bc-text-muted">
              Schema:
            </label>
            <select
              id="hex-struct-select"
              value={selectedSchemaId}
              onChange={(e) => setSelectedSchemaId(e.target.value)}
              className="rounded border border-bc-border bg-bc-bg px-1.5 py-0.5 text-[11px]"
            >
              <option value="auto">
                Auto ({detectedSchema ? detectedSchema.name : "none detected"})
              </option>
              {BUILTIN_STRUCT_SCHEMAS.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          {!activeSchema ? (
            <div className="text-bc-text-muted">
              No header schema detected for these bytes. Select PNG, ELF, ZIP, or BMP above to overlay fields.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-1 sm:grid-cols-2 lg:grid-cols-3">
              {evaluatedFields.map((ev) => (
                <button
                  key={ev.field.name}
                  type="button"
                  onClick={() => onJumpToOffset(ev.field.offset)}
                  className={clsx(
                    "flex items-center justify-between gap-2 rounded border px-2 py-0.5 text-left font-mono text-[11px]",
                    ev.differs
                      ? "border-bc-diff/50 bg-bc-diff-bg text-bc-text"
                      : "border-bc-border bg-bc-bg text-bc-text-muted hover:text-bc-text"
                  )}
                >
                  <span className="truncate font-sans font-medium text-bc-text">
                    {ev.field.name}
                  </span>
                  <span className="truncate">
                    {ev.differs ? `${ev.leftDisplay} ≠ ${ev.rightDisplay}` : ev.leftDisplay}
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
