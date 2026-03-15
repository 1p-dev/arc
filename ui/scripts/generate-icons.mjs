/**
 * Generate PNG icons from icon.svg for PWA manifest and apple-touch-icon.
 *
 * Usage: node scripts/generate-icons.mjs
 *
 * Requires: sharp (npm i -D sharp)
 *   or run once with: npx -y sharp-cli -i public/icon.svg -o public/icon-192.png resize 192 192
 */

import { readFileSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const publicDir = join(__dirname, "..", "public");
const svgPath = join(publicDir, "icon.svg");

async function generate() {
  let sharp;
  try {
    sharp = (await import("sharp")).default;
  } catch {
    console.error(
      "sharp is not installed. Install it with:\n  npm i -D sharp\nThen re-run this script."
    );
    process.exit(1);
  }

  const svg = readFileSync(svgPath);

  const sizes = [
    { name: "apple-touch-icon.png", size: 180 },
    { name: "icon-192.png", size: 192 },
    { name: "icon-512.png", size: 512 },
  ];

  for (const { name, size } of sizes) {
    const buf = await sharp(svg)
      .resize(size, size)
      .png()
      .toBuffer();
    writeFileSync(join(publicDir, name), buf);
    console.log(`  ${name} (${size}x${size})`);
  }

  console.log("Done.");
}

generate();
