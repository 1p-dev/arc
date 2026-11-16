/**
 * The bounds an image is held to before a model sees it, and the pure geometry of fitting one inside them.
 *
 * Which bounds apply is the model's business (`model-image-limits.ts`); this module only knows how to measure
 * an image against them and how big it may be once shrunk. No sharp, no catalogue: the nodes tool and the
 * sanitizer both read it, and so do their tests.
 */

export type ImageSanitizationLimits = {
  /** The longest side an image may have, in pixels. */
  maxDimensionPx?: number;
  /**
   * The most pixels an image may cover. With `patchPx`, the area is counted the way the model reads it: in whole
   * square patches, so a side that is not a multiple of the patch costs a whole patch more.
   */
  maxPixels?: number;
  /** The square patch the model reads an image in (28 for Claude), for `maxPixels`. */
  patchPx?: number;
  /**
   * The most bytes an image may take once in base64, which is how providers count it (Bedrock refuses an image
   * over 5 MB of base64; the Claude API takes 10).
   */
  maxBytes?: number;
};

/** The bounds for a model nothing more is known about. */
export const DEFAULT_IMAGE_MAX_DIMENSION_PX = 1200;
export const DEFAULT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

export type ImageSize = { width: number; height: number };

/** The area an image costs under the limits: its pixels, or its whole patches in pixels. */
function measuredArea(width: number, height: number, patchPx: number | undefined): number {
  if (!patchPx || patchPx <= 1) {
    return width * height;
  }
  return Math.ceil(width / patchPx) * Math.ceil(height / patchPx) * patchPx * patchPx;
}

/** Whether an image of this size passes the limits' geometry as it is (bytes are measured elsewhere). */
export function imageSizeFits(size: ImageSize, limits: ImageSanitizationLimits): boolean {
  const maxSide = limits.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX;
  if (Math.max(size.width, size.height) > maxSide) {
    return false;
  }
  return limits.maxPixels === undefined || measuredArea(size.width, size.height, limits.patchPx) <= limits.maxPixels;
}

/**
 * The largest size, aspect kept, that fits the limits' geometry; the size itself when it already fits. Never
 * larger than the image. The short side is rounded the way a resize that fits the long side inside a square
 * rounds it, so the size an image comes out at is the size this answers.
 */
export function fitImageSize(size: ImageSize, limits: ImageSanitizationLimits): ImageSize {
  if (imageSizeFits(size, limits)) {
    return { width: size.width, height: size.height };
  }
  const maxSide = limits.maxDimensionPx ?? DEFAULT_IMAGE_MAX_DIMENSION_PX;
  const long = Math.max(size.width, size.height);
  const landscape = size.width >= size.height;
  const at = (side: number): ImageSize => {
    const short = Math.max(1, Math.round((Math.min(size.width, size.height) * side) / long));
    return landscape ? { width: side, height: short } : { width: short, height: side };
  };
  let side = Math.min(maxSide, long);
  if (limits.maxPixels !== undefined) {
    // Start from the side the pixel budget allows, then step down while whole patches still overflow it.
    const byArea = Math.floor(long * Math.sqrt(limits.maxPixels / (size.width * size.height)));
    side = Math.max(1, Math.min(side, byArea));
    while (side > 1 && !imageSizeFits(at(side), limits)) {
      side -= 1;
    }
  }
  return at(side);
}
