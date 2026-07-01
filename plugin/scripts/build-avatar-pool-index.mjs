#!/usr/bin/env node
/**
 * Pre-build the avatar-pool runtime index at
 * `plugin/assets/avatar-pool/index.json`.
 *
 * Reads the enriched catalogue
 * (`planning/agent-template-catalogue/avatar-gender-pool.json`), keeps only
 * entries whose `<slug>.webp` is actually present in
 * `plugin/assets/avatar-pool/`, and writes a slim metadata index
 * (`slug, name, gender, description, category`) -- NO image bytes.
 *
 * The `avatar_browse` tool reads this index at runtime; `avatar_set` resolves
 * `pool:<slug>` to the sibling `<slug>.webp` on demand. Keeping image bytes out
 * of the index is deliberate (see agent-avatar-inline-bloat.md).
 *
 * Runs as a prebuild step by `npm run build` / `build:index` and by
 * `scripts/build.mjs` (the Docker path that bypasses npm).
 *
 * Usage:
 *   node plugin/scripts/build-avatar-pool-index.mjs
 */

import * as fs from "fs/promises";
import { existsSync } from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pluginRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(pluginRoot, "..");
const cataloguePath = path.join(
  repoRoot,
  "planning",
  "agent-template-catalogue",
  "avatar-gender-pool.json",
);
const poolDir = path.join(pluginRoot, "assets", "avatar-pool");
const outPath = path.join(poolDir, "index.json");

let manifest;
try {
  manifest = JSON.parse(await fs.readFile(cataloguePath, "utf-8"));
} catch {
  console.warn(
    `Avatar pool index: catalogue not found at ${path.relative(repoRoot, cataloguePath)}; writing empty index.`,
  );
  manifest = { avatars: [] };
}

const entries = Array.isArray(manifest.avatars) ? manifest.avatars : [];
const kept = [];
let missing = 0;
for (const a of entries) {
  if (!a || typeof a.slug !== "string") continue;
  if (!existsSync(path.join(poolDir, `${a.slug}.webp`))) {
    missing++;
    continue;
  }
  kept.push({
    slug: a.slug,
    name: typeof a.name === "string" ? a.name : "",
    gender: a.gender,
    description: typeof a.description === "string" ? a.description : "",
    category: typeof a.category === "string" ? a.category : "",
  });
}
kept.sort((x, y) => x.slug.localeCompare(y.slug));

await fs.mkdir(poolDir, { recursive: true });
await fs.writeFile(outPath, JSON.stringify({ count: kept.length, avatars: kept }, null, 2) + "\n", "utf8");

console.log(
  `Avatar pool index built: ${kept.length} avatars -> ${path.relative(pluginRoot, outPath)}` +
    (missing ? ` (${missing} catalogue entries had no image, skipped)` : ""),
);
