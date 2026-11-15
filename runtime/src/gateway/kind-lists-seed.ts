import { normalizeProviderId } from "../agents/model-selection.js";
import type { ListedKind } from "../agents/routing/kind-resolver.js";
import { readKindLists, readKindSeed, setModelSwitch, writeKindLists, writeKindSeed } from "../agents/routing/store.js";
import { curatedDispatchModelId, curatedKindDispatchId } from "../catalog/curated-models.js";
import type { PlayerOneConfig } from "../config/config.js";
import { resolveAgentModelFallbackValues, resolveAgentModelPrimaryValue } from "../config/model-input.js";
import { retiredMemorySearchPickOf } from "../config/retired-memory-search-keys.js";
import {
  RETIRED_ONE_PICK_KEY_PATHS,
  type RetiredOnePicks,
  retiredOnePicksOf,
} from "../config/retired-one-pick-keys.js";
import type { AgentModelConfig } from "../config/types.agents-shared.js";
import { getImageGenerationProvider } from "../image-generation/provider-registry.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { defaultAudioModelFor, defaultImageModelFor, defaultVideoModelFor } from "../media-understanding/defaults.js";
import { normalizeMediaProviderId } from "../media-understanding/provider-id.js";
import { buildMediaUnderstandingRegistry } from "../media-understanding/provider-registry.js";
import { resolveModelEntries } from "../media-understanding/resolve.js";
import { defaultEmbeddingModelFor, embeddingAdapter, embeddingModelToSend } from "../embeddings/catalogue.js";
import { normalizeSpeechProviderId } from "../tts/provider-registry.js";
import { readTtsPrefsProvider, resolveTtsConfig, resolveTtsPrefsPath } from "../tts/tts.js";
import type { ReaddFeature, RetiredSetting } from "./provider-readd-check.js";

/**
 * The old one-pick settings, read into the kinds' two lists (routable model
 * lists plan, phases 4 and 5). An instance that chose a decision model
 * (`agents.defaults.judgementModel`), a search provider
 * (`tools.web.search.provider`), image generation models
 * (`agents.defaults.imageGenerationModel`), image description models
 * (`agents.defaults.imageModel` and the provider entries of
 * `tools.media.image.models`), video description models
 * (`tools.media.video.models`), transcribers (`tools.media.audio.models`) or a speech
 * provider (`messages.tts.provider`, and the preferences file `/tts provider` wrote),
 * or a PDF model (`agents.defaults.pdfModel`, and the image models the PDF tool
 * fell back to) keeps each pick as the first rows of the kind's routable list, in the order
 * the old setting held them, ahead of anything already placed; the rows nobody
 * placed stay in their default order behind it. The seed runs at every boot
 * and carries a value once per setting: the routing store remembers which value
 * each carried, so a pick the operator has since moved is not put back first,
 * and a value an older writer (the setup wizard) stored later is carried at the
 * next boot.
 *
 * The sweep (phase 8) retired the decision model and the PDF model
 * (config/retired-one-pick-keys.ts): the boot's legacy migration removes them
 * from `1p.json`, so the seed reads them from the config as stored, before that
 * runs, and carries the value then. The other settings stay in the config, each
 * for the reason that module gives; the seed reads them from the loaded config.
 * The command-line entries of `tools.media.*`, and its provider entries that
 * carry settings, are not picks and stay where they are, read first as they
 * always were.
 *
 * A carried pick is no loss, so the re-add notice never names it: its row is
 * the kind's first, and the re-add check names it as a saved choice only when
 * its provider cannot serve (roll 46: the notice said four carried picks "lost
 * their provider" while each was connected).
 */

const log = createSubsystemLogger("gateway/kind-lists-seed");

type Pick = {
  /** The old value as a string, which the marker compares: a later boot with the same value carries nothing. */
  value: string;
  /** The rows the pick is, as the kind's lists spell them, first row first. */
  keys: string[];
};

type PickSource = {
  kind: ListedKind;
  /** The config path of the old setting, as the re-add notice names it. */
  setting: string;
  /** The feature the re-add notice files it under, when that is not the kind's own name. */
  feature?: ReaddFeature;
  /** What the marker is kept under: the kind, or the kind and the setting when two settings feed one list. */
  marker?: string;
  /** `retired`: what the retired settings held in the config as stored (`retiredPicksOf`). */
  read: (cfg: PlayerOneConfig, retired: RetiredPicks) => Pick | undefined;
};

/** What the retired settings held, read from the config as stored: the one-pick settings and memory search's model. */
type RetiredPicks = RetiredOnePicks & { embedding?: { provider: string; model: string } };

function retiredPicksOf(stored: unknown): RetiredPicks {
  const embedding = retiredMemorySearchPickOf(stored);
  return { ...retiredOnePicksOf(stored), ...(embedding ? { embedding } : {}) };
}

/** The setting the embeddings pick came from, retired with the per-agent memory index (2026-11-15). */
const EMBEDDING_PICK_SETTING = "agents.defaults.memorySearch.provider and agents.defaults.memorySearch.model";

/** `provider/model` as a row key, the provider as the kinds spell it and a superseded model as its successor. */
function modelKeyOf(
  raw: string,
  dispatch: (provider: string, model: string) => string,
  canonical: (provider: string) => string | undefined,
): string | undefined {
  const pick = raw.trim();
  const slash = pick.indexOf("/");
  if (slash <= 0 || slash >= pick.length - 1) {
    return undefined;
  }
  // The provider as the kind's rows spell it (an alias such as `chatgpt` is the row of `openai-codex`).
  const provider = canonical(pick.slice(0, slash));
  return provider ? `${provider}/${dispatch(provider, pick.slice(slash + 1).trim())}` : undefined;
}

/** A model setting that holds a primary and fallbacks (`AgentModelConfig`). */
function modelList(
  value: AgentModelConfig | undefined,
  dispatch: (provider: string, model: string) => string,
  canonical: (provider: string) => string | undefined,
): Pick | undefined {
  const refs = [resolveAgentModelPrimaryValue(value), ...resolveAgentModelFallbackValues(value)]
    .map((ref) => ref?.trim())
    .filter((ref): ref is string => Boolean(ref));
  const keys = refs.flatMap((ref) => modelKeyOf(ref, dispatch, canonical) ?? []);
  return keys.length > 0 ? { value: refs.join("|"), keys } : undefined;
}

/** The provider entries of a media capability's model list, and the shared list's that name the capability. */
function mediaProviderEntries(
  cfg: PlayerOneConfig,
  capability: "image" | "audio" | "video",
  keyOf: (provider: string, model: string | undefined) => string | undefined,
): Pick | undefined {
  // The entries the old reader used: the capability's own, and the shared ones that serve it (a shared entry with no
  // `capabilities` serves what its provider's adapter does).
  const entries = resolveModelEntries({
    cfg,
    capability,
    config: cfg.tools?.media?.[capability],
    providerRegistry: buildMediaUnderstandingRegistry(),
  });
  const picked = entries.flatMap((entry) => {
    const provider = entry.provider?.trim();
    // An entry with settings of its own stays in the config and runs first on the media runner
    // (media-understanding/resolve.ts `isPickEntry`); its provider and model are a row all the same, so the
    // recording chain, which has no settings to carry, finds it.
    if (!provider || (entry.type ?? (entry.command ? "cli" : "provider")) !== "provider") {
      return [];
    }
    const key = keyOf(normalizeMediaProviderId(provider), entry.model?.trim() || undefined);
    return key ? [{ key, value: `${provider}/${entry.model?.trim() ?? ""}` }] : [];
  });
  return picked.length > 0
    ? { value: picked.map((entry) => entry.value).join("|"), keys: picked.map((entry) => entry.key) }
    : undefined;
}

const PICKS: readonly PickSource[] = [
  {
    kind: "judgement",
    setting: "agents.defaults.judgementModel",
    read: (_cfg, retired) => {
      const pick = retired.judgementModel?.trim();
      const slash = pick?.indexOf("/") ?? -1;
      // A superseded id runs as its successor, as the judge always read it.
      return pick && slash > 0 && slash < pick.length - 1
        ? {
            value: pick,
            keys: [`${pick.slice(0, slash)}/${curatedDispatchModelId(pick.slice(0, slash), pick.slice(slash + 1))}`],
          }
        : undefined;
    },
  },
  {
    kind: "web-search",
    setting: "tools.web.search.provider",
    read: (cfg) => {
      const pick = cfg.tools?.web?.search?.provider?.trim();
      return pick ? { value: pick, keys: [pick.toLowerCase()] } : undefined;
    },
  },
  {
    kind: "image-generation",
    setting: "agents.defaults.imageGenerationModel",
    read: (cfg) =>
      modelList(
        cfg.agents?.defaults?.imageGenerationModel,
        curatedDispatchModelId,
        (provider) => getImageGenerationProvider(provider, cfg)?.id ?? normalizeProviderId(provider),
      ),
  },
  // Image description: the model setting first, then the provider entries that decided inbound images before it, so
  // those end up ahead of it.
  {
    kind: "image-description",
    setting: "agents.defaults.imageModel",
    marker: "image-description:agents.defaults.imageModel",
    read: (cfg) => modelList(cfg.agents?.defaults?.imageModel, curatedDispatchModelId, normalizeMediaProviderId),
  },
  {
    kind: "image-description",
    setting: "tools.media.image.models",
    marker: "image-description:tools.media.image.models",
    read: (cfg) =>
      mediaProviderEntries(cfg, "image", (provider, model) =>
        model
          ? `${provider}/${curatedDispatchModelId(provider, model)}`
          : undefinedUnlessDefault(provider, defaultImageModelFor),
      ),
  },
  // Reading PDFs (4.0.29): the tool read a PDF with `agents.defaults.pdfModel`, and with the image models the operator
  // chose when it named none, so the image setting goes in first and the PDF setting ends up ahead of it.
  {
    kind: "pdf-reading",
    setting: "agents.defaults.imageModel",
    feature: "image-description",
    marker: "pdf-reading:agents.defaults.imageModel",
    read: (cfg) => modelList(cfg.agents?.defaults?.imageModel, curatedDispatchModelId, normalizeProviderId),
  },
  {
    kind: "pdf-reading",
    setting: "agents.defaults.pdfModel",
    feature: "image-description",
    marker: "pdf-reading:agents.defaults.pdfModel",
    read: (_cfg, retired) => modelList(retired.pdfModel, curatedDispatchModelId, normalizeProviderId),
  },
  {
    kind: "video-description",
    setting: "tools.media.video.models",
    read: (cfg) =>
      mediaProviderEntries(cfg, "video", (provider, model) =>
        model
          ? `${provider}/${curatedDispatchModelId(provider, model)}`
          : undefinedUnlessDefault(provider, defaultVideoModelFor),
      ),
  },
  {
    kind: "transcription",
    setting: "tools.media.audio.models",
    read: (cfg) =>
      mediaProviderEntries(cfg, "audio", (provider, model) =>
        model
          ? `${provider}/${curatedKindDispatchId("transcription", provider, model)}`
          : undefinedUnlessDefault(provider, defaultAudioModelFor),
      ),
  },
  // Spoken replies, narration and `audio_say` (phase 6): a row is a speech provider. The provider named in
  // `messages.tts.provider` first, then the one `/tts provider` kept in the preferences file, which won over it, so it
  // ends up ahead.
  {
    kind: "spoken-replies",
    setting: "messages.tts.provider",
    feature: "speech",
    marker: "spoken-replies:messages.tts.provider",
    read: (cfg) => {
      const provider = normalizeSpeechProviderId(cfg.messages?.tts?.provider);
      return provider ? { value: provider, keys: [provider] } : undefined;
    },
  },
  {
    kind: "spoken-replies",
    setting: "the speech provider chosen with /tts provider (the speech preferences file)",
    feature: "speech",
    marker: "spoken-replies:tts-preferences",
    read: (cfg) => {
      const provider = readTtsPrefsProvider(resolveTtsPrefsPath(resolveTtsConfig(cfg)));
      return provider ? { value: provider, keys: [provider] } : undefined;
    },
  },
  // Embeddings (phase 7): the model `agents.defaults.memorySearch.provider` and `.model` named, as a row of the
  // adapter's own name (`gemini`, not `google`), Ollama or a custom connection. The setting was retired with the
  // per-agent memory index (config/retired-memory-search-keys.ts), so it is read from the config as stored, before
  // the legacy migration removes it. A local model file is not carried: local embeddings went with the index.
  {
    kind: "embedding",
    setting: EMBEDDING_PICK_SETTING,
    feature: "embedding",
    read: (_cfg, retired) => {
      const provider = retired.embedding?.provider;
      if (!provider || provider === "local") {
        return undefined;
      }
      const model = retired.embedding?.model ?? "";
      const adapter = embeddingAdapter(provider);
      if (adapter) {
        const named = model.replace(new RegExp(`^(?:${adapter.id}|${adapter.provider}|models)/`, "i"), "");
        const id = named || defaultEmbeddingModelFor(adapter.id);
        return id
          ? { value: `${adapter.id}/${model}`, keys: [`${adapter.id}/${embeddingModelToSend(adapter.id, id)}`] }
          : undefined;
      }
      // Ollama and a custom connection have no catalogue default: the model was always required.
      return model ? { value: `${provider}/${model}`, keys: [`${provider}/${model}`] } : undefined;
    },
  },
];

/** The settings the seed carries into the lists: picks, never losses, whatever an older build's re-add record holds. */
export const KIND_PICK_SETTINGS: ReadonlySet<string> = new Set(PICKS.map((source) => source.setting));

/** An entry that names no model is the provider's catalogue default for the kind, which is the row the adapter used. */
function undefinedUnlessDefault(
  provider: string,
  defaultFor: (provider: string) => string | undefined,
): string | undefined {
  const model = defaultFor(provider);
  return model ? `${provider}/${model}` : undefined;
}

/**
 * The rows each old setting names, by kind, in the order the lists take them: what the seed would carry, and nothing
 * is written. `stored` is the config as stored, where a retired setting still is (default: `cfg` itself).
 */
export function kindPicksFromConfig(
  cfg: PlayerOneConfig,
  stored: unknown = cfg,
): Array<{ kind: ListedKind; setting: string; keys: string[] }> {
  const retired = retiredPicksOf(stored);
  return PICKS.flatMap((source) => {
    const pick = source.read(cfg, retired);
    return pick ? [{ kind: source.kind, setting: source.setting, keys: [...new Set(pick.keys)] }] : [];
  });
}

/**
 * Carry each old pick into its kind's lists once. Returns the settings it
 * carried this boot, each once (none on a later boot), for the log and the
 * tests: they are no loss, so the re-add check never hears of them. Never
 * throws: a diagnostic must not cost a boot, and a pick not carried is carried
 * at the next one. `stored` is the config as stored, before the legacy
 * migration removes a retired setting (the boot's snapshot `resolved`); a
 * retired setting is read only from it.
 */
export async function seedKindListsFromConfig(cfg: PlayerOneConfig, stored: unknown = cfg): Promise<RetiredSetting[]> {
  const carried: RetiredSetting[] = [];
  const retired = retiredPicksOf(stored);
  for (const source of PICKS) {
    const marker = source.marker ?? source.kind;
    try {
      const pick = source.read(cfg, retired);
      if (!pick || readKindSeed(marker) === pick.value) {
        continue;
      }
      const placed = readKindLists(source.kind);
      const keys = [...new Set(pick.keys)];
      await writeKindLists(source.kind, {
        routable: [...keys, ...placed.routable.filter((other) => !keys.includes(other))],
        notRoutable: placed.notRoutable.filter((other) => !keys.includes(other)),
      });
      // A pick the operator named is theirs for that model: for the two kinds a plan account also serves it is an
      // allowed model, so it stays automatic although its key is kept out (a row is exempt by its switch, not its order).
      if (source.kind === "image-generation" || source.kind === "image-description" || source.kind === "pdf-reading") {
        for (const key of keys) {
          setModelSwitch(source.kind, key, "always");
        }
      }
      writeKindSeed(marker, pick.value);
      if (!carried.some((seen) => seen.setting === source.setting)) {
        carried.push({ purpose: source.feature ?? (source.kind as ReaddFeature), setting: source.setting });
      }
      log.info(`evt=kind_pick_carried kind=${source.kind}`);
    } catch (err) {
      log.warn(`evt=kind_pick_carry_failed kind=${source.kind} error=${formatErrorMessage(err)}`);
    }
  }
  return carried;
}

/**
 * Whether a retired setting's value (phase 8: `agents.defaults.judgementModel`,
 * `agents.defaults.pdfModel`; and the embedding model of the retired
 * `agents.defaults.memorySearch`) is still to be carried: the config as stored
 * holds one whose kind's marker does not record it, because this boot's seed
 * failed to write it. The legacy migration removes the setting from the config,
 * after which nothing remembers its value, so the boot holds the migration's
 * write while this is true and the next boot carries it. True when the routing
 * store cannot be read.
 */
export function retiredPicksAwaitingCarry(cfg: PlayerOneConfig, stored: unknown): boolean {
  const retired = retiredPicksOf(stored);
  try {
    return PICKS.some((source) => {
      if (!RETIRED_ONE_PICK_KEY_PATHS.includes(source.setting) && source.setting !== EMBEDDING_PICK_SETTING) {
        return false;
      }
      const pick = source.read(cfg, retired);
      return pick !== undefined && readKindSeed(source.marker ?? source.kind) !== pick.value;
    });
  } catch {
    return true;
  }
}
