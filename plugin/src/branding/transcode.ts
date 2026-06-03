/**
 * Image transcoding. sharp is loaded LAZILY and optionally.
 *
 * On the docker/k8s gateway image sharp sits in /app/node_modules, an ancestor
 * of the plugin dir, so it resolves. On bare-metal installs the plugin runs
 * from ~/.openclaw/extensions/team-orchestration/ while sharp lives in
 * openclaw's own node_modules — a different tree — so a *static* `import sharp`
 * fails to resolve and takes the whole plugin down at load. Importing it lazily
 * inside these functions keeps plugin load independent of sharp; the materialise
 * layer falls back to the un-resized original when sharp can't be loaded.
 */
import type SharpNS from "sharp";

let sharpPromise: Promise<typeof SharpNS> | null = null;

function getSharp(): Promise<typeof SharpNS> {
  if (!sharpPromise) {
    // Dynamic import so the failure is catchable at call time rather than a
    // load-time crash. sharp is marked external in the plugin esbuild config.
    sharpPromise = import("sharp").then((m) => ((m as { default?: typeof SharpNS }).default ?? m) as typeof SharpNS);
  }
  return sharpPromise;
}

/** Whether sharp can be loaded in this runtime (cached). */
export async function sharpAvailable(): Promise<boolean> {
  try {
    await getSharp();
    return true;
  } catch {
    return false;
  }
}

/**
 * Bound + re-encode an uploaded logo into the stored master: cap the longest
 * edge and re-encode as an optimised PNG. `withoutEnlargement` keeps small
 * logos crisp; transparency is preserved.
 */
export async function compressMaster(input: Buffer, maxEdge: number): Promise<Buffer> {
  const sharp = await getSharp();
  return sharp(input, { failOn: "none", animated: false })
    .resize(maxEdge, maxEdge, { fit: "inside", withoutEnlargement: true })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}

/**
 * Render a square icon of `size` px from the master, letterboxed onto a
 * transparent background (`contain`) so non-square logos aren't distorted.
 */
export async function renderIcon(master: Buffer, size: number): Promise<Buffer> {
  const sharp = await getSharp();
  return sharp(master, { failOn: "none" })
    .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png({ compressionLevel: 9, palette: true, effort: 7 })
    .toBuffer();
}
