import * as crypto from "crypto";
/**
 * Materialise — render a brand source into on-disk assets atomically.
 *
 * Given a BrandSource it writes the independent display logo, square icon
 * derivatives, and web manifest into the branding dir, plus a small index
 * sidecar recording the source hash so the boot reconcile can no-op when nothing
 * changed. Each file is written tmp+rename so a concurrent read never sees a
 * partial file. This is the one writer; both the settings-write path and the
 * startup reconcile call it.
 */
import * as fs from "fs/promises";
import { buildWebManifest } from "./manifest.js";
import { brandingDir, brandingFile } from "./paths.js";
import type { BrandSource } from "./source.js";
import {
  ICO_FILE,
  ICO_SIZES,
  ICONS,
  ICON_RASTER_FILES,
  INDEX_FILE,
  LEGACY_TOPBAR_LOGO_FILE,
  MANIFEST_FILE,
  MANIFEST_LAYOUT_VERSION,
  MASTER_FILE,
  MASTER_MAX_EDGE,
} from "./spec.js";
import { buildIco, compressMaster, renderIcon } from "./transcode.js";

export interface BrandingIndex {
  version: number;
  hasLogo: boolean;
  /** Whether the square favicon/PWA derivatives were rendered successfully.
   *  A raw master logo can still be served when this is false. */
  hasIconAssets: boolean;
  // `hasTopbarLogo` was here until the topbar wordmark was retired
  // (private-repo/1p/plans/ui-shell/ B69, 2026-10-13). An index an older build wrote may
  // still carry it; nothing reads it, and the next materialise drops it.
  sourceHash: string;
  generatedAt: number;
}

/** Stable content hash of everything that affects the generated assets. */
export function brandSourceHash(src: BrandSource): string {
  const h = crypto.createHash("sha256");
  h.update(src.siteName).update("\0");
  h.update(src.siteDescription).update("\0");
  // The accent and topbar colours were hashed here until Branding's colours
  // were retired (private-repo/1p/plans/ui-shell/ B66, 2026-10-13). Dropping them changed
  // every stored hash once, so each instance re-materialises on its next boot
  // reconcile; that rewrite is what turns a once-coloured tenant's manifest
  // to the neutral default. File names and the `?v=` version (updatedAt) do
  // not change, so no URL moves.
  h.update(src.logo ?? Buffer.from("nologo")).update("\0icon\0");
  h.update(src.icon ?? Buffer.from("noicon"));
  // The topbar wordmark was hashed here too until it was retired
  // (private-repo/1p/plans/ui-shell/ B69, 2026-10-13). Dropping it changes every stored hash
  // once more, so each instance re-materialises on its next boot reconcile,
  // and that pass is what deletes an older build's `topbar-logo.png`.
  // The manifest's layout is hashed so that a change to what buildWebManifest
  // writes reaches a manifest already on disk: bumping it changes every
  // stored hash once, and the next boot reconcile re-materialises.
  h.update("\0manifest\0").update(String(MANIFEST_LAYOUT_VERSION));
  return h.digest("hex");
}

/**
 * Render one bounded PNG asset (the display logo) into the branding dir, or
 * remove it when the source is absent. If sharp can't load, the original
 * bytes are served un-resized rather than dropping the asset.
 */
async function materialiseSingle(stateDir: string, bytes: Buffer | null, file: string, maxEdge: number): Promise<void> {
  if (!bytes) {
    await fs.rm(brandingFile(stateDir, file), { force: true });
    return;
  }
  let out: Buffer;
  try {
    out = await compressMaster(bytes, maxEdge);
  } catch (err) {
    console.warn(
      `[branding] sharp unavailable; serving un-resized ${file}:`,
      err instanceof Error ? err.message : String(err),
    );
    out = bytes;
  }
  await writeAtomic(brandingFile(stateDir, file), out);
}

async function writeAtomic(file: string, data: Buffer | string): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, file);
}

export async function materialiseBranding(stateDir: string, src: BrandSource): Promise<BrandingIndex> {
  await fs.mkdir(brandingDir(stateDir), { recursive: true });

  // The proportional display logo is hosted independently and never feeds the
  // square browser/PWA icon pipeline.
  await materialiseSingle(stateDir, src.logo, MASTER_FILE, MASTER_MAX_EDGE);

  let hasIconAssets = false;
  if (src.icon) {
    let iconMaster: Buffer;
    let icons: Buffer[] | null = null;
    let ico: Buffer | null = null;
    try {
      iconMaster = await compressMaster(src.icon, MASTER_MAX_EDGE);
      icons = await Promise.all(ICONS.map((icon) => renderIcon(iconMaster, icon)));
      ico = await buildIco(iconMaster, ICO_SIZES);
      hasIconAssets = true;
    } catch (err) {
      // Never copy an unprocessed source into the square derivative filenames.
      // Omit them so HTTP/manifest use the generated initial until reconcile can
      // retry in an environment where image transcoding is available.
      console.warn(
        "[branding] square site-icon generation failed; using fallback:",
        err instanceof Error ? err.message : String(err),
      );
    }
    if (icons && ico) {
      for (let i = 0; i < ICONS.length; i++) {
        await writeAtomic(brandingFile(stateDir, ICONS[i].file), icons[i]);
      }
      await writeAtomic(brandingFile(stateDir, ICO_FILE), ico);
    } else {
      // Clear stale derivatives from an earlier successful materialisation.
      // Missing known icon paths are served as the square initial SVG.
      await Promise.all(ICON_RASTER_FILES.map((file) => fs.rm(brandingFile(stateDir, file), { force: true })));
    }
  } else {
    // No custom icon: clear only icon derivatives. The display logo is an
    // independent asset and must remain available.
    await Promise.all(ICON_RASTER_FILES.map((file) => fs.rm(brandingFile(stateDir, file), { force: true })));
  }

  // The topbar wordmark is not branding any more (private-repo/1p/plans/ui-shell/ B69,
  // 2026-10-13): nothing writes or serves it, so an older build's copy is
  // dead bytes and goes here, on every pass, which is a no-op once it has
  // gone. The boot reconcile reaches this through the hash change above, so
  // no migration is needed. A rollback before the next settings write still
  // has the source in `site-settings.json` and regenerates the file. The
  // operator's own avatar is not branding either: it is their contact card's
  // picture (`LEGACY_USER_AVATAR_FILE`, removed by its own cleanup).
  await fs.rm(brandingFile(stateDir, LEGACY_TOPBAR_LOGO_FILE), { force: true });

  const manifest = buildWebManifest({
    siteName: src.siteName,
    siteDescription: src.siteDescription,
    version: src.version,
    hasIconAssets,
  });
  await writeAtomic(brandingFile(stateDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));

  const index: BrandingIndex = {
    version: src.version,
    hasLogo: Boolean(src.logo),
    hasIconAssets,
    sourceHash: brandSourceHash(src),
    generatedAt: Date.now(),
  };
  await writeAtomic(brandingFile(stateDir, INDEX_FILE), JSON.stringify(index, null, 2));
  return index;
}

export async function readBrandingIndex(stateDir: string): Promise<BrandingIndex | null> {
  try {
    return JSON.parse(await fs.readFile(brandingFile(stateDir, INDEX_FILE), "utf-8")) as BrandingIndex;
  } catch {
    return null;
  }
}
