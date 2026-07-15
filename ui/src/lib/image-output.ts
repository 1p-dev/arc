export interface ImageSize {
  width: number;
  height: number;
}

/** Fit an image inside a bounding box while retaining its intrinsic aspect. */
export function fitImageWithin(
  sourceWidth: number,
  sourceHeight: number,
  maxWidth: number,
  maxHeight: number,
  allowEnlargement = false,
): ImageSize {
  if (
    !Number.isFinite(sourceWidth)
    || !Number.isFinite(sourceHeight)
    || sourceWidth <= 0
    || sourceHeight <= 0
    || maxWidth <= 0
    || maxHeight <= 0
  ) {
    return { width: 1, height: 1 };
  }

  const scale = Math.min(
    maxWidth / sourceWidth,
    maxHeight / sourceHeight,
    allowEnlargement ? Number.POSITIVE_INFINITY : 1,
  );
  return {
    width: Math.max(1, Math.round(sourceWidth * scale)),
    height: Math.max(1, Math.round(sourceHeight * scale)),
  };
}
