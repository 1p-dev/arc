/**
 * Image transcoding — the only module that touches sharp. Resizing and
 * compression live here so the materialise layer stays pure orchestration and
 * this stays independently testable against fixture buffers.
 *
 * sharp is provided by the gateway image (openclaw depends on it); it is
 * marked external in the plugin esbuild config and resolved at runtime from
 * the image's node_modules. It is NOT bundled (native bindings can't be).
 */
import sharp from "sharp";

/**
 * Bound + re-encode an uploaded logo into the stored master. Operators paste
 * in anything (a 2MB screenshot, a giant PNG); this caps the longest edge and
 * re-encodes as an optimised PNG so the master is small and the derivatives
 * render fast. `withoutEnlargement` keeps small logos crisp instead of
 * upscaling them. Transparency is preserved.
 */
export async function compressMaster(input: Buffer, maxEdge: number): Promise<Buffer> {
  return sharp(input, { failOn: "none", animated: false })
    .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}

/**
 * Render a square icon of `size` px from the master, letterboxed onto a
 * transparent background (`contain`) so non-square logos aren't distorted.
 * Output is an optimised PNG.
 */
export async function renderIcon(master: Buffer, size: number): Promise<Buffer> {
  return sharp(master, { failOn: "none" })
    .resize(size, size, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}
