import { encodeAvatarWebp } from "../branding/transcode.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { sniffRasterImageType } from "./avatar-http-image.js";
import { PROJECT_PICTURE_MAX_EDGE } from "./avatar-sizes.js";
import { AVATAR_UPLOAD_MAX_BYTES } from "./avatar-upload.js";

/** Answers an image's bytes, or null when there are more than `maxBytes`. */
export type PictureImageReader = (maxBytes: number) => Promise<Buffer | null>;

/** The types a chat or project picture may have, by its bytes: never by a file's name or a browser's claim. */
const PICTURE_IMAGE_TYPES: ReadonlySet<string | undefined> = new Set(["image/png", "image/jpeg", "image/webp"]);

export const PICTURE_IMAGE_MAX_BYTES = AVATAR_UPLOAD_MAX_BYTES;
export const PICTURE_IMAGE_INVALID_MESSAGE = "The picture must be a PNG, JPEG or WebP image of at most 2 MB.";
export const PICTURE_IMAGE_BUSY_MESSAGE = "Too many pictures are being set at once. Try again in a moment.";

export type PictureImageErrorCode = "invalid" | "too_large" | "busy";

export class PictureImageError extends Error {
  readonly code: PictureImageErrorCode;

  constructor(code: PictureImageErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type ConversionState = {
  queue: KeyedAsyncQueue;
  held: number;
};

const CONVERSIONS_MAX = 8;

/** Images are converted one after another, and only so many may wait: each holds its bytes until its turn. */
const conversions = resolveGlobalSingleton<ConversionState>(Symbol.for("player-one.picture-image.conversions"), () => ({
  queue: new KeyedAsyncQueue(),
  held: 0,
}));

/**
 * THE ONE CHECK of a chat or project picture, from a person, an agent, or a
 * backup: its byte cap, its magic bytes (PNG, JPEG or WebP only), and its
 * pixels, which the encoder checks at the header before decoding anything.
 * What is kept is always written again, as a small WebP without metadata.
 */
export async function checkAndEncodePictureImage(read: PictureImageReader): Promise<Buffer> {
  if (conversions.held >= CONVERSIONS_MAX) {
    throw new PictureImageError("busy", PICTURE_IMAGE_BUSY_MESSAGE);
  }
  conversions.held += 1;
  try {
    const bytes = await read(PICTURE_IMAGE_MAX_BYTES);
    if (bytes === null || bytes.length > PICTURE_IMAGE_MAX_BYTES) {
      throw new PictureImageError("too_large", PICTURE_IMAGE_INVALID_MESSAGE);
    }
    if (bytes.length === 0 || !PICTURE_IMAGE_TYPES.has(sniffRasterImageType(bytes))) {
      throw new PictureImageError("invalid", PICTURE_IMAGE_INVALID_MESSAGE);
    }
    return await conversions.queue.enqueue("image", () =>
      encodeAvatarWebp(bytes, PROJECT_PICTURE_MAX_EDGE).catch(() => {
        throw new PictureImageError("invalid", PICTURE_IMAGE_INVALID_MESSAGE);
      }),
    );
  } finally {
    conversions.held -= 1;
  }
}
