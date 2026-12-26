/**
 * The default model terminal setup offers with a provider it just connected.
 *
 * A saved default is a choice: routing keeps to it, and it stays put when the catalogue recommends a newer model or the
 * connection refuses this one. Nobody chose a model that is only the provider's recommended one, so when routing would
 * lead with it anyway, setup saves nothing, as connecting an account in the web app does. That holds only for a provider
 * routing prefers by itself: any other would lose the lead as soon as a preferred one is connected, so its default is
 * saved.
 */

import type { PlayerOneConfig } from "../config/config.js";
import { resolvePrimaryModel } from "./provider-model-primary.js";

/** Whether an install with no saved default would already lead with `model` once its provider is connected. */
export async function routingLeadsWithOfferedModel(cfg: PlayerOneConfig, model: string): Promise<boolean> {
  const saved = cfg.agents?.defaults?.model;
  // Saved fallbacks alone would become the whole default.
  if (resolvePrimaryModel(saved)?.trim() || (typeof saved === "object" && saved?.fallbacks?.length)) {
    return false;
  }
  const slash = model.indexOf("/");
  const provider = model.slice(0, slash);
  const { curatedRowsForProvider } = await import("../catalog/curated-models.js");
  if (!curatedRowsForProvider(provider).some((row) => row.recommended === true && row.id === model.slice(slash + 1))) {
    return false;
  }
  const [{ defaultLeadsWithProvider }, { readRoutingTable }] = await Promise.all([
    import("../agents/routing/router.js"),
    import("../agents/routing/store.js"),
  ]);
  return !readRoutingTable().default && defaultLeadsWithProvider(cfg, provider);
}
