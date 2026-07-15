/**
 * Reconcile — the boot self-heal. Compares the current brand source against
 * the index sidecar and regenerates the asset dir only when they diverge
 * (fresh pod, volume reset, a logo that predates this feature, or a brand
 * edited while the gateway was down). Cheap no-op in the common case.
 *
 * Takes the source as an argument rather than reading site-settings, so
 * branding/ stays free of a site-settings import; the caller wires the two.
 */
import {
  materialiseBranding,
  readBrandingIndex,
  brandSourceHash,
  type BrandingIndex,
} from "./materialise.js";
import type { BrandSource } from "./source.js";

export interface ReconcileResult {
  regenerated: boolean;
  index: BrandingIndex | null;
}

export async function reconcileBranding(
  stateDir: string,
  src: BrandSource,
): Promise<ReconcileResult> {
  const existing = await readBrandingIndex(stateDir);
  // A display-only logo is complete without square icon derivatives. When an
  // icon source exists, retry a matching-but-incomplete index so a transient
  // image-runtime failure self-heals on boot.
  const iconAssetsComplete = !src.icon || existing?.hasIconAssets === true;
  if (existing && existing.sourceHash === brandSourceHash(src) && iconAssetsComplete) {
    return { regenerated: false, index: existing };
  }
  const index = await materialiseBranding(stateDir, src);
  return { regenerated: true, index };
}
