#!/usr/bin/env node
/**
 * Pre-build the avatar-pool runtime index at
 * `runtime/assets/avatars/pool/index.json`.
 *
 * Reads the enriched catalogue
 * (`planning/agent-template-catalogue/avatar-gender-pool.json`), keeps only
 * entries whose `<slug>.webp` is actually present in
 * `runtime/assets/avatars/pool/`, and writes a slim metadata index
 * (`slug, name, gender, description, category`) -- NO image bytes.
 *
 * The `avatar_browse` tool reads this index at runtime; `avatar_set` resolves
 * `pool:<slug>` to the sibling `<slug>.webp` on demand. Keeping image bytes out
 * of the index is deliberate (see agent-avatar-inline-bloat.md).
 *
 * Usage:
 *   node runtime/scripts/build-avatar-pool-index.mjs   (or `pnpm build:asset-indexes`)
 *
 * A runtime build step (chunk 23): run it when the pool or catalogue changes
 * and commit the regenerated index. Neither build line runs it in the image.
 */

import { createHash } from "crypto";
import { existsSync, readFileSync, readdirSync } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// A RUNTIME build step since plugin-migration chunk 23 (verify-61 item 2): the
// avatar assets have been the runtime's since chunk 13, so the generator now
// lives beside them. It still reads the repo-level planning catalogue -- a
// dev-checkout input, which is exactly why neither build line runs this in
// the image: the output is committed, and regeneration happens where the
// catalogue exists.
const runtimePackageRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(runtimePackageRoot, "..");
const cataloguePath = path.join(repoRoot, "planning", "agent-template-catalogue", "avatar-gender-pool.json");
const avatarAssetsDir = path.join(runtimePackageRoot, "assets", "avatars");
const poolDir = path.join(avatarAssetsDir, "pool");
const outPath = path.join(poolDir, "index.json");

let manifest;
try {
  manifest = JSON.parse(await fs.readFile(cataloguePath, "utf-8"));
} catch {
  // Refuse rather than write an empty index: the output is COMMITTED, and a
  // run from a tree without the catalogue (an image build, a partial checkout)
  // silently clobbering it with `[]` is how a regen step becomes a delete
  // step. The old behaviour did exactly that.
  console.error(
    `Avatar pool index: catalogue not found at ${path.relative(repoRoot, cataloguePath)}; refusing to overwrite the committed index.`,
  );
  process.exit(1);
}

// Exclude any pool image a catalogue pack already wears as its avatar --
// the pool is for NEW agents, and offering a face that's already a pack
// persona would duplicate it. Matching is by content hash, so a pack
// adopting a pool avatar later drops it from browse on the next rebuild.
// The pack avatars are CONTENT and stay with the plugin until ruling R4 moves
// them to runtime/assets at the end of the migration; this reach follows the
// committed packs wherever they live. Absent packs (a runtime-only checkout)
// simply exclude nothing.
const packsDir = path.join(runtimePackageRoot, "assets", "templates", "packs");
const reservedHashes = new Set();
if (existsSync(packsDir)) {
  for (const id of readdirSync(packsDir)) {
    const avatarPath = path.join(packsDir, id, "avatar.webp");
    if (!existsSync(avatarPath)) {
      continue;
    }
    reservedHashes.add(createHash("md5").update(readFileSync(avatarPath)).digest("hex"));
  }
}

// The legacy core-agent assets (runtime/assets/avatars/) are reserved too --
// those faces belong to the provisioned core agents (general, coordinator,
// coder, researcher, ...). The pool staging holds DIFFERENT-BYTE copies of
// some of those exact faces (e.g. pool "general" == core general.webp
// re-encoded), so hash matching alone can't bridge them: exclude by content
// hash AND by same-name slug.
// HISTORICAL core faces: assets that were removed from assets/avatars/ in
// later releases but are still worn by agents on older installs (host.example.com's
// `designer` agent wears the long-gone designer.webp, as a different-byte
// copy the runtime guard can't hash-match). Reserved by name forever.
const HISTORICAL_CORE_SLUGS = ["designer", "creative", "main"];

const legacyDir = avatarAssetsDir;
const reservedSlugs = new Set(HISTORICAL_CORE_SLUGS);
if (existsSync(legacyDir)) {
  for (const dir of [legacyDir, path.join(legacyDir, "legacy")]) {
    if (!existsSync(dir)) {
      continue;
    }
    for (const f of readdirSync(dir)) {
      if (!/\.(webp|png|jpe?g)$/i.test(f)) {
        continue;
      }
      reservedHashes.add(
        createHash("md5")
          .update(readFileSync(path.join(dir, f)))
          .digest("hex"),
      );
      reservedSlugs.add(f.replace(/\.(webp|png|jpe?g)$/i, ""));
    }
  }
}

const entries = Array.isArray(manifest.avatars) ? manifest.avatars : [];
const kept = [];
let missing = 0;
let usedByPacks = 0;
for (const a of entries) {
  if (!a || typeof a.slug !== "string") {
    continue;
  }
  const imgPath = path.join(poolDir, `${a.slug}.webp`);
  if (!existsSync(imgPath)) {
    missing++;
    continue;
  }
  if (reservedSlugs.has(a.slug) || reservedHashes.has(createHash("md5").update(readFileSync(imgPath)).digest("hex"))) {
    usedByPacks++;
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
  `Avatar pool index built: ${kept.length} avatars -> ${path.relative(repoRoot, outPath)}` +
    (missing ? ` (${missing} catalogue entries had no image, skipped)` : "") +
    (usedByPacks ? ` (${usedByPacks} excluded: face reserved by a pack or core agent)` : ""),
);
