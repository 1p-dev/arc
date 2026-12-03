import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { modelKey } from "../agents/model-key.js";
import { normalizeProviderId } from "../agents/model-selection.js";
import {
  listRouterImageGenerationCapabilities,
  type RouterImageGenerationFact,
} from "../agents/providers/router-media-models.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import {
  kindAccountFacts,
  productionKindSources,
  type KindSources,
  withHandWrittenRows,
} from "../agents/routing/kind-sources.js";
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
 * switch as well, which it never was), the model ignore, and the account: the
 * place its account holds for making images (`kindAccountFacts`), stored once
 * when the account was added and by the 4.0.29 upgrade for the keys already
 * connected. A key added beside the ChatGPT sign-in is kept out of the kind,
 * and stays out if the sign-in goes; only the operator moves it. A model the
 * operator allowed is used automatically whatever its account's place.
 */

export type ImageKindDeps = {
  sources?: KindSources;
  authStore?: AuthProfileStore;
  /** Whether an adapter can be called now, and why not. Absent: asked of the provider access seam (access.ts). */
  accessOf?: (provider: ImageGenerationProvider) => { ok: true } | { ok: false; reason: string };
};

type BuiltImageRow = {
  provider: ImageGenerationProvider;
  model: string;
  leading: boolean;
  tier: number;
};

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders router image-generation facts inside the image-generation row builder:
 * one leading row per represented canonical upstream family on each router
 * (preferring the catalogue's leading image model for that upstream, then
 * catalogue order, then exact canonical spelling), with remaining rows offered.
 * Router accounts backed by a sign-in (plan) share tier 0 with direct sign-in
 * adapters; API-key router accounts sit in tier 1 with direct API-key adapters.
 */
function orderRouterImageGenerationRows(cfg: PlayerOneConfig, curatedProviders: ReadonlySet<string>): BuiltImageRow[] {
  const byRouterAndUpstream = new Map<
    string,
    { adapter: ImageGenerationProvider; upstreams: Map<string, RouterImageGenerationFact[]> }
  >();
  for (const fact of listRouterImageGenerationCapabilities()) {
    const provider = normalizeProviderId(fact.provider) ?? fact.provider;
    if (curatedProviders.has(provider)) {
      continue;
    }
    const adapter = getImageGenerationProvider(provider, cfg);
    if (!adapter) {
      continue;
    }
    let routerEntry = byRouterAndUpstream.get(adapter.id);
    if (!routerEntry) {
      routerEntry = { adapter, upstreams: new Map() };
      byRouterAndUpstream.set(adapter.id, routerEntry);
    }
    let group = routerEntry.upstreams.get(fact.canonicalProvider);
    if (!group) {
      group = [];
      routerEntry.upstreams.set(fact.canonicalProvider, group);
    }
    group.push(fact);
  }

  const leadingByCanonical = new Map(
    curatedImageGenerationChain().map((ref) => [ref.slice(0, ref.indexOf("/")), ref.slice(ref.indexOf("/") + 1)]),
  );
  const out: BuiltImageRow[] = [];
  for (const providerId of [...byRouterAndUpstream.keys()].toSorted(compareText)) {
    const { adapter, upstreams } = byRouterAndUpstream.get(providerId)!;
    for (const canonicalProvider of [...upstreams.keys()].toSorted(compareText)) {
      const preferredId = leadingByCanonical.get(canonicalProvider);
      const curatedIds = curatedImageModelIdsForProvider(canonicalProvider);
      const curatedIndexOf = (id: string) => {
        const index = curatedIds.indexOf(id);
        return index >= 0 ? index : Number.MAX_SAFE_INTEGER;
      };
      const ordered = [...upstreams.get(canonicalProvider)!].toSorted((a, b) => {
        const aPreferred = preferredId !== undefined && a.canonicalModelId === preferredId ? 0 : 1;
        const bPreferred = preferredId !== undefined && b.canonicalModelId === preferredId ? 0 : 1;
        if (aPreferred !== bPreferred) {
          return aPreferred - bPreferred;
        }
        const indexDiff = curatedIndexOf(a.canonicalModelId) - curatedIndexOf(b.canonicalModelId);
        if (indexDiff !== 0) {
          return indexDiff;
        }
        const aExact = a.model.trim().toLowerCase() === a.canonicalModelId.trim().toLowerCase() ? 0 : 1;
        const bExact = b.model.trim().toLowerCase() === b.canonicalModelId.trim().toLowerCase() ? 0 : 1;
        if (aExact !== bExact) {
          return aExact - bExact;
        }
        return compareText(a.model.toLowerCase(), b.model.toLowerCase());
      });
      ordered.forEach((fact, index) => {
        out.push({
          provider: adapter,
          model: fact.model,
          leading: index === 0,
          tier: fact.signIn ? 0 : 1,
        });
      });
    }
  }
  return out;
}

function leadingRows(cfg: PlayerOneConfig): BuiltImageRow[] {
  const registered = listImageGenerationProviders(cfg);
  const byId = new Map(registered.map((provider) => [provider.id, provider] as const));
  const rows: BuiltImageRow[] = [];
  const seen = new Set<string>();
  // Catalogue order first, each provider with the row the catalogue leads it with.
  for (const ref of curatedImageGenerationChain()) {
    const slash = ref.indexOf("/");
    const provider = byId.get(normalizeProviderId(ref.slice(0, slash)) ?? ref.slice(0, slash));
    if (!provider || seen.has(provider.id)) {
      continue;
    }
    seen.add(provider.id);
    const tier = provider.auth === "sign-in" ? 0 : 1;
    const leading = ref.slice(slash + 1);
    rows.push({ provider, model: leading, leading: true, tier });
    for (const other of curatedImageModelIdsForProvider(provider.id)) {
      if (other !== leading) {
        rows.push({ provider, model: other, leading: false, tier });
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
      rows.push({ provider, model, leading: true, tier: provider.auth === "sign-in" ? 0 : 1 });
    }
  }
  rows.push(...orderRouterImageGenerationRows(cfg, seen));
  return rows;
}

export function imageGenerationKindOrder(
  params: { cfg: PlayerOneConfig; agentDir?: string } & ImageKindDeps,
): KindOrder {
  const { cfg } = params;
  const sources = params.sources ?? productionKindSources("image-generation");
  const stored = sources.stored();
  const ignored = sources.ignored();
  const built = leadingRows(cfg);
  const registeredById = new Map(built.map(({ provider }) => [provider.id, provider] as const));
  const catalogue: KindRow[] = built.map(({ provider, model, leading, tier }) => ({
    key: modelKey(provider.id, model),
    provider: provider.id,
    tier,
    ...(leading ? {} : { offeredOnly: true }),
  }));
  // A row the operator wrote by hand for a provider that has an adapter (a custom OpenAI-compatible connection, a model the catalogue does not list) is a row.
  const rows = withHandWrittenRows(
    catalogue,
    stored,
    (provider) =>
      (registeredById.get(normalizeProviderId(provider) ?? provider) ?? getImageGenerationProvider(provider, cfg))?.id,
  );

  const adapters = new Map<string, ImageGenerationProvider>();
  for (const { provider } of built) {
    adapters.set(provider.id, provider);
  }
  const adapterOf = (provider: string) => adapters.get(provider) ?? getImageGenerationProvider(provider, cfg);
  const accessOf =
    params.accessOf ??
    ((provider: ImageGenerationProvider) =>
      imageGenerationProviderAccess({ provider, cfg, agentDir: params.agentDir, authStore: params.authStore }));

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
      ...kindAccountFacts({
        kind: "image-generation",
        authStore: params.authStore,
        agentDir: params.agentDir,
      }),
    },
  });
}
