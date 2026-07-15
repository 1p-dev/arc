/**
 * Materialise — render a brand source into on-disk assets atomically.
 *
 * Given a BrandSource it writes the compressed master, every raster derivative,
 * and the web manifest into the branding dir, plus a small index sidecar
 * recording the source hash so the boot reconcile can no-op when nothing
 * changed. Each file is written tmp+rename so a concurrent read never sees a
 * partial file. This is the one writer; both the settings-write path and the
 * startup reconcile call it.
 */
import * as fs from "fs/promises";
import * as crypto from "crypto";
import { brandingDir, brandingFile } from "./paths.js";
import {
  ALL_RASTER_FILES,
  ICO_FILE,
  ICO_SIZES,
  ICONS,
  INDEX_FILE,
  MANIFEST_FILE,
  MASTER_FILE,
  MASTER_MAX_EDGE,
  TOPBAR_LOGO_FILE,
  USER_AVATAR_FILE,
  USER_AVATAR_MAX_EDGE,
} from "./spec.js";
import { buildIco, compressMaster, renderIcon } from "./transcode.js";
import { buildWebManifest } from "./manifest.js";
import type { BrandSource } from "./source.js";

export interface BrandingIndex {
  version: number;
  hasLogo: boolean;
  /** Whether the square favicon/PWA derivatives were rendered successfully.
   *  A raw master logo can still be served when this is false. */
  hasIconAssets: boolean;
  hasUserAvatar: boolean;
  hasTopbarLogo: boolean;
  sourceHash: string;
  generatedAt: number;
}

/** Stable content hash of everything that affects the generated assets. The
 *  avatar and topbar wordmark are folded in so a change to either regenerates
 *  the dir via the boot reconcile (and migrates pre-existing dataURLs on the
 *  first boot after this feature ships, since the hash will differ). */
export function brandSourceHash(src: BrandSource): string {
  const h = crypto.createHash("sha256");
  h.update(src.siteName).update("\0");
  h.update(src.siteDescription).update("\0");
  h.update(src.accentColor ?? "").update("\0");
  h.update(src.logo ?? Buffer.from("nologo")).update("\0avatar\0");
  h.update(src.userAvatar ?? Buffer.from("noavatar")).update("\0topbar\0");
  h.update(src.topbarLogo ?? Buffer.from("notopbar"));
  return h.digest("hex");
}

/**
 * Render one bounded PNG asset (operator avatar, topbar wordmark) into the
 * branding dir, or remove it when the source is absent. Mirrors the master
 * logo's graceful fallback: if sharp can't load, the original bytes are served
 * un-resized rather than dropping the asset. Independent of the master-logo
 * block so clearing the logo never wipes the avatar (and vice versa).
 */
async function materialiseSingle(
  stateDir: string,
  bytes: Buffer | null,
  file: string,
  maxEdge: number,
): Promise<void> {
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

export async function materialiseBranding(
  stateDir: string,
  src: BrandSource,
): Promise<BrandingIndex> {
  await fs.mkdir(brandingDir(stateDir), { recursive: true });

  let hasIconAssets = false;
  if (src.logo) {
    let master: Buffer;
    let icons: Buffer[] | null = null;
    let ico: Buffer | null = null;
    try {
      master = await compressMaster(src.logo, MASTER_MAX_EDGE);
      icons = await Promise.all(ICONS.map((icon) => renderIcon(master, icon)));
      ico = await buildIco(master, ICO_SIZES);
      hasIconAssets = true;
    } catch (err) {
      // sharp unavailable (e.g. a bare-metal install where it can't be resolved
      // from the plugin dir) — serve the original bytes un-resized rather than
      // dropping the logo. Do not copy a wide/raw master into the square icon
      // filenames: omit them so the HTTP and manifest layers use the generated
      // square initial until a later reconcile can render proper derivatives.
      console.warn(
        "[branding] sharp unavailable; serving un-resized logo:",
        err instanceof Error ? err.message : String(err),
      );
      master = src.logo;
    }
    await writeAtomic(brandingFile(stateDir, MASTER_FILE), master);
    if (icons && ico) {
      for (let i = 0; i < ICONS.length; i++) {
        await writeAtomic(brandingFile(stateDir, ICONS[i].file), icons[i]);
      }
      await writeAtomic(brandingFile(stateDir, ICO_FILE), ico);
    } else {
      // Clear stale derivatives from an earlier successful materialisation.
      // Missing known icon paths are served as the square initial SVG.
      await Promise.all(
        [...ICONS.map((icon) => icon.file), ICO_FILE].map((file) =>
          fs.rm(brandingFile(stateDir, file), { force: true }),
        ),
      );
    }
  } else {
    // No custom logo: clear any stale rasters so the handler falls back to the
    // generated initial icon instead of serving a previous tenant's logo.
    await Promise.all(
      ALL_RASTER_FILES.map((f) => fs.rm(brandingFile(stateDir, f), { force: true })),
    );
  }

  // Operator avatar (square) and topbar wordmark — hosted as single PNGs,
  // materialised independently of the master logo above (the no-logo branch
  // must not wipe them). Each is removed when its source is cleared.
  await materialiseSingle(stateDir, src.userAvatar, USER_AVATAR_FILE, USER_AVATAR_MAX_EDGE);
  await materialiseSingle(stateDir, src.topbarLogo, TOPBAR_LOGO_FILE, MASTER_MAX_EDGE);

  const manifest = buildWebManifest({
    siteName: src.siteName,
    siteDescription: src.siteDescription,
    themeColor: src.accentColor,
    version: src.version,
    hasLogo: hasIconAssets,
  });
  await writeAtomic(brandingFile(stateDir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));

  const index: BrandingIndex = {
    version: src.version,
    hasLogo: Boolean(src.logo),
    hasIconAssets,
    hasUserAvatar: Boolean(src.userAvatar),
    hasTopbarLogo: Boolean(src.topbarLogo),
    sourceHash: brandSourceHash(src),
    generatedAt: Date.now(),
  };
  await writeAtomic(brandingFile(stateDir, INDEX_FILE), JSON.stringify(index, null, 2));
  return index;
}

export async function readBrandingIndex(stateDir: string): Promise<BrandingIndex | null> {
  try {
    return JSON.parse(
      await fs.readFile(brandingFile(stateDir, INDEX_FILE), "utf-8"),
    ) as BrandingIndex;
  } catch {
    return null;
  }
}
