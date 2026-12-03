import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import { withAuthProfileStoreReadScope } from "../agents/auth-profiles/store.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import { modelKey } from "../agents/model-key.js";
import { isProviderSwitchedOff, providerAccessStatus } from "../agents/providers/provider-access.js";
import { listRouterMediaCapabilities, type RouterMediaModelFact } from "../agents/providers/router-media-models.js";
import {
  resolveKindOrder,
  type KindOrder,
  type KindRow,
  type KindStoredLists,
} from "../agents/routing/kind-resolver.js";
import {
  kindAccountFacts,
  productionKindSources,
  type KindSources,
  splitKindKey,
  withHandWrittenRows,
} from "../agents/routing/kind-sources.js";
import { isVoiceOnlyProvider } from "../canon/player-one-voice.js";
import {
  curatedDefaultFor,
  curatedKindModels,
  curatedProviderIds,
  curatedRowsForProvider,
  isCuratedChatUnsupported,
} from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { defaultAudioModelFor, defaultImageModelFor, defaultVideoModelFor } from "./defaults.js";
import {
  buildMediaUnderstandingRegistry,
  getMediaUnderstandingProvider,
  normalizeMediaProviderId,
} from "./provider-registry.js";
import { transcribesFiles } from "./transcribes-files.js";
import type { MediaUnderstandingProvider } from "./types.js";

/**
 * The two lists of the three media kinds that choose a model (routable model
 * lists plan, phase 5): image description, video description and
 * transcription (recordings, voice notes and attachments). The kind resolver
 * (agents/routing/kind-resolver.ts) answers each; this builds the rows and the
 * facts it reads, so the pages, the tool and the runner ask the same question.
 *
 * A row is `provider/model`. The default order is each provider's leading row
 * for the kind (the catalogue's marked default), in the operator's provider
 * order and then the catalogue's; a provider's other rows are offered, in the
 * lower list, until the operator moves one up. Transcription puts the
 * platform's included provider first, as it always did.
 *
 * Where the three levels meet, per kind:
 * - Off: image description runs on chat's own dispatch, so a sign-in serves it
 *   and the provider's switch applies; video description and transcription
 *   take a key from the provider's connection, so the provider access seam
 *   decides.
 * - The account: the place it holds for the kind (`kindAccountFacts`), stored
 *   once when it was added and by the 4.0.29 upgrade for the accounts already
 *   connected. A key added beside a plan that describes images is kept out of
 *   describing them, and its place for chat is no answer here. A model the
 *   operator allowed is used automatically whatever its account's place.
 */

export type MediaListKind = "image-description" | "video-description" | "transcription";

export type MediaKindDeps = {
  sources?: KindSources;
  registry?: Map<string, MediaUnderstandingProvider>;
  agentDir?: string;
  authStore?: AuthProfileStore;
  /** Providers holding a key the platform supplies (Player One Voice). Transcription's first tier. Absent: none. */
  managedProviders?: () => readonly string[];
  /** Why a provider cannot serve this kind now, as a value the caller words; undefined when it can. Absent: asked of the stores. */
  blockOf?: (provider: string) => string | undefined;
};

type RowPlan = { provider: string; model: string; leading: boolean; tier: number };

function has(provider: MediaUnderstandingProvider | undefined, kind: MediaListKind): boolean {
  if (!provider) {
    return false;
  }
  return kind === "transcription"
    ? typeof provider.transcribeAudio === "function"
    : kind === "image-description"
      ? typeof provider.describeImage === "function"
      : typeof provider.describeVideo === "function";
}

function imageRowIds(provider: string): string[] {
  // Any dispatchable chat row that takes images can describe one.
  return curatedRowsForProvider(provider)
    .filter((row) => row.api && row.input.includes("image") && !isCuratedChatUnsupported(provider, row.id))
    .map((row) => row.id);
}

function planRows(
  kind: MediaListKind,
  registry: Map<string, MediaUnderstandingProvider>,
  managed: ReadonlySet<string>,
): RowPlan[] {
  const plan: RowPlan[] = [];
  const providers = new Set(curatedProviderIds().map((id) => normalizeMediaProviderId(id)));
  for (const provider of providers) {
    if (!has(getMediaUnderstandingProvider(provider, registry), kind)) {
      continue;
    }
    if (kind === "image-description") {
      const leading = defaultImageModelFor(provider);
      if (!leading) {
        continue;
      }
      plan.push({ provider, model: leading, leading: true, tier: 0 });
      for (const id of imageRowIds(provider).filter((id) => id !== leading)) {
        plan.push({ provider, model: id, leading: false, tier: 0 });
      }
    } else if (kind === "video-description") {
      const leading = defaultVideoModelFor(provider);
      if (leading) {
        plan.push({ provider, model: leading, leading: true, tier: 0 });
      }
    } else {
      // Player One Voice is the platform's transcriber and holds no operator account; a voice-only provider
      // that is not it is not a transcriber here (it serves live calls).
      const isPlatform = managed.has(provider);
      if (isVoiceOnlyProvider(provider) && !isPlatform) {
        continue;
      }
      const tier = isPlatform ? 0 : 1;
      const transcription = curatedDefaultFor(provider, "transcription");
      // A provider that transcribes with a chat model (Google) has only its marked audio row; it is offered, and
      // chosen on purpose, and was never in the default chain.
      const leading = transcription ?? defaultAudioModelFor(provider);
      if (!leading) {
        continue;
      }
      plan.push({ provider, model: leading, leading: transcription !== undefined, tier });
      for (const row of curatedKindModels("transcription", provider)) {
        // A live-call transcriber that cannot take a file is listened with on Live calls, never a row here.
        if (row.id !== leading && transcribesFiles(provider, row.id)) {
          plan.push({ provider, model: row.id, leading: false, tier });
        }
      }
    }
  }
  if (kind === "image-description") {
    plan.push(...orderRouterImageRows(providers, registry));
  }
  return plan;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Orders router image-description facts inside the image-description row builder:
 * one leading row per represented canonical upstream family on each router
 * (preferring that upstream's image-description default, then catalogue order,
 * then exact canonical spelling), with remaining rows offered.
 */
function orderRouterImageRows(
  curatedProviders: ReadonlySet<string>,
  registry: Map<string, MediaUnderstandingProvider>,
): RowPlan[] {
  const byRouterAndUpstream = new Map<string, Map<string, RouterMediaModelFact[]>>();
  for (const fact of listRouterMediaCapabilities("image-description")) {
    const provider = normalizeMediaProviderId(fact.provider);
    if (
      curatedProviders.has(provider) ||
      !has(getMediaUnderstandingProvider(provider, registry), "image-description")
    ) {
      continue;
    }
    let upstreams = byRouterAndUpstream.get(provider);
    if (!upstreams) {
      upstreams = new Map();
      byRouterAndUpstream.set(provider, upstreams);
    }
    let group = upstreams.get(fact.canonicalProvider);
    if (!group) {
      group = [];
      upstreams.set(fact.canonicalProvider, group);
    }
    group.push(fact);
  }

  const out: RowPlan[] = [];
  for (const provider of [...byRouterAndUpstream.keys()].toSorted(compareText)) {
    const upstreams = byRouterAndUpstream.get(provider)!;
    for (const canonicalProvider of [...upstreams.keys()].toSorted(compareText)) {
      const preferredId = defaultImageModelFor(canonicalProvider);
      const curatedIds = curatedRowsForProvider(canonicalProvider).map((row) => row.id);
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
        out.push({ provider, model: fact.model, leading: index === 0, tier: 0 });
      });
    }
  }
  return out;
}

/** The stored transcription keys a hand-written row may come from: none that names a live-call transcriber only. */
function storedFileRows(stored: KindStoredLists): KindStoredLists {
  const files = (keys: readonly string[] | undefined) =>
    keys?.filter((key) => {
      const parts = splitKindKey(key);
      return !parts || transcribesFiles(normalizeMediaProviderId(parts.provider), parts.model);
    });
  return {
    routable: files(stored.routable) ?? [],
    notRoutable: files(stored.notRoutable) ?? [],
    ...(stored.allowed ? { allowed: files(stored.allowed) } : {}),
    ...(stored.off ? { off: files(stored.off) } : {}),
  };
}

export function mediaKindOrder(kind: MediaListKind, params: { cfg: PlayerOneConfig } & MediaKindDeps): KindOrder {
  return withAuthProfileStoreReadScope(() => {
    const { cfg } = params;
    const sources = params.sources ?? productionKindSources(kind);
    const stored = sources.stored();
    const ignored = sources.ignored();
    // Without the config, so no plugin is loaded to answer: the adapters are the bundled ones and the active registry's.
    const registry = params.registry ?? buildMediaUnderstandingRegistry();
    const managed = new Set((params.managedProviders?.() ?? []).map((id) => normalizeMediaProviderId(id)));
    const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();

    const catalogue: KindRow[] = planRows(kind, registry, managed).map(({ provider, model, leading, tier }) => ({
      key: modelKey(provider, model),
      provider,
      tier,
      ...(leading ? {} : { offeredOnly: true }),
    }));
    // A row the operator wrote by hand for a provider that serves the kind (a model the catalogue does not list) is a row.
    // A stored live-call transcriber that cannot take a file stays out too, so no stored place puts it back.
    const rows = withHandWrittenRows(
      catalogue,
      kind === "transcription" ? storedFileRows(stored) : stored,
      (written) => {
        const provider = normalizeMediaProviderId(written);
        return provider && has(getMediaUnderstandingProvider(provider, registry), kind) ? provider : undefined;
      },
    );

    const kindBlockOf =
      params.blockOf ??
      ((provider: string): string | undefined => {
        if (kind === "image-description") {
          // Chat's own dispatch: a sign-in serves it, and the provider's switch holds.
          if (isProviderSwitchedOff(provider)) {
            return "switched-off";
          }
          return hasStaticProviderAuth({ provider, cfg, agentDir }) ? undefined : "not-connected";
        }
        const status = providerAccessStatus({ provider, cfg, agentDir });
        return status.ok ? undefined : status.reason;
      });
    // Call-local memo: evaluate each provider once for this resolution, never across calls or agents.
    const blockCache = new Map<string, string | undefined>();
    // The platform's own transcriber holds no operator account and is never "not connected".
    const blockOf = (provider: string): string | undefined => {
      if (managed.has(provider)) {
        return undefined;
      }
      if (blockCache.has(provider)) {
        return blockCache.get(provider);
      }
      const verdict = kindBlockOf(provider);
      blockCache.set(provider, verdict);
      return verdict;
    };
    return resolveKindOrder({
      kind,
      rows,
      stored,
      facts: {
        providerOrder: sources.providerOrder(),
        providerBlock: (row) => blockOf(row.provider),
        ignored: (row) => ignored.has(row.key),
        ...kindAccountFacts({ kind, authStore: params.authStore, agentDir }),
      },
    });
  });
}
