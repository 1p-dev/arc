/**
 * Build the product's square app icons from the approved red logomark
 * (public/1p-logomark-red.png, 285 x 273). The mark is scaled, never redrawn
 * or recoloured, and padded onto a square rather than stretched:
 *
 * - favicon.png, icon-192.png and icon-512.png are padded with transparent
 *   pixels.
 * - apple-touch-icon.png and icon-maskable-512.png must be opaque (iOS turns
 *   transparency black, and a maskable icon needs a filled background), so
 *   they are padded with the mark's own red.
 * - The maskable icon keeps the mark inside the safe zone, a circle of 40% of
 *   the icon's width: the mark's farthest white pixel lies 0.523 of its width
 *   from its centre, so at 75% of the icon it ends at 0.39.
 *
 * The runtime's manifest lists icon-192, icon-512 and icon-maskable-512 for a
 * site that keeps the default name and has no icon of its own
 * (runtime/src/branding/manifest.ts); the UI's updateAppIcons links favicon.png
 * and apple-touch-icon.png for the same site (src/lib/generate-icon.ts).
 *
 * Usage: node scripts/generate-icons.mjs (from ui/). sharp is not a UI
 * dependency, so it is taken from the runtime's.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const publicDir = join(here, "..", "public");
const source = join(publicDir, "1p-logomark-red.png");

/** The mark's red, sampled from the source. */
const RED = { r: 252, g: 36, b: 23, alpha: 1 };
const CLEAR = { r: 0, g: 0, b: 0, alpha: 0 };

const ICONS = [
  { name: "favicon.png", size: 48, background: CLEAR, scale: 1 },
  { name: "apple-touch-icon.png", size: 180, background: RED, scale: 1 },
  { name: "icon-192.png", size: 192, background: CLEAR, scale: 1 },
  { name: "icon-512.png", size: 512, background: CLEAR, scale: 1 },
  { name: "icon-maskable-512.png", size: 512, background: RED, scale: 0.75 },
];

async function loadSharp() {
  try {
    return (await import("sharp")).default;
  } catch {
    return createRequire(join(here, "..", "..", "runtime", "package.json"))("sharp");
  }
}

async function generate() {
  const sharp = await loadSharp();
  const mark = readFileSync(source);

  for (const { name, size, background, scale } of ICONS) {
    const inner = Math.round(size * scale);
    const pad = (size - inner) / 2;
    let image = sharp(mark).resize(inner, inner, { fit: "contain", background, kernel: "lanczos3" });
    if (pad > 0) {
      image = image.extend({ top: Math.floor(pad), bottom: Math.ceil(pad), left: Math.floor(pad), right: Math.ceil(pad), background });
    }
    if (background.alpha === 1) image = image.flatten({ background });
    const buf = await image.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
    writeFileSync(join(publicDir, name), buf);
    console.log(`  ${name} (${size}x${size})`);
  }
}

generate();
