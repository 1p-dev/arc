import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { modelKey } from "../agents/model-key.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { productionKindSources, splitKindKey, type KindSources } from "../agents/routing/kind-sources.js";
import { keyKeptOutOfKind } from "../canon/model-routability.js";
import { curatedImageGenerationChain, curatedImageModelIdsForProvider } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { imageGenerationProviderAccess } from "./access.js";
import { getImageGenerationProvider, listImageGenerationProviders } from "./provider-registry.js";
import type { ImageGenerationProvider } from "./types.js";

/**
 * Image generation's two lists, read by the kind resolver (routable model
 * lists plan, phase 5). A row is a model on an image adapter, `provider/model`.
 * This is the one order for the `image_generate` tool, the runtime's walk and
 * the Image Models page: the chat model decides nothing here.
 *
 * The default order is each provider's leading image row (the catalogue's
 * flagship, in the catalogue index's order), then the operator's provider order
 * inside a tier. A sign-in adapter (the ChatGPT plan's Codex images) is the
 * first tier: an API key never stands in for a plan that serves the kind. A
 * provider's other image rows are offered, in the lower list, until the
 * operator moves one up.
 *
 * The three levels are asked here, once, for every caller: the provider's
 * switch and connection (the seam's reason; a sign-in adapter is asked for its
 * switch as well, which it never was), the model ignore, and the account. An
 * adapter on a provider's connection runs on an API key, and a key is routable
 * only where no plan account also serves the kind (canon `keyKeptOutOfKind`):
 * while a sign-in adapter can be called, every key row is in the lower list,
 * whatever place the key holds for chat. A row the operator placed in the
 * routable list is theirs, for that model alone.
 */

export type ImageKindDeps = {
  sources?: KindSources;
  authStore?: AuthProfileStore;
  /** Whether an adapter can be called now, and why not. Absent: asked of the provider access seam (access.ts). */
  accessOf?: (provider: ImageGenerationProvider) => { ok: true } | { ok: false; reason: string };
};

function leadingRows(
  cfg: PlayerOneConfig,
): Array<{ provider: ImageGenerationProvider; model: string; leading: boolean }> {
  const registered = listImageGenerationProviders(cfg);
  const byId = new Map(registered.map((provider) => [provider.id, provider] as const));
  const rows: Array<{ provider: ImageGenerationProvider; model: string; leading: boolean }> = [];
  const seen = new Set<string>();
  // Catalogue order first, each provider with the row the catalogue leads it with.
  for (const ref of curatedImageGenerationChain()) {
    const slash = ref.indexOf("/");
    const provider = byId.get(normalizeProviderId(ref.slice(0, slash)) ?? ref.slice(0, slash));
    if (!provider || seen.has(provider.id)) {
      continue;
    }
    seen.add(provider.id);
    const leading = ref.slice(slash + 1);
    rows.push({ provider, model: leading, leading: true });
    for (const other of curatedImageModelIdsForProvider(provider.id)) {
      if (other !== leading) {
        rows.push({ provider, model: other, leading: false });
      }
    }
  }
  // Then any adapter the catalogue does not describe (fal, the test harness): its own default is the one row it has.
  for (const provider of registered) {
    if (seen.has(provider.id)) {
      continue;
    }
    seen.add(provider.id);
    const model = provider.defaultModel?.trim();
    if (model) {
      rows.push({ provider, model, leading: true });
    }
  }
  return rows;
}

export function imageGenerationKindOrder(
  params: { cfg: PlayerOneConfig; agentDir?: string } & ImageKindDeps,
): KindOrder {
  const { cfg } = params;
  const sources = params.sources ?? productionKindSources("image-generation");
  const stored = sources.stored();
  const ignored = sources.ignored();
  // Only a row the operator ALLOWED is exempt from the key rule: ordering a row is not a switch.
  const placedUp = new Set(stored.allowed ?? []);
  const built = leadingRows(cfg);
  const registeredById = new Map(built.map(({ provider }) => [provider.id, provider] as const));
  const rows: KindRow[] = built.map(({ provider, model, leading }) => ({
    key: modelKey(provider.id, model),
    provider: provider.id,
    tier: provider.auth === "sign-in" ? 0 : 1,
    ...(leading ? {} : { offeredOnly: true }),
  }));
  // A row the operator wrote by hand for a provider that has an adapter (a custom OpenAI-compatible connection, a model the catalogue does not list) is a row.
  const known = new Set(rows.map((row) => row.key));
  for (const key of [...stored.routable, ...stored.notRoutable]) {
    const parts = splitKindKey(key);
    const adapter = parts
      ? (registeredById.get(normalizeProviderId(parts.provider) ?? parts.provider) ??
        getImageGenerationProvider(parts.provider, cfg))
      : undefined;
    if (parts && adapter && !known.has(key)) {
      known.add(key);
      rows.push({ key, provider: adapter.id, tier: 9, offeredOnly: true });
    }
  }

  const adapters = new Map<string, ImageGenerationProvider>();
  for (const { provider } of built) {
    adapters.set(provider.id, provider);
  }
  const adapterOf = (provider: string) => adapters.get(provider) ?? getImageGenerationProvider(provider, cfg);
  const accessOf =
    params.accessOf ??
    ((provider: ImageGenerationProvider) =>
      imageGenerationProviderAccess({ provider, cfg, agentDir: params.agentDir, authStore: params.authStore }));
  // A plan account serves this kind when a sign-in adapter can be called now.
  const planServes = [...adapters.values()].some((adapter) => adapter.auth === "sign-in" && accessOf(adapter).ok);

  return resolveKindOrder({
    kind: "image-generation",
    rows,
    stored,
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => {
        const adapter = adapterOf(row.provider);
        if (!adapter) {
          return "not-connected";
        }
        const access = accessOf(adapter);
        return access.ok ? undefined : access.reason;
      },
      ignored: (row) => ignored.has(row.key),
      accountReason: (row) =>
        keyKeptOutOfKind({
          // An adapter on the provider's connection runs on an API key, whatever else the provider holds (the seam hands out keys only).
          paidPerUse: (adapterOf(row.provider)?.auth ?? "connection") === "connection",
          planServesKind: planServes,
          placedByOperator: placedUp.has(row.key),
        }),
    },
  });
}
