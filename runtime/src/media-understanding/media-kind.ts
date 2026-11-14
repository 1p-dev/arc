import { resolvePlayerOneCodingAgentDir } from "../agents/agent-paths.js";
import type { AuthProfileStore } from "../agents/auth-profiles.js";
import {
  providerHasPlanAccount,
  providerHoldsOnlyApiKeys,
  providerRoutability,
} from "../agents/auth-profiles/routability.js";
import { ensureAuthProfileStore } from "../agents/auth-profiles/store.js";
import { hasStaticProviderAuth } from "../agents/model-auth.js";
import { modelKey } from "../agents/model-key.js";
import { isProviderSwitchedOff, providerAccessStatus } from "../agents/providers/provider-access.js";
import { resolveKindOrder, type KindOrder, type KindRow } from "../agents/routing/kind-resolver.js";
import { productionKindSources, splitKindKey, type KindSources } from "../agents/routing/kind-sources.js";
import { keyKeptOutOfKind } from "../canon/model-routability.js";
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
 * - Image description runs on chat's own dispatch, so a sign-in serves it, the
 *   provider's switch applies, and a key is routable only where no plan account
 *   also serves the kind (canon `keyKeptOutOfKind`); a key the operator placed
 *   not routable for chat stays out, and a row the operator placed is theirs,
 *   for that model alone.
 * - Video description and transcription take a key from the provider's
 *   connection, so the provider access seam decides. No plan account serves
 *   them, so no account is kept out: a key is routable.
 */

export type MediaListKind = "image-description" | "video-description" | "transcription";

export type MediaKindDeps = {
  sources?: KindSources;
  registry?: Map<string, MediaUnderstandingProvider>;
  agentDir?: string;
  authStore?: AuthProfileStore;
  /** Providers holding a key the platform supplies (Player One Provider). Transcription's first tier. Absent: none. */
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
      // Player One Provider is the platform's transcriber and holds no operator account; a voice-only provider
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
        if (row.id !== leading) {
          plan.push({ provider, model: row.id, leading: false, tier });
        }
      }
    }
  }
  return plan;
}

export function mediaKindOrder(kind: MediaListKind, params: { cfg: PlayerOneConfig } & MediaKindDeps): KindOrder {
  const { cfg } = params;
  const sources = params.sources ?? productionKindSources(kind);
  const stored = sources.stored();
  const ignored = sources.ignored();
  // Only a row the operator ALLOWED is exempt from the key rule: ordering a row is not a switch.
  const placedUp = new Set(stored.allowed ?? []);
  // Without the config, so no plugin is loaded to answer: the adapters are the bundled ones and the active registry's.
  const registry = params.registry ?? buildMediaUnderstandingRegistry();
  const managed = new Set((params.managedProviders?.() ?? []).map((id) => normalizeMediaProviderId(id)));
  const agentDir = params.agentDir ?? resolvePlayerOneCodingAgentDir();

  const rows: KindRow[] = planRows(kind, registry, managed).map(({ provider, model, leading, tier }) => ({
    key: modelKey(provider, model),
    provider,
    tier,
    ...(leading ? {} : { offeredOnly: true }),
  }));
  // A row the operator wrote by hand for a provider that serves the kind (a model the catalogue does not list) is a row.
  const known = new Set(rows.map((row) => row.key));
  for (const key of [...stored.routable, ...stored.notRoutable]) {
    const parts = splitKindKey(key);
    const provider = parts ? normalizeMediaProviderId(parts.provider) : undefined;
    if (parts && provider && has(getMediaUnderstandingProvider(provider, registry), kind) && !known.has(key)) {
      known.add(key);
      rows.push({ key, provider, tier: 9, offeredOnly: true });
    }
  }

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
  // The platform's own transcriber holds no operator account and is never "not connected".
  const blockOf = (provider: string): string | undefined => (managed.has(provider) ? undefined : kindBlockOf(provider));
  let store: AuthProfileStore | undefined;
  const readStore = () => {
    try {
      return (store ??= params.authStore ?? ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false }));
    } catch {
      // No readable credential store: nothing is kept out, so a read error never strips an instance of its providers.
      return undefined;
    }
  };

  // Image description runs on chat's accounts, so a plan account of any provider that can serve it keeps a key out
  // (canon `keyKeptOutOfKind`), and a key the operator placed not routable for chat stays out as it is for chat.
  let planServes: boolean | undefined;
  const imageDescriptionAccountReason = (row: KindRow) => {
    const accountStore = readStore();
    if (!accountStore) {
      return undefined;
    }
    planServes ??= [...new Set(rows.map((other) => other.provider))].some(
      (provider) => !blockOf(provider) && providerHasPlanAccount({ store: accountStore, provider }),
    );
    const placedByOperator = placedUp.has(row.key);
    const kept = keyKeptOutOfKind({
      paidPerUse: providerHoldsOnlyApiKeys({ store: accountStore, provider: row.provider }),
      planServesKind: planServes,
      placedByOperator,
    });
    if (kept || placedByOperator) {
      return kept;
    }
    const answer = providerRoutability({ store: accountStore, provider: row.provider, kind: "chat" });
    return answer.routable ? undefined : answer.reason;
  };

  return resolveKindOrder({
    kind,
    rows,
    stored,
    facts: {
      providerOrder: sources.providerOrder(),
      providerBlock: (row) => blockOf(row.provider),
      ignored: (row) => ignored.has(row.key),
      accountReason: kind === "image-description" ? imageDescriptionAccountReason : undefined,
    },
  });
}
