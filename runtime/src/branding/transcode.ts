/**
 * Image transcoding.
 *
 * `sharp` is a runtime dependency and this module is now runtime code, so it is
 * imported by name like every other runtime consumer of it
 * (`media/image-ops.ts` does the same). While this lived in the plugin it could
 * not be: the plugin is not under the runtime's node_modules on a bare-metal
 * install, so the old code tried a plain import and then re-resolved `sharp`
 * through the runtime package as a fallback. Both of those steps existed
 * only because of where the file sat, and the move is what retires them.
 *
 * The import stays lazy so loading this module never costs a sharp
 * initialisation, and a failure is not cached, so a transient one can recover
 * without a restart.
 */

/**
 * The most pixels a picture this module decodes may have: 8192 by 8192, about
 * 67 million. A face, an icon or a logo needs nothing near it, and a valid PNG
 * of 16000 by 16000 one-bit pixels is about 30 KB, inside every byte cap an
 * upload or a peer's picture is held to, yet decodes to a quarter of a billion
 * pixels. sharp's own ceiling is that (268 million), so the bound is set here,
 * on every transform that reads bytes from outside (`encodeAvatarWebp`,
 * `compressMaster`, `sampleRgb`), and a picture past it is refused at its
 * header, before any pixel is decoded.
 */
export const PICTURE_MAX_INPUT_PIXELS = 8192 * 8192;

// Minimal structural type for the bits of sharp we use — avoids a build/types
// dependency on the sharp package (it's resolved from the gateway at runtime,
// not installed alongside the plugin).
interface SharpInstance {
  resize(width: number, height: number, opts?: Record<string, unknown>): SharpInstance;
  composite(layers: Array<Record<string, unknown>>): SharpInstance;
  png(opts?: Record<string, unknown>): SharpInstance;
  webp(opts?: Record<string, unknown>): SharpInstance;
  rotate(): SharpInstance;
  flatten(opts: Record<string, unknown>): SharpInstance;
  removeAlpha(): SharpInstance;
  raw(): SharpInstance;
  toBuffer(): Promise<Buffer>;
}
type SharpInput = Buffer | { create: Record<string, unknown> };
type SharpFactory = (input: SharpInput, opts?: Record<string, unknown>) => SharpInstance;

function pickDefault(mod: unknown): SharpFactory {
  return ((mod as { default?: SharpFactory }).default ?? mod) as SharpFactory;
}

let sharpPromise: Promise<SharpFactory> | null = null;

function loadSharp(): Promise<SharpFactory> {
  if (sharpPromise) {
    return sharpPromise;
  }
  sharpPromise = (async () => pickDefault(await import("sharp")))().catch((err) => {
    // Don't cache the failure — allow a later retry without a restart.
    sharpPromise = null;
    throw err;
  });
  return sharpPromise;
}

/** Whether sharp can be loaded in this runtime. */
export async function sharpAvailable(): Promise<boolean> {
  try {
    await loadSharp();
    return true;
  } catch {
    return false;
  }
}

/**
 * Bound + re-encode an uploaded logo into the stored master: cap the longest
 * edge and re-encode as an optimised PNG. `withoutEnlargement` keeps small
 * logos crisp. Alpha is preserved (`png` keeps the alpha channel; the adaptive
 * palette carries a tRNS table for transparency).
 */
/**
 * Maximum number of avatar WebP transcodes that may run concurrently. Callers
 * beyond this limit wait in FIFO order so bulk imports, boot migrations, and
 * parallel peer syncs complete without spiking memory.
 */
export const AVATAR_TRANSCODE_MAX_CONCURRENT = 2;

let activeAvatarTranscodes = 0;
const avatarTranscodeWaiters: Array<() => void> = [];

async function withAvatarTranscodeSlot<T>(task: () => Promise<T>): Promise<T> {
  if (activeAvatarTranscodes >= AVATAR_TRANSCODE_MAX_CONCURRENT) {
    await new Promise<void>((resolve) => {
      avatarTranscodeWaiters.push(resolve);
    });
  }
  activeAvatarTranscodes += 1;
  try {
    return await task();
  } finally {
    activeAvatarTranscodes -= 1;
    const next = avatarTranscodeWaiters.shift();
    if (next) {
      next();
    }
  }
}

/**
 * An agent avatar as it is saved: decoded, turned upright, and re-encoded as
 * WebP at most `maxEdge` on its longer side, the shape the UI's crop produces.
 * Throws when the input does not decode, which is how a caller knows the
 * format cannot be used.
 */
export async function encodeAvatarWebp(input: Buffer, maxEdge: number): Promise<Buffer> {
  return withAvatarTranscodeSlot(async () => {
    const sharp = await loadSharp();
    return sharp(input, {
      failOn: "none",
      animated: false,
      limitInputPixels: PICTURE_MAX_INPUT_PIXELS,
    })
      .rotate()
      .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
      .webp({ quality: 90 })
      .toBuffer();
  });
}

/**
 * A small look at a picture, to tell whether two pictures are the same one:
 * the picture turned upright, flattened onto white, and squeezed (aspect
 * ignored, so one picture at two sizes gives the same look) into `edge` by
 * `edge` pixels of raw RGB. Throws when the input does not decode.
 */
export async function sampleRgb(input: Buffer, edge: number): Promise<Buffer> {
  const sharp = await loadSharp();
  return sharp(input, {
    failOn: "none",
    animated: false,
    limitInputPixels: PICTURE_MAX_INPUT_PIXELS,
  })
    .rotate()
    .flatten({ background: "#ffffff" })
    .removeAlpha()
    .resize(edge, edge, { fit: "fill" })
    .raw()
    .toBuffer();
}

export async function compressMaster(input: Buffer, maxEdge: number): Promise<Buffer> {
  const sharp = await loadSharp();
  return sharp(input, {
    failOn: "none",
    animated: false,
    limitInputPixels: PICTURE_MAX_INPUT_PIXELS,
  })
    .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}

export interface RenderIconOpts {
  size: number;
  /** Flatten onto an opaque white background (Apple touch / Android maskable). */
  opaque?: boolean;
  /** Safe-zone padding fraction per side (Android maskable). */
  padding?: number;
}

/**
 * Render a square icon from the master. The logo is letterboxed (`contain`) so
 * it isn't distorted; transparency is preserved by default. `opaque` flattens
 * onto white (iOS touch icons can't be transparent; maskable icons need a fill),
 * and `padding` insets the logo into a safe zone for Android adaptive masks.
 */
export async function renderIcon(master: Buffer, opts: RenderIconOpts): Promise<Buffer> {
  const sharp = await loadSharp();
  const { size, opaque, padding } = opts;
  const transparent = { r: 0, g: 0, b: 0, alpha: 0 };
  const white = { r: 255, g: 255, b: 255, alpha: 1 };
  // Inner box the logo is fit into; `padding` insets it for the Android
  // maskable safe zone.
  const inner = padding ? Math.max(1, Math.round(size * (1 - 2 * padding))) : size;

  // Fit the logo into the inner box, preserving aspect + transparency.
  const fitted = await sharp(master, { failOn: "none" })
    .resize(inner, inner, { fit: "contain", background: transparent })
    .png()
    .toBuffer();

  // Composite the fitted logo centred on a size×size canvas. White canvas for
  // opaque variants (Apple touch / Android maskable can't be transparent), a
  // transparent canvas otherwise. Compositing — rather than sharp's flatten,
  // whose fixed op-order skips the resize letterbox — guarantees no transparent
  // pixels remain on the opaque variants.
  return sharp({
    create: { width: size, height: size, channels: 4, background: opaque ? white : transparent },
  })
    .composite([{ input: fitted, gravity: "center" }])
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}

/**
 * Build a multi-resolution favicon.ico from the master. sharp can't emit ICO,
 * so we render a PNG per size and wrap them in a PNG-format ICO container
 * (an ICONDIR header + one ICONDIRENTRY per image + the PNG payloads). Modern
 * browsers read PNG-in-ICO, which keeps transparency and avoids a BMP encoder.
 */
export async function buildIco(master: Buffer, sizes: readonly number[]): Promise<Buffer> {
  const pngs = await Promise.all(sizes.map((s) => renderIcon(master, { size: s })));
  const count = pngs.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: 1 = icon
  header.writeUInt16LE(count, 4); // image count
  const entries = Buffer.alloc(16 * count);
  let offset = 6 + 16 * count; // payloads start after header + all entries
  sizes.forEach((size, i) => {
    const png = pngs[i];
    const e = i * 16;
    entries.writeUInt8(size >= 256 ? 0 : size, e); // width (0 means 256)
    entries.writeUInt8(size >= 256 ? 0 : size, e + 1); // height
    entries.writeUInt8(0, e + 2); // palette count (0 = no palette)
    entries.writeUInt8(0, e + 3); // reserved
    entries.writeUInt16LE(1, e + 4); // color planes
    entries.writeUInt16LE(32, e + 6); // bits per pixel
    entries.writeUInt32LE(png.length, e + 8); // bytes of this image
    entries.writeUInt32LE(offset, e + 12); // offset to this image
    offset += png.length;
  });
  return Buffer.concat([header, entries, ...pngs]);
}
