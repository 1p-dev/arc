/**
 * `models.purposes`, the admin model pages' one read: rows per purpose from the
 * catalogue in hand, the catalogue's default, whether each provider is usable
 * for the purpose and why not, and the saved choice as the runtime reads it.
 * Behaviour runs on the fixture catalogue with fake providers and accounts; the
 * last block checks the production wiring against the real catalogue by role.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  fixtureModel,
  fixtureRemoved,
  fixtureSuperseded,
  installFixtureCatalogue,
  realCatalogue,
} from "../../../test/helpers/models.js";
import { accountKindForCredential } from "../../agents/account-plan-predicate.js";
import { clearRuntimeAuthProfileStoreSnapshots, saveAuthProfileStore } from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { closeProvidersStore, setProvidersDbPathForTests } from "../../agents/providers/store.js";
import { type KindFacts, type ListedKind, resolveKindOrder } from "../../agents/routing/kind-resolver.js";
import { writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests, writeKindOrder } from "../../agents/routing/store.js";
import { holdRunTurnOrigin } from "../../agents/turn-origin.js";
import {
  speaksOnLiveCalls,
  VOICE_CALL_PROVIDERS,
  VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE,
} from "../../canon/voice-speech-models.js";
import { curatedJudgementOptInRefs, curatedRowsForProvider } from "../../catalog/curated-models.js";
import {
  clearConfigCache,
  clearRuntimeConfigSnapshot,
  type PlayerOneConfig,
  setRuntimeConfigSnapshot,
} from "../../config/config.js";
import { BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS } from "../../media-understanding/bundled-providers.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import type { PluginWebSearchProviderEntry } from "../../plugins/types.js";
import { withStateDirEnv } from "../../test-helpers/state-dir-env.js";
import { voiceTunnelSlot } from "../../voice/tunnel-slot.js";
import { kindPicksFromConfig } from "../kind-lists-seed.js";
import { READ_SCOPE, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { coreGatewayHandlers } from "../server-methods.js";
import {
  clearModelPurposesCacheForTests,
  MODEL_PURPOSES,
  type ModelPurposesDeps,
  type ModelPurposesPayload,
  modelPurposesHandlers,
  modelPurposesPayload,
  type PurposeProvider,
  voiceProvidersFor,
} from "./model-purposes.js";

// The fixture's providers, by the part each plays here.
const IMAGE = "player-one-fixture-l2"; // two image rows, one marked for image description
const API = "player-one-fixture-api"; // image rows, a superseded id and a removed id
const KINDS = "player-one-fixture-l6"; // a speech, transcription, realtime and embedding block
const SEARCH = "player-one-fixture-l3"; // a row marked for web search
const JUDGE = "player-one-fixture-media"; // a judgement row

function mediaProvider(id: string, can: Array<"image" | "audio">): MediaUnderstandingProvider {
  return {
    id,
    ...(can.includes("image") ? { describeImage: async () => ({ text: "" }) } : {}),
    ...(can.includes("audio") ? { transcribeAudio: async () => ({ text: "" }) } : {}),
  } as unknown as MediaUnderstandingProvider;
}

/** A search provider on `connection`'s connection, or a keyless one with none. */
function searchPlugin(id: string, pluginId: string, connection?: string): PluginWebSearchProviderEntry {
  return {
    id,
    pluginId,
    label: `Search ${id}`,
    ...(connection ? { connection } : {}),
  } as unknown as PluginWebSearchProviderEntry;
}

type StoredLists = { routable: string[]; notRoutable: string[]; off?: string[] };

function deps(
  overrides: Partial<ModelPurposesDeps> & {
    cfg?: PlayerOneConfig;
    connected?: string[];
    /** What the operator placed in each kind's lists. A media kind without an entry holds what the old one-pick settings in `cfg` name. */
    placed?: Partial<Record<ListedKind, StoredLists>>;
    ignored?: string[];
  } = {},
): ModelPurposesDeps {
  const { placed, ignored, connected: connectedList, ...rest } = overrides;
  const connected = new Set(connectedList ?? [IMAGE, API, KINDS, SEARCH, JUDGE]);
  const isSwitchedOff = overrides.isSwitchedOff ?? (() => false);
  const access = (provider: string): ReturnType<ModelPurposesDeps["connectionAccess"]> =>
    !connected.has(provider)
      ? { usable: false, reason: "not-connected" }
      : isSwitchedOff(provider)
        ? { usable: false, reason: "switched-off" }
        : { usable: true };
  const facts = (): KindFacts => ({
    providerOrder: [],
    providerBlock: (row) => {
      const answer = access(row.provider);
      return answer.usable ? undefined : answer.reason;
    },
    ignored: (row) => (ignored ?? []).includes(row.key),
  });
  const none: StoredLists = { routable: [], notRoutable: [] };
  // The old one-pick settings in the config are read into the media kinds' lists, as the upgrade seed does.
  const sourcesOf = (kind: ListedKind) => ({
    stored: (): StoredLists =>
      placed?.[kind] ?? {
        routable: kindPicksFromConfig(rest.cfg ?? {})
          .filter((pick) => pick.kind === kind)
          .flatMap((pick) => pick.keys),
        notRoutable: [],
      },
    providerOrder: () => [],
    ignored: () => new Set(ignored ?? []),
  });
  return {
    kindSources: sourcesOf,
    // The fixture catalogue's providers have no image adapter registered: the Generation list has no rows here.
    imageGenerationOrder: () =>
      resolveKindOrder({ kind: "judgement", rows: [], stored: placed?.["image-generation"] ?? none, facts: facts() }),
    // What the provider access seam answers: connected and not switched off is usable.
    connectionAccess: access,
    judgementOrder: () =>
      resolveKindOrder({
        kind: "judgement",
        rows: [{ key: `${JUDGE}/${fixtureModel("media-judge").id}`, provider: JUDGE }],
        stored: placed?.judgement ?? none,
        facts: facts(),
      }),
    webSearchOrder: (_cfg, plugins) =>
      resolveKindOrder({
        kind: "judgement",
        rows: plugins.map((plugin) => ({
          key: plugin.id,
          provider: plugin.connection ?? plugin.id,
          tier: plugin.connection ? 0 : 1,
        })),
        stored: placed?.["web-search"] ?? none,
        // A search provider that needs no key has no connection to be missing.
        facts: {
          ...facts(),
          providerBlock: (row) =>
            plugins.find((plugin) => plugin.id === row.key)?.connection ? facts().providerBlock?.(row) : undefined,
        },
      }),
    cfg: rest.cfg ?? {},
    hasProviderAuth: (provider) => connected.has(provider),
    isSwitchedOff: () => false,
    mediaProviders: () => [
      mediaProvider(IMAGE, ["image"]),
      mediaProvider(API, ["image"]),
      mediaProvider(KINDS, ["audio"]),
    ],
    platformProviders: () => [],
    voiceProviders: () => [KINDS],
    embeddingAdapters: () => [KINDS],
    judgementProviders: () => [JUDGE],
    webSearchProviders: () => [searchPlugin("fixture-search", SEARCH, SEARCH), searchPlugin("keyless", "keyless")],
    ...rest,
  };
}

function provider(
  payload: ModelPurposesPayload,
  purpose: keyof ModelPurposesPayload["purposes"],
  id: string,
): PurposeProvider {
  const found = payload.purposes[purpose].providers.find((entry) => entry.provider === id);
  if (!found) {
    throw new Error(`${purpose} has no provider ${id}`);
  }
  return found;
}

describe("models.purposes", () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureCatalogue();
  });
  afterEach(() => {
    restore?.();
  });

  it("is a core read, advertised like the rest", () => {
    expect(coreGatewayHandlers["models.purposes"]).toBe(modelPurposesHandlers["models.purposes"]);
    expect(resolveRequiredOperatorScopeForMethod("models.purposes")).toBe(READ_SCOPE);
    expect(listGatewayMethods()).toContain("models.purposes");
  });

  it("answers every purpose, named as the catalogue names them", () => {
    const payload = modelPurposesPayload(deps());
    expect(Object.keys(payload.purposes).toSorted()).toEqual([...MODEL_PURPOSES].toSorted());
  });

  it("says whether Auto has a chat model used automatically, the answer the picker and the Auto pick switch read", () => {
    expect(modelPurposesPayload(deps({ autoHasRoutableChoice: () => true })).auto).toEqual({ routable: true });
    expect(modelPurposesPayload(deps({ autoHasRoutableChoice: () => false })).auto).toEqual({ routable: false });
    // Stores it cannot read leave the field out rather than fail the whole answer; the run path asks again.
    const unreadable = () => {
      throw new Error("routing store unreadable");
    };
    expect(modelPurposesPayload(deps({ autoHasRoutableChoice: unreadable }))).not.toHaveProperty("auto");
  });

  describe("image description", () => {
    it("lists every dispatchable row that takes images, and marks the provider's default", () => {
      const entry = provider(modelPurposesPayload(deps()), "image-description", IMAGE);
      expect(entry.rows.map((row) => row.id)).toEqual([
        fixtureModel("l2-flagship").id,
        fixtureModel("l2-describer").id,
      ]);
      expect(entry.default).toBe(fixtureModel("l2-describer").id);
      expect(entry.usable).toBe(true);
    });

    it("leaves out a provider with no describer, and greys out one with no account", () => {
      const payload = modelPurposesPayload(deps({ connected: [IMAGE] }));
      expect(payload.purposes["image-description"].providers.map((entry) => entry.provider)).not.toContain(KINDS);
      expect(provider(payload, "image-description", API)).toMatchObject({ usable: false, reason: "not-connected" });
    });

    it("reads the saved model as the runtime does: current, replaced by its successor, or no longer offered", () => {
      const current = fixtureModel("l2-flagship");
      const superseded = fixtureSuperseded();
      const removed = fixtureRemoved();
      const read = (ref: string, on: string) =>
        provider(
          modelPurposesPayload(deps({ cfg: { agents: { defaults: { imageModel: ref } } } })),
          "image-description",
          on,
        ).current;
      expect(read(current.ref, IMAGE)).toEqual({ saved: current.id, row: current.id, status: "current" });
      // The old setting was read into the list as its successor, as every reader always ran it.
      expect(read(superseded.ref, superseded.provider)).toEqual({
        saved: superseded.successor.id,
        row: superseded.successor.id,
        status: "current",
      });
      expect(read(removed.ref, removed.provider)).toEqual({ saved: removed.id, status: "not-offered" });
    });

    it("says an entry with settings of its own in tools.media.image runs first, and a plain pick does not", () => {
      const model = fixtureModel("l2-flagship").id;
      const handMade = {
        tools: { media: { image: { models: [{ provider: IMAGE, model, timeoutSeconds: 30 }] } } },
      } as PlayerOneConfig;
      expect(modelPurposesPayload(deps({ cfg: handMade })).purposes["image-description"].custom).toBe(true);
      const pick = { tools: { media: { image: { models: [{ provider: IMAGE, model }] } } } } as PlayerOneConfig;
      expect(modelPurposesPayload(deps({ cfg: pick })).purposes["image-description"].custom).toBeUndefined();
      expect(modelPurposesPayload(deps()).purposes["image-description"].custom).toBeUndefined();
    });
  });

  describe("transcription of files", () => {
    it("lists a transcriber's rows that take a file, with whether each streams, and its file default", () => {
      const entry = provider(modelPurposesPayload(deps()), "transcription", KINDS);
      // transcribe-live streams and is not the file default: a call listens with it, never a file.
      expect(entry.rows).toEqual([expect.objectContaining({ id: "transcribe-file", realtime: false })]);
      expect(entry.default).toBe("transcribe-file");
    });

    it("reads one configured entry as the choice, a superseded model as its successor", () => {
      const cfg = {
        tools: { media: { audio: { models: [{ provider: KINDS, model: "transcribe-old" }] } } },
      } as PlayerOneConfig;
      // Read into the list as its successor, as every reader always ran it.
      expect(provider(modelPurposesPayload(deps({ cfg })), "transcription", KINDS).current).toEqual({
        saved: "transcribe-file",
        row: "transcribe-file",
        status: "current",
      });
    });

    it("reads an entry with no model as the provider's default", () => {
      const cfg = { tools: { media: { audio: { models: [{ provider: KINDS }] } } } } as PlayerOneConfig;
      expect(provider(modelPurposesPayload(deps({ cfg })), "transcription", KINDS).current).toMatchObject({
        row: "transcribe-file",
        status: "current",
      });
    });

    it("lists the platform's voice provider first as Player One Voice, Included, in effect while nothing is chosen", () => {
      // KINDS stands in for player-one-voice: the provider holding the platform's key.
      const media = () => [
        mediaProvider(IMAGE, ["image"]),
        mediaProvider(API, ["audio"]),
        mediaProvider(KINDS, ["audio"]),
      ];
      const payload = modelPurposesPayload(
        deps({ platformProviders: () => [KINDS], mediaProviders: media, connected: [] }),
      );
      const [first] = payload.purposes.transcription.providers;
      expect(first).toMatchObject({
        provider: KINDS,
        label: "Player One Voice",
        accountKind: "included",
        usable: true,
        current: { row: "transcribe-file", status: "current" },
      });
      // A CLI entry is not a provider choice, so Player One Voice stays in effect.
      const cli = {
        tools: { media: { audio: { models: [{ type: "cli", command: "transcribe" }] } } },
      } as PlayerOneConfig;
      const withCli = modelPurposesPayload(deps({ cfg: cli, platformProviders: () => [KINDS], connected: [] }));
      expect(provider(withCli, "transcription", KINDS).current).toMatchObject({ status: "current" });
    });

    it("an explicit choice wins over Player One Provider", () => {
      const cfg = { tools: { media: { audio: { models: [{ provider: API, model: "chosen" }] } } } } as PlayerOneConfig;
      const media = () => [mediaProvider(API, ["audio"]), mediaProvider(KINDS, ["audio"])];
      const payload = modelPurposesPayload(deps({ cfg, platformProviders: () => [KINDS], mediaProviders: media }));
      expect(provider(payload, "transcription", KINDS).current).toBeUndefined();
    });

    it("never lists Player One Provider without the platform's key, and never as an operator's unconnected account", () => {
      const media = () => [mediaProvider("player-one-voice", ["audio"]), mediaProvider(KINDS, ["audio"])];
      const payload = modelPurposesPayload(deps({ mediaProviders: media }));
      expect(payload.purposes.transcription.providers.map((entry) => entry.provider)).not.toContain("player-one-voice");
    });

    it("answers from the provider's connection, as a transcription call takes its key (phase 5)", () => {
      // An environment key alone made hasProviderAuth true; a transcription call no longer reads it.
      const envOnly = modelPurposesPayload(
        deps({ hasProviderAuth: () => true, connectionAccess: () => ({ usable: false, reason: "not-connected" }) }),
      );
      expect(provider(envOnly, "transcription", KINDS)).toMatchObject({ usable: false, reason: "not-connected" });
      const signInOnly = modelPurposesPayload(
        deps({ connectionAccess: () => ({ usable: false, reason: "needs-api-key" }) }),
      );
      expect(provider(signInOnly, "transcription", KINDS)).toMatchObject({ usable: false, reason: "needs-api-key" });
    });

    it("calls a CLI entry custom, and reads the provider entry beside it as the first row", () => {
      const several = {
        tools: { media: { audio: { models: [{ provider: KINDS }, { type: "cli", command: "transcribe" }] } } },
      } as PlayerOneConfig;
      const answer = modelPurposesPayload(deps({ cfg: several })).purposes.transcription;
      expect(answer.custom).toBe(true);
      expect(
        provider({ revision: 1, purposes: { transcription: answer } } as never, "transcription", KINDS).current,
      ).toMatchObject({
        status: "current",
      });
    });
  });

  describe("voice", () => {
    it("lists only streaming rows for a live call, and each purpose's default", () => {
      const payload = modelPurposesPayload(deps());
      expect(provider(payload, "realtime-transcription", KINDS).rows.map((row) => row.id)).toEqual(["transcribe-live"]);
      expect(provider(payload, "speech", KINDS)).toMatchObject({ default: "speech-fast" });
      expect(provider(payload, "speech", KINDS).rows.map((row) => row.id)).toEqual([
        "speech-fast",
        "speech-expressive",
        "speech-classic",
      ]);
      expect(provider(payload, "speech", KINDS).rows[0]).toMatchObject({
        voices: ["voice-a", "voice-b"],
        instructions: true,
      });
      expect(provider(payload, "narration", KINDS).default).toBe("speech-expressive");
      expect(provider(payload, "realtime-voice", KINDS)).toMatchObject({
        default: "realtime-talk",
        rows: [expect.objectContaining({ id: "realtime-talk", voices: ["voice-a", "voice-c"] })],
      });
    });

    it("carries what the provider states about a row's voices, and nothing where it states none", () => {
      const STATED = "player-one-fixture-l8"; // speech and realtime rows with voiceDetails
      const stated = deps({ voiceProviders: () => [KINDS, STATED] });
      const payload = modelPurposesPayload(stated);
      const speech = provider(payload, "speech", STATED).rows[0];
      expect(speech.voiceDetails).toEqual({
        "voice-one": { gender: "female", accent: "Fixture", description: "Bright and quick" },
      });
      expect(provider(payload, "realtime-voice", STATED).rows[0].voiceDetails).toMatchObject({
        "voice-one": { useCases: ["Support", "Narration"] },
        "voice-two": { description: "Calm and low" },
      });
      // A row with no details has no key for them at all.
      expect(provider(payload, "speech", KINDS).rows.every((row) => !("voiceDetails" in row))).toBe(true);
      // A copy: changing the answer leaves the catalogue in hand as it was.
      speech.voiceDetails!["voice-one"].accent = "changed";
      expect(provider(modelPurposesPayload(stated), "speech", STATED).rows[0].voiceDetails?.["voice-one"].accent).toBe(
        "Fixture",
      );
    });

    it("reads the installation's voice models as the voice paths do: current, successor, or the default", () => {
      const cfg = {
        agents: {
          defaults: {
            voiceModels: {
              speech: { [KINDS]: "speech-classic" },
              narration: { [KINDS]: "speech-old" },
              realtimeTranscription: { [KINDS]: "transcribe-old" },
            },
          },
        },
      } as PlayerOneConfig;
      const payload = modelPurposesPayload(deps({ cfg }));
      expect(provider(payload, "speech", KINDS).current).toEqual({
        saved: "speech-classic",
        row: "speech-classic",
        status: "current",
      });
      expect(provider(payload, "narration", KINDS).current).toEqual({
        saved: "speech-old",
        row: "speech-fast",
        status: "replaced",
      });
      // Its successor only transcribes files, so a live call falls to the default.
      expect(provider(payload, "realtime-transcription", KINDS).current).toEqual({
        saved: "transcribe-old",
        row: "transcribe-live",
        status: "not-offered",
      });
      expect(provider(payload, "realtime-voice", KINDS).current).toBeUndefined();
    });

    it("answers from the provider's connection, as a live call takes its key (phase 6), never no-key", () => {
      // An environment key alone made hasProviderAuth true; a live call never reads it.
      const envOnly = deps({ hasProviderAuth: () => true, connected: [] });
      const signInOnly = deps({ connectionAccess: () => ({ usable: false, reason: "needs-api-key" }) });
      for (const purpose of ["speech", "narration", "realtime-transcription", "realtime-voice"] as const) {
        expect(provider(modelPurposesPayload(envOnly), purpose, KINDS), purpose).toMatchObject({
          usable: false,
          reason: "not-connected",
        });
        expect(provider(modelPurposesPayload(signInOnly), purpose, KINDS), purpose).toMatchObject({
          usable: false,
          reason: "needs-api-key",
        });
        // Connected: usable, on an API key whatever the provider's chat accounts are.
        expect(
          provider(modelPurposesPayload(deps({ accountKind: () => "subscription" })), purpose, KINDS),
          purpose,
        ).toMatchObject({ usable: true, accountKind: "api" });
      }
    });
  });

  describe("embedding", () => {
    it("lists embedding rows with their vector lengths", () => {
      const entry = provider(modelPurposesPayload(deps()), "embedding", KINDS);
      expect(entry.rows).toEqual([
        expect.objectContaining({ id: "embed-text", dimensions: 1024, input: ["text"] }),
        expect.objectContaining({ id: "embed-multi", dimensions: 3072, dimensionOptions: [768, 1536, 3072] }),
      ]);
      expect(entry.default).toBe("embed-text");
    });

    it("reads the first row the operator placed as the saved choice, and shows nothing as chosen when none is", () => {
      const read = (rows: string[]) =>
        provider(
          modelPurposesPayload(deps({ placed: { embedding: { routable: rows, notRoutable: [] } } })),
          "embedding",
          KINDS,
        ).current;
      expect(read([`${KINDS}/embed-multi`])).toEqual({ saved: "embed-multi", row: "embed-multi", status: "current" });
      expect(read([])).toBeUndefined();
    });

    it("lists each embedding model as a row, the provider's default first and the others offered in the lower list", () => {
      const lists = modelPurposesPayload(deps()).purposes.embedding.lists;
      expect(lists?.routable.map((row) => row.key)).toEqual([`${KINDS}/embed-text`]);
      expect(lists?.notRoutable.map((row) => row.key)).toEqual([`${KINDS}/embed-multi`]);
      expect(lists?.routable[0]).toMatchObject({ provider: KINDS, id: "embed-text", usable: true, placed: false });
    });

    it("keeps a model written by hand (Ollama, a local file) as a provider with its one row, so the page can show it", () => {
      const payload = modelPurposesPayload(
        deps({
          placed: { embedding: { routable: ["ollama/nomic-embed-text", `${KINDS}/embed-text`], notRoutable: [] } },
        }),
      );
      const hand = payload.purposes.embedding.providers.find((entry) => entry.provider === "ollama");
      expect(hand).toMatchObject({ rows: [{ id: "nomic-embed-text" }], usable: true });
      expect(payload.purposes.embedding.lists?.routable.map((row) => row.key)).toEqual([
        "ollama/nomic-embed-text",
        `${KINDS}/embed-text`,
      ]);
      expect(payload.purposes.embedding).not.toHaveProperty("custom");
    });

    it("is usable only when the provider's connection can serve, by the provider access seam", () => {
      // An environment key alone made hasProviderAuth true; memory search no longer reads it.
      const notConnected = provider(
        modelPurposesPayload(deps({ connectionAccess: () => ({ usable: false, reason: "not-connected" }) })),
        "embedding",
        KINDS,
      );
      expect(notConnected).toMatchObject({ usable: false, reason: "not-connected" });
      const signInOnly = provider(
        modelPurposesPayload(deps({ connectionAccess: () => ({ usable: false, reason: "needs-api-key" }) })),
        "embedding",
        KINDS,
      );
      expect(signInOnly).toMatchObject({ usable: false, reason: "needs-api-key" });
      const connected = provider(
        modelPurposesPayload(deps({ connected: [], connectionAccess: () => ({ usable: true }) })),
        "embedding",
        KINDS,
      );
      expect(connected.usable).toBe(true);
    });
  });

  describe("live voice", () => {
    const order = (block?: () => string) => () =>
      resolveKindOrder({
        kind: "live-voice",
        rows: [{ key: KINDS, provider: KINDS }],
        stored: { routable: [], notRoutable: [] },
        facts: { providerOrder: [], ...(block ? { providerBlock: block } : {}) },
      });

    it("answers the Live voice list beside the purposes, a row for each voice provider, from the kind resolver", () => {
      const payload = modelPurposesPayload(deps({ liveVoiceOrder: order() }));
      expect(payload.liveVoice?.lists.routable).toEqual([
        expect.objectContaining({ key: KINDS, provider: KINDS, name: KINDS, usable: true, placed: false }),
      ]);
      expect(payload.liveVoice?.lists.notRoutable).toEqual([]);
      // It is not a purpose of its own: the provider's models are chosen on the purposes.
      expect(Object.keys(payload.purposes)).not.toContain("live-voice");
    });

    it("keeps a provider that cannot serve a call in its list, marked with the connection's reason", () => {
      const payload = modelPurposesPayload(deps({ connected: [], liveVoiceOrder: order(() => "not-connected") }));
      expect(payload.liveVoice?.lists.routable[0]).toMatchObject({
        key: KINDS,
        usable: false,
        reason: "not-connected",
      });
    });
  });

  describe("web search", () => {
    it("gives a search provider that runs a model its catalogue row, and one that runs none a label and no rows", () => {
      const payload = modelPurposesPayload(deps());
      expect(provider(payload, "web-search", SEARCH)).toMatchObject({
        settingId: "fixture-search",
        default: "named-small",
        rows: [expect.objectContaining({ id: "named-small" })],
        usable: true,
      });
      expect(provider(payload, "web-search", "keyless")).toEqual({
        provider: "keyless",
        label: "Search keyless",
        rows: [],
        usable: true,
      });
    });

    // One provider connection, phase 4: a search provider runs on its provider's
    // connection, so it is usable exactly when the seam says that connection
    // serves, and never "connected, but search needs its own key".
    it("answers a search provider on its connection as the provider access seam does, never no-key", () => {
      const reasons = (connected: string[], isSwitchedOff: (provider: string) => boolean = () => false) => {
        const payload = modelPurposesPayload(
          deps({
            connected,
            isSwitchedOff,
            webSearchProviders: () => [
              searchPlugin("brave", "brave", "brave"),
              searchPlugin("kimi", "moonshot", "moonshot"),
            ],
          }),
        );
        return { brave: provider(payload, "web-search", "brave"), kimi: provider(payload, "web-search", "moonshot") };
      };

      const both = reasons(["brave", "moonshot"]);
      expect(both.brave).toMatchObject({ provider: "brave", rows: [], usable: true });
      // Kimi is named by the provider it runs on, so it is never mistaken for Kimi Code's `kimi`.
      expect(both.kimi).toMatchObject({ provider: "moonshot", settingId: "kimi", rows: [], usable: true });

      const kimiOnly = reasons(["moonshot"]);
      expect(kimiOnly.brave).toMatchObject({ usable: false, reason: "not-connected" });
      expect(kimiOnly.kimi).toMatchObject({ usable: true });

      const off = reasons(["brave", "moonshot"], (provider) => provider === "brave");
      expect(off.brave).toMatchObject({ usable: false, reason: "switched-off" });

      for (const answer of [both, kimiOnly, off, reasons([])]) {
        expect([answer.brave.reason, answer.kimi.reason]).not.toContain("no-key");
      }
    });

    it("gives a provider that runs a model the catalogue row of its connection's provider", () => {
      const payload = modelPurposesPayload(deps({ connected: [] }));
      expect(provider(payload, "web-search", SEARCH)).toMatchObject({
        settingId: "fixture-search",
        rows: [expect.objectContaining({ id: "named-small" })],
        usable: false,
        reason: "not-connected",
      });
    });

    it("reads the first provider the operator placed as the choice, and reports the one that answers first", () => {
      const placed = { "web-search": { routable: ["fixture-search"], notRoutable: [] } };
      const payload = modelPurposesPayload(deps({ placed }));
      expect(provider(payload, "web-search", SEARCH).current).toEqual({
        saved: "named-small",
        row: "named-small",
        status: "current",
      });
      expect(payload.purposes["web-search"].active).toBe("fixture-search");
      expect(payload.purposes["web-search"].configured).toBe("fixture-search");
    });

    it("reports a placed search provider that runs no model, which no row can show", () => {
      const placed = { "web-search": { routable: ["keyless"], notRoutable: [] } };
      const answer = modelPurposesPayload(deps({ placed })).purposes["web-search"];
      expect(answer.configured).toBe("keyless");
      expect(answer.providers.every((entry) => entry.current === undefined)).toBe(true);
      expect(modelPurposesPayload(deps()).purposes["web-search"].configured).toBeUndefined();
    });

    it("reads an old tools.web.search.provider in the config as nothing: only the lists choose", () => {
      const cfg = { tools: { web: { search: { provider: "keyless" } } } } as PlayerOneConfig;
      expect(modelPurposesPayload(deps({ cfg })).purposes["web-search"].configured).toBeUndefined();
    });

    it("draws the two lists: the order a call picks in, the provider that cannot serve marked, and the lower list", () => {
      const payload = modelPurposesPayload(
        deps({ connected: [], placed: { "web-search": { routable: ["keyless"], notRoutable: ["fixture-search"] } } }),
      );
      const lists = payload.purposes["web-search"].lists;
      expect(lists?.routable.map((row) => row.key)).toEqual(["keyless"]);
      expect(lists?.notRoutable.map((row) => row.key)).toEqual(["fixture-search"]);
      expect(lists?.customised).toBe(true);
      expect(lists?.routable[0]).toMatchObject({ usable: true, placed: true, name: "Search keyless" });
      expect(lists?.notRoutable[0]).toMatchObject({
        usable: false,
        reason: "not-connected",
        settingId: "fixture-search",
        provider: SEARCH,
      });
      expect(payload.purposes["web-search"].active).toBe("keyless");
    });

    it("names the one that answers first, passing over a provider that cannot serve", () => {
      const payload = modelPurposesPayload(deps({ connected: [IMAGE, API, KINDS, JUDGE] }));
      expect(payload.purposes["web-search"].active).toBe("keyless");
      expect(payload.purposes["web-search"].lists?.customised).toBe(false);
      expect(payload.purposes["web-search"].lists?.routable.map((row) => row.key)).toEqual([
        "fixture-search",
        "keyless",
      ]);
    });
  });

  describe("spoken replies", () => {
    // The fixture's voice provider on its connection, a second one that is not connected, and the free voice that needs none.
    const speechPlugins = () =>
      [
        { id: "fixture-voice", label: "Fixture Voice", connection: KINDS },
        { id: "fixture-other", label: "Fixture Other", connection: "fixture-unconnected" },
        {
          id: "microsoft",
          label: "Microsoft",
          isConfigured: ({ config }: { config: { edge: { enabled: boolean } } }) => config.edge.enabled,
        },
      ] as unknown as NonNullable<ReturnType<NonNullable<ModelPurposesDeps["speechProviders"]>>>;

    it("draws the one list of speech providers, the free Microsoft voice last, and one that cannot serve marked", () => {
      const payload = modelPurposesPayload(deps({ speechProviders: speechPlugins }));
      const lists = payload.purposes.speech.lists;
      expect(lists?.routable.map((row) => row.key)).toEqual(["fixture-voice", "fixture-other", "microsoft"]);
      expect(lists?.customised).toBe(false);
      expect(lists?.routable[0]).toMatchObject({
        name: "Fixture Voice",
        provider: KINDS,
        usable: true,
        accountKind: "api",
      });
      expect(lists?.routable[1]).toMatchObject({
        usable: false,
        reason: "not-connected",
        provider: "fixture-unconnected",
      });
      // The free voice has no account and needs no connection: it is always a row that can serve.
      expect(lists?.routable[2]).toMatchObject({ name: "Microsoft", provider: "microsoft", usable: true });
      expect(lists?.routable[2]).not.toHaveProperty("accountKind");
      // The per-provider model picks stay where they were.
      expect(payload.purposes.speech.providers.map((entry) => entry.provider)).toEqual([KINDS]);
    });

    it("draws the order the operator placed, the lower list never picked by itself", () => {
      const payload = modelPurposesPayload(
        deps({
          speechProviders: speechPlugins,
          placed: { "spoken-replies": { routable: ["microsoft"], notRoutable: ["fixture-voice"] } },
        }),
      );
      const lists = payload.purposes.speech.lists;
      expect(lists?.routable.map((row) => row.key)).toEqual(["microsoft", "fixture-other"]);
      expect(lists?.notRoutable.map((row) => row.key)).toEqual(["fixture-voice"]);
      expect(lists?.customised).toBe(true);
      expect(lists?.routable[0]).toMatchObject({ placed: true });
    });

    it("marks the free voice when the speech settings switch it off", () => {
      const cfg = { messages: { tts: { microsoft: { enabled: false } } } } as PlayerOneConfig;
      const lists = modelPurposesPayload(deps({ cfg, speechProviders: speechPlugins })).purposes.speech.lists;
      expect(lists?.routable.at(-1)).toMatchObject({ key: "microsoft", usable: false });
    });
  });

  // Roll 60 on mai, 2026-11-15: Turned off on Image Models showed `openai/gpt-5.4-image-2`, a raw id, because the
  // Generation list's providers were built from its two lists without the rows turned off.
  describe("the rows turned off", () => {
    it("are named as the lists' rows are, and kept when every row of their provider is off", () => {
      const [first, second] = curatedRowsForProvider(IMAGE);
      const keys = [first, second].map((row) => `${IMAGE}/${row.id}`);
      const generation = (off: string[]) =>
        modelPurposesPayload(
          deps({
            imageGenerationOrder: () =>
              resolveKindOrder({
                kind: "image-generation",
                rows: keys.map((key) => ({ key, provider: IMAGE })),
                stored: { routable: [], notRoutable: [], off },
                facts: { providerOrder: [] },
              }),
            imageGenerationAccess: () => ({ ok: true }),
          }),
        ).purposes["image-generation"].lists;
      expect(generation([keys[1]])?.off.map((row) => row.name)).toEqual([second.name]);
      expect(generation(keys)?.off.map((row) => row.name)).toEqual([first.name, second.name]);
    });

    it("mark the row of the model Search chats by meaning is built on, in whichever list it is", () => {
      const marked = (over: Parameters<typeof deps>[0]) => {
        const lists = modelPurposesPayload(deps(over)).purposes.embedding.lists;
        return [...(lists?.routable ?? []), ...(lists?.notRoutable ?? []), ...(lists?.off ?? [])]
          .filter((row) => row.meaningIndex)
          .map((row) => row.key);
      };
      const key = "ollama/nomic-embed-text";
      const meaningIndex = () => ({ provider: "ollama", model: "nomic-embed-text" });
      expect(marked({ placed: { embedding: { routable: [key], notRoutable: [] } } })).toEqual([]);
      expect(marked({ placed: { embedding: { routable: [key], notRoutable: [] } }, meaningIndex })).toEqual([key]);
      expect(marked({ placed: { embedding: { routable: [], notRoutable: [], off: [key] } }, meaningIndex })).toEqual([
        key,
      ]);
      expect(marked({ meaningIndex: () => null })).toEqual([]);
    });

    it("keep an embedding model written by hand that is held only by its off switch, named as it is above the line", () => {
      const key = "ollama/nomic-embed-text";
      const lists = (embedding: StoredLists) =>
        modelPurposesPayload(deps({ placed: { embedding } })).purposes.embedding.lists;
      const above = lists({ routable: [key], notRoutable: [] })?.routable.find((row) => row.key === key)?.name;
      expect(above).toBeDefined();
      expect(lists({ routable: [], notRoutable: [], off: [key] })?.off.map((row) => row.name)).toEqual([above]);
    });

    it("give the reason of an embedding model written by hand whose provider is switched off", () => {
      const key = "my-embedder/embed-1";
      const row = (off: boolean) =>
        modelPurposesPayload(
          deps({
            placed: { embedding: { routable: [key], notRoutable: [] } },
            connected: ["my-embedder"],
            isSwitchedOff: () => off,
          }),
        ).purposes.embedding.lists?.routable.find((entry) => entry.key === key);
      expect(row(true)).toMatchObject({ usable: false, reason: "switched-off" });
      expect(row(false)).toMatchObject({ usable: true });
    });
  });

  describe("judgement", () => {
    it("lists the judgement rows of providers the judge can call, and honours the Accounts page switch", () => {
      const payload = modelPurposesPayload(deps());
      expect(provider(payload, "judgement", JUDGE)).toMatchObject({
        rows: [expect.objectContaining({ id: fixtureModel("media-judge").id })],
        default: fixtureModel("media-judge").id,
        usable: true,
      });
      const off = modelPurposesPayload(deps({ isSwitchedOff: (id) => id === JUDGE }));
      expect(provider(off, "judgement", JUDGE)).toMatchObject({ usable: false, reason: "switched-off" });
    });

    it("says a provider whose accounts cannot serve is not usable, as the provider access seam answers (#836)", () => {
      const every = modelPurposesPayload(deps({ connectionAccess: () => ({ usable: false, reason: "switched-off" }) }));
      expect(provider(every, "judgement", JUDGE)).toMatchObject({ usable: false, reason: "switched-off" });
      const cooled = modelPurposesPayload(deps({ connectionAccess: () => ({ usable: false, reason: "unavailable" }) }));
      expect(provider(cooled, "judgement", JUDGE)).toMatchObject({ usable: false, reason: "unavailable" });
      const signIn = modelPurposesPayload(
        deps({ connectionAccess: () => ({ usable: false, reason: "needs-api-key" }) }),
      );
      expect(provider(signIn, "judgement", JUDGE)).toMatchObject({ usable: false, reason: "needs-api-key" });
      const serving = modelPurposesPayload(deps({ connectionAccess: () => ({ usable: true }) }));
      expect(provider(serving, "judgement", JUDGE)).toMatchObject({ usable: true });
      expect(provider(serving, "judgement", JUDGE)).not.toHaveProperty("reason");
    });

    it("reads the first row the operator placed as the saved choice: current, successor, or not offered", () => {
      const judge = fixtureModel("media-judge");
      // The resolver keeps only rows that exist, so a placed key is the row's own id.
      const read = (key: string) =>
        provider(
          modelPurposesPayload(deps({ placed: { judgement: { routable: [key], notRoutable: [] } } })),
          "judgement",
          JUDGE,
        ).current;
      expect(read(judge.ref)).toEqual({ saved: judge.id, row: judge.id, status: "current" });
      // Nothing placed on another provider says nothing about this one.
      expect(read("player-one-fixture-judge-elsewhere/judge-x")).toBeUndefined();
    });

    it("draws the two lists, with a model the operator ignored marked in place", () => {
      const judge = fixtureModel("media-judge");
      const payload = modelPurposesPayload(deps({ ignored: [judge.ref] }));
      const lists = payload.purposes.judgement.lists;
      expect(lists?.routable).toEqual([
        expect.objectContaining({
          key: judge.ref,
          id: judge.id,
          provider: JUDGE,
          usable: false,
          ignored: true,
          placed: false,
        }),
      ]);
      expect(lists?.notRoutable).toEqual([]);
    });

    it("moves a model to the lower list when the operator placed it there, and keeps the reason of a provider that is off", () => {
      const judge = fixtureModel("media-judge");
      const payload = modelPurposesPayload(
        deps({
          placed: { judgement: { routable: [], notRoutable: [judge.ref] } },
          isSwitchedOff: (id) => id === JUDGE,
        }),
      );
      const lists = payload.purposes.judgement.lists;
      expect(lists?.routable).toEqual([]);
      expect(lists?.notRoutable[0]).toMatchObject({
        key: judge.ref,
        usable: false,
        reason: "switched-off",
        placed: true,
      });
    });
  });
});

describe("models.purposes: the kind of account each list shows beside a provider", () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureCatalogue();
  });
  afterEach(() => {
    restore?.();
  });

  const INCLUDED = "player-one-fixture-l18"; // the platform's own provider, one file transcription row

  it("gives a use on the provider's own accounts their kind, and says nothing where none is known", () => {
    const kinds: Record<string, "api" | "subscription" | "included"> = {
      [IMAGE]: "subscription",
      [API]: "api",
      [KINDS]: "subscription",
      [JUDGE]: "api",
    };
    const payload = modelPurposesPayload(deps({ accountKind: (id) => kinds[id] }));
    expect(provider(payload, "image-description", IMAGE).accountKind).toBe("subscription");
    expect(provider(payload, "image-description", API).accountKind).toBe("api");
    expect(provider(payload, "transcription", KINDS).accountKind).toBe("subscription");
    expect(provider(payload, "embedding", KINDS).accountKind).toBe("subscription");
    expect(provider(payload, "judgement", JUDGE).accountKind).toBe("api");
    const unknown = modelPurposesPayload(deps());
    expect(provider(unknown, "image-description", IMAGE)).not.toHaveProperty("accountKind");
  });

  it("asks the account kind for the kind each list is of, so one provider can answer differently for two uses", () => {
    // mai's xAI: a sign-in serves describing images, a key serves transcription.
    const asked: Array<[string, string]> = [];
    const payload = modelPurposesPayload(
      deps({
        accountKind: (id, kind) => {
          asked.push([id, kind]);
          return kind === "transcription" ? "api" : "subscription";
        },
      }),
    );
    expect(provider(payload, "image-description", IMAGE).accountKind).toBe("subscription");
    expect(provider(payload, "transcription", KINDS).accountKind).toBe("api");
    expect(asked).toContainEqual([IMAGE, "image-description"]);
    expect(asked).toContainEqual([KINDS, "transcription"]);
    expect(provider(payload, "transcription", KINDS).rows.length).toBeGreaterThan(0);
    // The list's row says how it bills from that account: pay per use, not the plan the provider's sign-in is on.
    const lists = payload.purposes.transcription.lists;
    const row = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])].find((entry) => entry.provider === KINDS);
    expect(row?.billing).toBe("pay_per_use");
    const planned = [...(payload.purposes["image-description"].lists?.routable ?? [])].find(
      (entry) => entry.provider === IMAGE,
    );
    if (planned) {
      expect(planned.billing).toBe("in_your_plan");
    }
  });

  it("gives a use that reads a key of its own the key's kind, an API key, whatever the chat accounts are", () => {
    const payload = modelPurposesPayload(deps({ accountKind: () => "subscription" }));
    expect(provider(payload, "speech", KINDS).accountKind).toBe("api");
    expect(provider(payload, "realtime-transcription", KINDS).accountKind).toBe("api");
  });

  it("gives a search provider its connection's account kind, and a keyless one none", () => {
    const payload = modelPurposesPayload(deps({ accountKind: (id) => (id === SEARCH ? "subscription" : undefined) }));
    expect(provider(payload, "web-search", SEARCH).accountKind).toBe("subscription");
    expect(provider(payload, "web-search", "keyless")).not.toHaveProperty("accountKind");
  });

  it("lists the platform's own provider as Included", () => {
    const payload = modelPurposesPayload(
      deps({
        connected: [INCLUDED, KINDS],
        mediaProviders: () => [mediaProvider(INCLUDED, ["audio"]), mediaProvider(KINDS, ["audio"])],
        // The catalogue file decides for an included provider before any account is read.
        accountKind: (id) => accountKindForCredential(id, undefined),
      }),
    );
    expect(provider(payload, "transcription", INCLUDED)).toMatchObject({ usable: true, accountKind: "included" });
    expect(provider(payload, "transcription", INCLUDED).rows.map((row) => row.id)).toEqual(["included-transcribe"]);
  });
});

describe("models.purposes on the real catalogue", () => {
  it("offers xAI and ElevenLabs for files only when connected, each by its connection", () => {
    const media = () => [...BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS];
    const nothing = modelPurposesPayload({
      ...deps({ connected: [] }),
      mediaProviders: media,
    });
    for (const id of ["xai", "elevenlabs"]) {
      expect(provider(nothing, "transcription", id)).toMatchObject({
        usable: false,
        reason: "not-connected",
        default: realCatalogue.kindDefault("transcription", id, "transcription").id,
      });
    }

    const connected = modelPurposesPayload({
      ...deps({ connected: ["xai", "elevenlabs"] }),
      mediaProviders: media,
      // An xAI sign-in, and an ElevenLabs API key on its own card.
      accountKind: (id) => accountKindForCredential(id, id === "xai" ? { type: "oauth" } : { type: "api_key" }),
    });
    expect(provider(connected, "transcription", "xai")).toMatchObject({ usable: true, accountKind: "subscription" });
    expect(provider(connected, "transcription", "elevenlabs")).toMatchObject({ usable: true, accountKind: "api" });
    // Scribe v2 Realtime streams only: a call listens with it, so it is offered there and not for files.
    expect(provider(connected, "transcription", "elevenlabs").rows.map((row) => row.id)).toEqual(
      realCatalogue
        .kindRows("transcription", "elevenlabs")
        .map((row) => row.id)
        .filter((id) => id !== "scribe_v2_realtime"),
    );
  });

  it("lists each voice call provider's catalogue rows and defaults", () => {
    const payload = modelPurposesPayload({
      ...deps({ connected: [] }),
      voiceProviders: () => VOICE_CALL_PROVIDERS,
    });
    for (const voice of VOICE_CALL_PROVIDERS) {
      const speech = provider(payload, "speech", voice);
      expect(speech.rows.map((row) => row.id)).toEqual(realCatalogue.kindRows("speech", voice).map((row) => row.id));
      expect(speech.default).toBe(realCatalogue.kindDefault("speech", voice, "speech").id);
      expect(speech).toMatchObject({ usable: false, reason: "not-connected" });
      const live = provider(payload, "realtime-transcription", voice);
      expect(live.rows.every((row) => row.realtime === true)).toBe(true);
      expect(live.default).toBe(realCatalogue.kindDefault("transcription", voice, "realtime-transcription").id);
    }
  });

  it("offers xAI its listening and speaking picks and its Live calls row, never narration or Fast voice", () => {
    expect(voiceProvidersFor()).toEqual(VOICE_CALL_PROVIDERS);
    expect(voiceProvidersFor("speech")).toContain("xai");
    expect(voiceProvidersFor("realtime-transcription")).toContain("xai");
    // Narration is audio_say's, which renders on OpenAI and ElevenLabs alone: xAI speaks spoken replies (its speech
    // provider) but has no narration pick; the free voice runs on no call provider.
    const spoken = () =>
      [{ id: "openai", connection: "openai" }, { id: "xai", connection: "xai" }, { id: "microsoft" }] as never;
    expect(voiceProvidersFor("narration", spoken)).toEqual(["openai"]);
    expect(voiceProvidersFor("narration")).not.toContain("xai");
    // Fast voice runs on OpenAI Realtime alone, though xAI's catalogue has a realtime model.
    expect(voiceProvidersFor("realtime-voice")).toEqual(["openai"]);

    const payload = modelPurposesPayload({ ...deps({ connected: [] }), voiceProviders: voiceProvidersFor });
    expect(provider(payload, "speech", "xai").default).toBe(realCatalogue.kindDefault("speech", "xai", "speech").id);
    expect(provider(payload, "realtime-transcription", "xai").default).toBe(
      realCatalogue.kindDefault("transcription", "xai", "realtime-transcription").id,
    );
    expect(payload.purposes.narration.providers.map((entry) => entry.provider)).not.toContain("xai");
    expect(payload.purposes["realtime-voice"].providers.map((entry) => entry.provider)).toEqual(["openai"]);
    const liveRows = [...(payload.liveVoice?.lists.routable ?? []), ...(payload.liveVoice?.lists.notRoutable ?? [])];
    expect(liveRows.map((row) => row.provider)).toContain("xai");
  });

  it("marks a spoken-reply row a live call cannot speak with, and only on the spoken-reply list", () => {
    const payload = modelPurposesPayload({
      ...deps({ connected: [] }),
      voiceProviders: () => VOICE_CALL_PROVIDERS,
    });
    for (const voice of VOICE_CALL_PROVIDERS) {
      const offSocket = realCatalogue
        .kindRows("speech", voice)
        .filter((row) => !speaksOnLiveCalls(voice, row.row))
        .map((row) => row.id);
      const speech = provider(payload, "speech", voice).rows;
      expect(
        speech.filter((row) => row.liveCalls === false).map((row) => row.id),
        voice,
      ).toEqual(offSocket);
      // Every other row is as it was: no liveCalls key at all.
      expect(
        speech.filter((row) => !offSocket.includes(row.id)).some((row) => "liveCalls" in row),
        voice,
      ).toBe(false);
      expect(
        provider(payload, "narration", voice).rows.some((row) => "liveCalls" in row),
        voice,
      ).toBe(false);
    }
    // ElevenLabs has rows off its live socket; the reply default is never one.
    const elevenlabs = provider(payload, "speech", "elevenlabs");
    expect(elevenlabs.rows.some((row) => row.liveCalls === false)).toBe(true);
    expect(elevenlabs.rows.find((row) => row.id === elevenlabs.default)).not.toHaveProperty("liveCalls");
  });

  it("marks no ElevenLabs row while the connected voice-bot speaks Text to Dialogue, so Eleven v4 is no longer replies only", () => {
    const slot = voiceTunnelSlot();
    const previous = slot.client;
    slot.client = {
      supportsCapability: (capability: string) => capability === VOICE_TUNNEL_CAPABILITY_TEXT_TO_DIALOGUE,
    } as never;
    try {
      const payload = modelPurposesPayload({ ...deps({ connected: [] }), voiceProviders: () => VOICE_CALL_PROVIDERS });
      const elevenlabs = provider(payload, "speech", "elevenlabs");
      expect(elevenlabs.rows.length).toBeGreaterThan(0);
      expect(elevenlabs.rows.some((row) => "liveCalls" in row)).toBe(false);
    } finally {
      slot.client = previous;
    }
  });
  it("lists openai-codex vision and PDF models as In your plan with its recommended model leading", () => {
    const media = () => [...BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS];
    const codexImageRows = realCatalogue
      .all()
      .filter(
        (entry) =>
          entry.provider === "openai-codex" &&
          Boolean(entry.row.api) &&
          entry.row.input.includes("image") &&
          entry.row.capabilities?.chat !== "unsupported",
      );
    const recommended = codexImageRows.find((entry) => entry.row.recommended === true);
    expect(recommended).toBeDefined();

    const payload = modelPurposesPayload({
      ...deps({ connected: ["openai-codex"] }),
      mediaProviders: media,
      accountKind: (id) => (id === "openai-codex" ? accountKindForCredential(id, { type: "oauth" }) : undefined),
    });

    const imageProvider = provider(payload, "image-description", "openai-codex");
    expect(imageProvider).toMatchObject({
      usable: true,
      accountKind: "subscription",
      default: recommended!.id,
    });
    expect(imageProvider.rows.map((row) => row.id)).toEqual(codexImageRows.map((entry) => entry.id));

    const imageLists = payload.purposes["image-description"].lists;
    expect(imageLists?.routable.find((row) => row.provider === "openai-codex")).toMatchObject({
      key: `openai-codex/${recommended!.id}`,
      accountKind: "subscription",
      billing: "in_your_plan",
      usable: true,
    });
    const offeredImageKeys = (imageLists?.notRoutable ?? [])
      .filter((row) => row.provider === "openai-codex")
      .map((row) => ({ key: row.key, billing: row.billing }));
    expect(offeredImageKeys).toEqual(
      codexImageRows
        .filter((entry) => entry.id !== recommended!.id)
        .map((entry) => ({ key: `openai-codex/${entry.id}`, billing: "in_your_plan" })),
    );

    const pdfLists = payload.pdfReading?.lists;
    expect(pdfLists?.routable.find((row) => row.provider === "openai-codex")).toMatchObject({
      key: `openai-codex/${recommended!.id}`,
      accountKind: "subscription",
      billing: "in_your_plan",
      usable: true,
    });
    const offeredPdfKeys = (pdfLists?.notRoutable ?? [])
      .filter((row) => row.provider === "openai-codex")
      .map((row) => ({ key: row.key, billing: row.billing }));
    expect(offeredPdfKeys).toEqual(
      codexImageRows
        .filter((entry) => entry.id !== recommended!.id)
        .map((entry) => ({ key: `openai-codex/${entry.id}`, billing: "in_your_plan" })),
    );
  });
});

describe("models.purposes: judgement choices on the real catalogue", () => {
  it("offers a chat model graded judgement-limited as a choice and as its provider's default, so its key alone gives a judge", () => {
    const refs = curatedJudgementOptInRefs();
    expect(refs.length).toBeGreaterThan(0);
    const [providerId, ...rest] = (refs[0] ?? "").split("/");
    const id = rest.join("/");
    const payload = modelPurposesPayload({
      ...deps({ connected: [providerId ?? ""] }),
      judgementProviders: () => [providerId ?? ""],
    });
    const entry = provider(payload, "judgement", providerId ?? "");
    expect(entry.rows.map((row) => row.id)).toContain(id);
    expect(entry.default).toBe(id);
  });
});

describe("models.purposes: per-model row billing on a real store", () => {
  const claudePdfIds = () =>
    curatedRowsForProvider("anthropic")
      .filter((row) => Boolean(row.api) && (row.input.includes("document") || row.input.includes("image")))
      .map((row) => row.id);

  async function runWithPdfStore(
    copyPlace: "not_routable" | "routable",
    options?: { paidExtra?: "on" | "off"; freeServedModel?: boolean },
  ) {
    const ids = claudePdfIds();
    expect(ids.length).toBeGreaterThanOrEqual(2);
    const [servedModel, otherModel] = ids as [string, string];

    return await withStateDirEnv("model-purposes-row-billing-", async ({ tempRoot }) => {
      const prevConfig = process.env.PLAYER_ONE_CONFIG_PATH;
      process.env.PLAYER_ONE_CONFIG_PATH = `${tempRoot}/1p.json`;
      clearConfigCache();
      setRoutingDbPathForTests(`${tempRoot}/routing.db`);
      setProvidersDbPathForTests(`${tempRoot}/providers.db`);
      setRuntimeConfigSnapshot({ plugins: { enabled: false } } as PlayerOneConfig);
      clearRuntimeAuthProfileStoreSnapshots();
      clearModelPurposesCacheForTests();
      try {
        const store: AuthProfileStore = {
          version: 1,
          profiles: {
            "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "sk-router-fixture" }, // secret-scan-ok
            "anthropic:key": { type: "api_key", provider: "anthropic", key: "sk-ant-fixture" }, // secret-scan-ok
            "anthropic:via:cliproxy:plan": {
              type: "api_key",
              provider: "anthropic",
              key: "sk-router-fixture", // secret-scan-ok
              accountKind: "subscription",
              servedKinds: ["chat", "image-description", "pdf-reading"],
              servedModels: [servedModel],
              ...(options?.paidExtra ? { metadata: { paidExtra: options.paidExtra } } : {}),
              via: {
                adapter: "cliproxy",
                connectionProfileId: "cliproxy:default",
                prefix: "plan",
                ref: "plan.json",
                label: "CLIProxyAPI",
              },
            },
          },
          ...(options?.freeServedModel
            ? {
                ownerBilling: {
                  "anthropic:via:cliproxy:plan": {
                    models: {
                      [servedModel]: { mode: "free", by: "operator", at: "2026-12-01T00:00:00.000Z" },
                    },
                  },
                },
              }
            : {}),
          accountPlace: {
            "anthropic:key": "not_routable",
            "anthropic:via:cliproxy:plan": copyPlace,
          },
          accountKindPlaces: {
            "anthropic:key": { places: { "pdf-reading": "not_routable" } },
            "anthropic:via:cliproxy:plan": { places: { "pdf-reading": copyPlace } },
          },
        };
        saveAuthProfileStore(store);
        clearRuntimeAuthProfileStoreSnapshots();
        clearModelPurposesCacheForTests();

        const payload = modelPurposesPayload();
        const lists = payload.pdfReading?.lists;
        const allRows = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])];
        return {
          servedRow: allRows.find((row) => row.key === `anthropic/${servedModel}`),
          otherRow: allRows.find((row) => row.key === `anthropic/${otherModel}`),
        };
      } finally {
        clearRuntimeConfigSnapshot();
        clearRuntimeAuthProfileStoreSnapshots();
        clearModelPurposesCacheForTests();
        closeRoutingStore();
        setRoutingDbPathForTests(null);
        closeProvidersStore();
        setProvidersDbPathForTests(null);
        clearConfigCache();
        if (prevConfig === undefined) {
          delete process.env.PLAYER_ONE_CONFIG_PATH;
        } else {
          process.env.PLAYER_ONE_CONFIG_PATH = prevConfig;
        }
      }
    });
  }

  async function runWithEmbeddingStore(
    profiles: AuthProfileStore["profiles"],
    rowKey: string,
    ownerBilling?: AuthProfileStore["ownerBilling"],
  ) {
    return await withStateDirEnv("model-purposes-embed-billing-", async ({ tempRoot }) => {
      const prevConfig = process.env.PLAYER_ONE_CONFIG_PATH;
      process.env.PLAYER_ONE_CONFIG_PATH = `${tempRoot}/1p.json`;
      clearConfigCache();
      setRoutingDbPathForTests(`${tempRoot}/routing.db`);
      setProvidersDbPathForTests(`${tempRoot}/providers.db`);
      setRuntimeConfigSnapshot({ plugins: { enabled: false } } as PlayerOneConfig);
      clearRuntimeAuthProfileStoreSnapshots();
      clearModelPurposesCacheForTests();
      try {
        saveAuthProfileStore({ version: 1, profiles, ...(ownerBilling ? { ownerBilling } : {}) });
        await writeKindOrder("embedding", [rowKey]);
        clearRuntimeAuthProfileStoreSnapshots();
        clearModelPurposesCacheForTests();

        const payload = modelPurposesPayload();
        const lists = payload.purposes.embedding.lists;
        const allRows = [...(lists?.routable ?? []), ...(lists?.notRoutable ?? [])];
        return allRows.find((row) => row.key === rowKey);
      } finally {
        clearRuntimeConfigSnapshot();
        clearRuntimeAuthProfileStoreSnapshots();
        clearModelPurposesCacheForTests();
        closeRoutingStore();
        setRoutingDbPathForTests(null);
        closeProvidersStore();
        setProvidersDbPathForTests(null);
        clearConfigCache();
        if (prevConfig === undefined) {
          delete process.env.PLAYER_ONE_CONFIG_PATH;
        } else {
          process.env.PLAYER_ONE_CONFIG_PATH = prevConfig;
        }
      }
    });
  }

  it("answers an agent's chat with the lists its own account pool gives, and a page with Default Pool's", async () => {
    await withStateDirEnv("model-purposes-pool-", async ({ tempRoot }) => {
      setRoutingDbPathForTests(`${tempRoot}/routing.db`);
      setProvidersDbPathForTests(`${tempRoot}/providers.db`);
      setRuntimeConfigSnapshot({ plugins: { enabled: false } } as PlayerOneConfig);
      const session = "agent:main:pool-chat";
      const release = holdRunTurnOrigin("run-pool", { origin: "operator", passedOn: true }, session, {
        unattended: false,
        outside: false,
        poolId: "g1",
      });
      try {
        saveAuthProfileStore({
          version: 1,
          profiles: { "openai:g1": { type: "api_key", provider: "openai", key: "sk-openai-fixture" } }, // secret-scan-ok
        });
        const pool = { strategy: { kind: "inherit" as const } };
        writeAccountPool({ ...pool, id: "default", name: "Default Pool", isDefault: true, accountOrder: [] });
        writeAccountPool({ ...pool, id: "g1", name: "G1", isDefault: false, accountOrder: ["openai:g1"] });
        clearRuntimeAuthProfileStoreSnapshots();
        clearModelPurposesCacheForTests();
        const usable = (params: Record<string, unknown>, scopes: string[]) => {
          const answers: Array<ReturnType<typeof modelPurposesPayload>> = [];
          void modelPurposesHandlers["models.purposes"]({
            params,
            client: { connect: { scopes } },
            respond: (_ok: boolean, answer: ReturnType<typeof modelPurposesPayload>) => {
              answers.push(answer);
            },
          } as never);
          const rows = answers[0]?.pdfReading?.lists?.routable ?? [];
          return rows.some((row) => row.provider === "openai" && row.usable);
        };
        const caller = { callerSessionKey: session, callerRunId: "run-pool" };
        expect(usable(caller, ["operator.admin"])).toBe(true);
        // The page's answer, before and after, is Default Pool's: the chat's never lands in the shared cache.
        expect(usable({}, ["operator.admin"])).toBe(false);
        // A connection without the owner's authority can't name a chat.
        expect(usable(caller, [READ_SCOPE])).toBe(false);
      } finally {
        release();
        clearRuntimeConfigSnapshot();
        clearRuntimeAuthProfileStoreSnapshots();
        clearModelPurposesCacheForTests();
        closeRoutingStore();
        setRoutingDbPathForTests(null);
        closeProvidersStore();
        setProvidersDbPathForTests(null);
      }
    });
  });

  it("rates PDF rows by the accounts that serve each model when a key and a plan copy are both off", async () => {
    const { servedRow, otherRow } = await runWithPdfStore("not_routable");
    expect(servedRow).toMatchObject({ accountKind: "subscription", billing: "in_your_plan" });
    expect(otherRow).toMatchObject({ accountKind: "api", billing: "pay_per_use" });
  });

  it("rates PDF rows by the accounts that serve each model when the plan copy is already on for PDFs", async () => {
    const { servedRow, otherRow } = await runWithPdfStore("routable");
    expect(servedRow).toMatchObject({ accountKind: "subscription", billing: "in_your_plan" });
    expect(otherRow).toMatchObject({ accountKind: "api", billing: "pay_per_use" });
  });

  it("rates a PDF row as billable when a router copy draws paid extra usage and marks the model free", async () => {
    const { servedRow } = await runWithPdfStore("not_routable", { paidExtra: "on", freeServedModel: true });
    expect(servedRow?.billing).not.toBe("free");
    expect(servedRow?.billing).toBe("pay_per_use");
  });

  it("rates a local embedding provider whose active accounts hold local stand-in keys as free", async () => {
    const row = await runWithEmbeddingStore(
      { "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } },
      "ollama/nomic-embed-text",
    );
    expect(row).toMatchObject({ key: "ollama/nomic-embed-text", billing: "free" });
    expect(row?.accountKind).toBeUndefined();
  });

  it("rates a model a local Ollama passes on to Ollama Cloud as pay per use", async () => {
    const row = await runWithEmbeddingStore(
      { "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } },
      "ollama/example-embed:cloud",
    );
    // Only how it bills. Which account the page asks about comes with #2607.
    expect(row).toMatchObject({ key: "ollama/example-embed:cloud", billing: "pay_per_use" });
  });

  it("rates a custom embedding provider with a real API key as pay per use", async () => {
    const row = await runWithEmbeddingStore(
      { "custom-embed:default": { type: "api_key", provider: "custom-embed", key: "sk-custom-fixture" } }, // secret-scan-ok
      "custom-embed/my-embed",
    );
    expect(row).toMatchObject({ key: "custom-embed/my-embed", accountKind: "api", billing: "pay_per_use" });
  });

  it("rates a custom embedding provider with a secret-reference marker key as pay per use", async () => {
    const row = await runWithEmbeddingStore(
      { "custom-embed:default": { type: "api_key", provider: "custom-embed", key: "secretref-managed" } }, // secret-scan-ok
      "custom-embed/my-embed",
    );
    expect(row).toMatchObject({ key: "custom-embed/my-embed", accountKind: "api", billing: "pay_per_use" });
  });

  it("rates a local embedding provider as pay per use when owner billing sets pay per use on the connection", async () => {
    const row = await runWithEmbeddingStore(
      { "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } },
      "ollama/nomic-embed-text",
      {
        "ollama:default": {
          default: { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" },
        },
      },
    );
    expect(row).toMatchObject({ key: "ollama/nomic-embed-text", accountKind: "api", billing: "pay_per_use" });
  });

  it("rates a local embedding model as pay per use when owner billing sets pay per use on that model", async () => {
    const row = await runWithEmbeddingStore(
      { "ollama:default": { type: "api_key", provider: "ollama", key: "ollama-local" } },
      "ollama/nomic-embed-text",
      {
        "ollama:default": {
          models: {
            "nomic-embed-text": { mode: "pay_per_use", by: "operator", at: "2026-12-01T00:00:00.000Z" },
          },
        },
      },
    );
    expect(row).toMatchObject({ key: "ollama/nomic-embed-text", accountKind: "api", billing: "pay_per_use" });
  });

  it("rates a Vault-backed Ollama embedding connection as pay per use", async () => {
    const row = await runWithEmbeddingStore(
      {
        "ollama:default": {
          type: "api_key",
          provider: "ollama",
          keyRef: { source: "vault", provider: "player-one", id: "vault-item-fixture" },
        },
      },
      "ollama/nomic-embed-text",
    );
    expect(row).toMatchObject({ key: "ollama/nomic-embed-text", accountKind: "api", billing: "pay_per_use" });
  });
});
