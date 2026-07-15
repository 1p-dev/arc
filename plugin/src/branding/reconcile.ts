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
  // A matching raw master is not complete when its square favicon/PWA assets
  // failed to render. Retry those on boot so a transient sharp/runtime problem
  // self-heals. Legacy logo indexes have no hasIconAssets flag, so they receive
  // one repair pass; no-logo indexes need no derivatives and remain complete.
  const iconAssetsComplete = existing && (!existing.hasLogo || existing.hasIconAssets === true);
  if (existing && existing.sourceHash === brandSourceHash(src) && iconAssetsComplete) {
    return { regenerated: false, index: existing };
  }
  const index = await materialiseBranding(stateDir, src);
  return { regenerated: true, index };
}
