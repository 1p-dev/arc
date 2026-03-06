/**
 * Custom AttachmentAdapter for image uploads.
 *
 * - Accepts image/* files
 * - Client-side resizes images exceeding MAX_BYTES before base64 encoding
 * - Produces a data URL in CompleteAttachment.content for the runtime's onNew
 *   to extract and forward to the gateway as an attachment
 */

import type {
  Attachment,
  PendingAttachment,
  CompleteAttachment,
} from "@assistant-ui/react";

// Gateway limit is 5MB decoded, but we resize aggressively to keep things snappy
const MAX_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Resize an image File if it exceeds maxBytes.
 * Returns a data URL (possibly re-encoded at lower quality / smaller dimensions).
 */
async function fileToDataURL(file: File, maxBytes: number): Promise<string> {
  const dataUrl = await readFileAsDataURL(file);

  // If already small enough, return as-is
  const base64Part = dataUrl.split(",")[1] ?? "";
  const decoded = Math.ceil((base64Part.length * 3) / 4);
  if (decoded <= maxBytes) return dataUrl;

  // Need to resize -- load into an Image element
  const img = await loadImage(dataUrl);
  return resizeImage(img, file.type || "image/jpeg", maxBytes);
}

function readFileAsDataURL(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = (err) => reject(err);
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

/**
 * Progressively scale down the image until the resulting base64
 * is under maxBytes. Tries quality reduction first, then dimension scaling.
 */
function resizeImage(
  img: HTMLImageElement,
  mimeType: string,
  maxBytes: number,
): string {
  const canvas = document.createElement("canvas");
  const ctx = canvas.getContext("2d")!;

  // Use JPEG for output (better compression, unless it's a PNG with transparency)
  const outputType = mimeType === "image/png" ? "image/png" : "image/jpeg";

  let scale = 1;
  const qualities = outputType === "image/jpeg" ? [0.85, 0.7, 0.5, 0.3] : [1];

  for (const quality of qualities) {
    // Try progressively smaller scales at each quality level
    for (scale = 1; scale >= 0.2; scale -= 0.15) {
      const w = Math.round(img.naturalWidth * scale);
      const h = Math.round(img.naturalHeight * scale);
      canvas.width = w;
      canvas.height = h;
      ctx.drawImage(img, 0, 0, w, h);
      const dataUrl = canvas.toDataURL(outputType, quality);
      const b64 = dataUrl.split(",")[1] ?? "";
      const size = Math.ceil((b64.length * 3) / 4);
      if (size <= maxBytes) return dataUrl;
    }
  }

  // Last resort: return the smallest we managed
  return canvas.toDataURL(outputType, 0.3);
}

export class ImageAttachmentAdapter {
  public accept = "image/*";

  public async add(state: { file: File }): Promise<PendingAttachment> {
    return {
      id: `${state.file.name}-${Date.now()}`,
      type: "image",
      name: state.file.name,
      contentType: state.file.type || "image/jpeg",
      file: state.file,
      status: { type: "requires-action", reason: "composer-send" },
    };
  }

  public async send(
    attachment: PendingAttachment,
  ): Promise<CompleteAttachment> {
    const dataUrl = await fileToDataURL(attachment.file, MAX_BYTES);
    return {
      ...attachment,
      status: { type: "complete" },
      content: [
        {
          type: "image",
          image: dataUrl,
        },
      ],
    };
  }

  public async remove(_attachment: Attachment): Promise<void> {
    // noop
  }
}
