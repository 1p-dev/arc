/** Shared client-side checks for cropped chat and project pictures. */

const PICTURE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/webp", "image/png", "image/jpeg"]);
/** The most the runtime takes (`AVATAR_UPLOAD_MAX_BYTES`, `runtime/src/agents/avatar-upload.ts`). */
export const PICTURE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/** A PNG this many pixels square holds 1 MB before it is packed, so it always fits. */
const SMALLER_EDGE = 512;

async function redrawnSmaller(image: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(image);
  try {
    const canvas = new OffscreenCanvas(SMALLER_EDGE, SMALLER_EDGE);
    canvas.getContext("2d")!.drawImage(bitmap, 0, 0, SMALLER_EDGE, SMALLER_EDGE);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    bitmap.close();
  }
}

/**
 * A cropped, square image as the runtime takes it. The crop asks for WebP, and a browser that can't write it gives a PNG
 * instead, which for a photo can be too large.
 */
export async function preparePictureBlob(image: Blob): Promise<Blob> {
  if (!PICTURE_IMAGE_TYPES.has(image.type)) {
    throw new Error("This browser can't save an image as a picture. Pick an icon, or add the image in another browser.");
  }
  return image.size > PICTURE_IMAGE_MAX_BYTES ? await redrawnSmaller(image) : image;
}
