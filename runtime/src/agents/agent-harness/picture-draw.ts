/**
 * Drawing a harness agent's picture from its harness's mark (`picture.ts`):
 * the mark, an SVG, drawn centred in a box on a square of its harness's tint,
 * so it reads as an avatar rather than a logo cropped to fill a card (lane K's
 * design review, 21 Nov 2026). Drawn at 1024 px from the vector, so it is sharp
 * at any size a picture is stored at.
 */

type Sharp = (typeof import("sharp"))["default"];

/** The square the picture is drawn on, and the box the mark is drawn in at its centre. */
export const HARNESS_PICTURE_EDGE = 1024;
export const HARNESS_MARK_EDGE = 640;

async function loadSharp(): Promise<Sharp> {
  const mod = (await import("sharp")) as unknown as { default?: Sharp };
  return mod.default ?? (mod as unknown as Sharp);
}

/** The picture as PNG, or undefined when the mark cannot be drawn. */
export async function drawHarnessPicture(mark: Buffer, tint: string): Promise<Buffer | undefined> {
  try {
    const sharp = await loadSharp();
    const { width, height } = await sharp(mark).metadata();
    const longest = Math.max(width ?? 0, height ?? 0);
    if (!longest) {
      return undefined;
    }
    // An SVG is drawn at its own size at 72 dpi: render it at the density that
    // makes its longest side the box, so nothing is scaled up from pixels.
    const density = Math.min((72 * HARNESS_MARK_EDGE) / longest, 10_000);
    const drawn = await sharp(mark, { density })
      .resize(HARNESS_MARK_EDGE, HARNESS_MARK_EDGE, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    return await sharp({
      create: { width: HARNESS_PICTURE_EDGE, height: HARNESS_PICTURE_EDGE, channels: 4, background: tint },
    })
      .composite([{ input: drawn, gravity: "centre" }])
      .png()
      .toBuffer();
  } catch {
    return undefined;
  }
}
