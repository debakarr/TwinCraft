import { runJob, type JobHandle } from "@/lib/jobs";
import { RULES_VERSION } from "@/lib/compare";
import type { DecodedImage, PictureDiffOptions, PictureDiffResult } from "./types";

/**
 * Run the pixel diff in the compare worker. Buffers are copied once and transferred, so the
 * decoded image stays intact on the main thread for rendering and the pixel inspector.
 */
export function startPictureDiffJob(
  left: DecodedImage,
  right: DecodedImage,
  options: Partial<PictureDiffOptions>,
  sessionKey?: string
): JobHandle<PictureDiffResult> {
  const input = (img: DecodedImage) => ({
    width: img.width,
    height: img.height,
    buffer: img.data.slice().buffer as ArrayBuffer,
    downscaled: img.downscaled,
    scaleFactor: img.scaleFactor,
  });
  return runJob(
    {
      kind: "picture-diff",
      rulesVersion: RULES_VERSION,
      payload: { left: input(left), right: input(right), options: options as PictureDiffOptions },
    },
    { sessionKey }
  );
}
