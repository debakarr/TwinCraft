/**
 * Picture comparison report adapter (#25), reusing `buildPictureReport` and
 * `diffImageMetadata` from #13.
 */
import { diffImageMetadata } from "@/lib/picture/metadata";
import { buildPictureReport } from "@/lib/picture/render";
import type {
  DecodedImage,
  ImageMetadata,
  PictureDiffOptions,
  PictureDiffResult,
} from "@/lib/picture/types";
import {
  capSectionRows,
  resolveAppVersion,
  resolveTimestamp,
  sanitizeImageDataUrl,
} from "../escape";
import {
  REPORT_VERSION,
  resolveReportOptions,
  type ReportAdapter,
  type ReportColumn,
  type ReportDocument,
  type ReportOptions,
  type ReportRow,
  type ReportSection,
} from "../types";

export interface PictureReportInput {
  diff: PictureDiffResult;
  options: PictureDiffOptions;
  left: { name: string; path: string; image: DecodedImage } | null;
  right: { name: string; path: string; image: DecodedImage } | null;
  /** Optional locally generated difference PNG data URL (downscaled/size-capped). */
  diffImageDataUrl?: string;
  sessionName?: string;
  appVersion?: string;
}

const META_COLUMNS: ReportColumn[] = [
  { id: "field", label: "Property", align: "left" },
  { id: "leftValue", label: "Left", align: "left" },
  { id: "rightValue", label: "Right", align: "left" },
  { id: "differs", label: "Differs", align: "center" },
];

const REGION_COLUMNS: ReportColumn[] = [
  { id: "id", label: "Region #", align: "right" },
  { id: "x", label: "X", align: "right" },
  { id: "y", label: "Y", align: "right" },
  { id: "width", label: "Width", align: "right" },
  { id: "height", label: "Height", align: "right" },
  { id: "differentPixels", label: "Different Pixels", align: "right" },
];

function emptyMeta(): ImageMetadata {
  return { width: 0, height: 0, format: "unknown" };
}

export function buildPictureReportDocument(
  input: PictureReportInput,
  optsInput?: Partial<ReportOptions>
): ReportDocument {
  const opts = resolveReportOptions(optsInput);
  const maxRows = opts.maxRowsPerSection ?? 50_000;
  const { diff } = input;
  const picJson = buildPictureReport({
    left: input.left,
    right: input.right,
    options: input.options,
    diff,
    now: opts.generatedAt ? new Date(opts.generatedAt) : undefined,
  });

  const rulesSummary = [
    `mode: ${input.options.compareMode ?? "strict"}`,
    `tolerance: ${input.options.tolerance}`,
    `ignore alpha: ${input.options.ignoreAlpha ? "yes" : "no"}`,
    `alpha threshold: ${input.options.alphaThreshold}`,
  ];
  if (input.options.offsetX || input.options.offsetY) {
    rulesSummary.push(`offset: (${input.options.offsetX ?? 0}, ${input.options.offsetY ?? 0})`);
  }

  const metaRowsAll = diffImageMetadata(
    input.left?.image.metadata ?? emptyMeta(),
    input.right?.image.metadata ?? emptyMeta()
  );
  const filteredMeta = metaRowsAll.filter((r) => {
    if (opts.include === "all") return true;
    if (opts.include === "same") return !r.differs;
    return r.differs;
  });

  const metaReportRows: ReportRow[] = filteredMeta.map((r) => ({
    id: `meta-${r.key}`,
    status: r.differs ? "modified" : "equal",
    cells: {
      field: r.label,
      leftValue: r.leftValue,
      rightValue: r.rightValue,
      differs: r.differs,
    },
  }));

  const cappedMeta = capSectionRows(metaReportRows, maxRows);
  const sections: ReportSection[] = [
    {
      id: "picture-metadata",
      title: "Image Metadata",
      columns: META_COLUMNS,
      rows: cappedMeta.rows,
      truncated: cappedMeta.truncated,
      totalRowsBeforeCap: cappedMeta.truncated ? cappedMeta.totalRowsBeforeCap : undefined,
      collapsible: true,
    },
  ];

  if (opts.include !== "same") {
    const regionRows: ReportRow[] = diff.regions.map((reg) => ({
      id: `region-${reg.id}`,
      status: "modified",
      cells: {
        id: reg.id,
        x: reg.x,
        y: reg.y,
        width: reg.width,
        height: reg.height,
        differentPixels: reg.differentPixels,
      },
    }));
    const cappedRegions = capSectionRows(regionRows, maxRows);
    sections.push({
      id: "picture-regions",
      title: "Difference Regions",
      description: diff.bounds
        ? `Bounding box: (${diff.bounds.x}, ${diff.bounds.y}) ${diff.bounds.width}×${diff.bounds.height} px.`
        : "No difference regions detected.",
      columns: REGION_COLUMNS,
      rows: cappedRegions.rows,
      truncated: cappedRegions.truncated,
      totalRowsBeforeCap: cappedRegions.truncated
        ? cappedRegions.totalRowsBeforeCap
        : undefined,
      collapsible: true,
    });
  }

  const safeDataUrl =
    opts.includePictureDiffImage !== false
      ? sanitizeImageDataUrl(input.diffImageDataUrl)
      : undefined;
  if (safeDataUrl) {
    sections.push({
      id: "picture-diff-image",
      title: "Difference Visualization",
      blocks: [
        {
          id: "diff-image",
          kind: "image",
          dataUrl: safeDataUrl,
          alt: `Picture difference (${diff.differentPixels} differing pixels)`,
          width: diff.width,
          height: diff.height,
        },
      ],
      collapsible: true,
    });
  }

  const equalPixels = Math.max(0, diff.totalPixels - diff.differentPixels);
  return {
    reportVersion: REPORT_VERSION,
    meta: {
      title: opts.title ?? input.sessionName ?? "Picture Comparison Report",
      generatedAt: opts.generatedAt ?? picJson.generatedAt ?? resolveTimestamp(),
      appVersion: resolveAppVersion(opts.appVersion ?? input.appVersion),
      sessionName: input.sessionName,
      view: "picture",
      left: input.left?.path ?? input.left?.name,
      right: input.right?.path ?? input.right?.name,
      rulesSummary,
    },
    summary: {
      equal: equalPixels,
      different: diff.differentPixels,
      added: diff.sizeMismatch ? diff.sizeMismatchPixels : 0,
      removed: 0,
      modified: diff.overlapDifferentPixels,
      errors: 0,
      extras: {
        width: diff.width,
        height: diff.height,
        diffPercent: Number(picJson.summary.diffPercent.toFixed(4)),
        ssim: Number(diff.ssim.toFixed(6)),
        maxChannelDelta: diff.maxChannelDelta,
        regionCount: diff.regions.length,
        ...(diff.bounds
          ? {
              boundingBox: `${diff.bounds.x},${diff.bounds.y} ${diff.bounds.width}x${diff.bounds.height}`,
            }
          : {}),
      },
    },
    sections,
  };
}

export const pictureReportAdapter: ReportAdapter<PictureReportInput> = {
  id: "picture",
  view: "picture",
  build: buildPictureReportDocument,
};
