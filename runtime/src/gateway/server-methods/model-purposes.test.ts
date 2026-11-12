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
import { speaksOnLiveCalls, VOICE_CALL_PROVIDERS } from "../../canon/voice-speech-models.js";
import { curatedJudgementOptInRefs } from "../../catalog/curated-models.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS } from "../../media-understanding/bundled-providers.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import type { PluginWebSearchProviderEntry } from "../../plugins/types.js";
import { READ_SCOPE, resolveRequiredOperatorScopeForMethod } from "../method-scopes.js";
import { listGatewayMethods } from "../server-methods-list.js";
import { coreGatewayHandlers } from "../server-methods.js";
import {
  MODEL_PURPOSES,
  type ModelPurposesDeps,
  type ModelPurposesPayload,
  modelPurposesHandlers,
  modelPurposesPayload,
  type PurposeProvider,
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

function searchPlugin(
  id: string,
  pluginId: string,
  opts: { keyless?: boolean; key?: string; account?: boolean } = {},
): PluginWebSearchProviderEntry {
  return {
    id,
    pluginId,
    label: `Search ${id}`,
    envVars: [],
    requiresCredential: opts.keyless ? false : undefined,
    getCredentialValue: () => opts.key,
    // What Kimi's provider answers when a Kimi API account is connected.
    ...(opts.account === undefined ? {} : { hasConnectedAccount: () => opts.account }),
  } as unknown as PluginWebSearchProviderEntry;
}

function deps(
  overrides: Partial<ModelPurposesDeps> & { cfg?: PlayerOneConfig; connected?: string[] } = {},
): ModelPurposesDeps {
  const connected = new Set(overrides.connected ?? [IMAGE, API, KINDS, SEARCH, JUDGE]);
  const isSwitchedOff = overrides.isSwitchedOff ?? (() => false);
  return {
    // What the provider access seam answers: connected and not switched off is usable.
    connectionAccess: (provider) =>
      !connected.has(provider)
        ? { usable: false, reason: "not-connected" }
        : isSwitchedOff(provider)
          ? { usable: false, reason: "switched-off" }
          : { usable: true },
    cfg: overrides.cfg ?? {},
    hasProviderAuth: (provider) => connected.has(provider),
    isSwitchedOff: () => false,
    voiceKeyProviders: () => new Set([KINDS]),
    mediaProviders: () => [
      mediaProvider(IMAGE, ["image"]),
      mediaProvider(API, ["image"]),
      mediaProvider(KINDS, ["audio"]),
    ],
    platformProviders: () => [],
    voiceProviders: () => [KINDS],
    memoryEmbeddingProviders: () => [KINDS],
    judgementProviders: () => [JUDGE],
    webSearchProviders: () => [
      searchPlugin("fixture-search", SEARCH, { key: "set" }),
      searchPlugin("keyless", "keyless", { keyless: true }),
    ],
    activeWebSearchProvider: () => undefined,
    ...overrides,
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
      expect(read(superseded.ref, superseded.provider)).toEqual({
        saved: superseded.id,
        row: superseded.successor.id,
        status: "replaced",
      });
      expect(read(removed.ref, removed.provider)).toEqual({ saved: removed.id, status: "not-offered" });
    });

    it("says a hand-made tools.media.image list decides first", () => {
      const cfg = {
        tools: { media: { image: { models: [{ provider: IMAGE, model: fixtureModel("l2-flagship").id }] } } },
      } as PlayerOneConfig;
      expect(modelPurposesPayload(deps({ cfg })).purposes["image-description"].custom).toBe(true);
      expect(modelPurposesPayload(deps()).purposes["image-description"].custom).toBeUndefined();
    });
  });

  describe("transcription of files", () => {
    it("lists a transcriber's rows with whether each streams, and its file default", () => {
      const entry = provider(modelPurposesPayload(deps()), "transcription", KINDS);
      expect(entry.rows).toEqual([
        expect.objectContaining({ id: "transcribe-live", realtime: true }),
        expect.objectContaining({ id: "transcribe-file", realtime: false }),
      ]);
      expect(entry.default).toBe("transcribe-file");
    });

    it("reads one configured entry as the choice, a superseded model as its successor", () => {
      const cfg = {
        tools: { media: { audio: { models: [{ provider: KINDS, model: "transcribe-old" }] } } },
      } as PlayerOneConfig;
      expect(provider(modelPurposesPayload(deps({ cfg })), "transcription", KINDS).current).toEqual({
        saved: "transcribe-old",
        row: "transcribe-file",
        status: "replaced",
      });
    });

    it("reads an entry with no model as the provider's default", () => {
      const cfg = { tools: { media: { audio: { models: [{ provider: KINDS }] } } } } as PlayerOneConfig;
      expect(provider(modelPurposesPayload(deps({ cfg })), "transcription", KINDS).current).toMatchObject({
        row: "transcribe-file",
        status: "current",
      });
    });

    it("lists the platform's voice provider first as Player One Provider, Included, in effect while nothing is chosen", () => {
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
        label: "Player One Provider",
        accountKind: "included",
        usable: true,
        current: { row: "transcribe-file", status: "current" },
      });
      // A CLI entry is not a provider choice, so Player One Provider stays in effect.
      const cli = {
        tools: { media: { audio: { models: [{ type: "cli", command: "transcribe" }] } } },
      } as PlayerOneConfig;
      const withCli = modelPurposesPayload(deps({ cfg: cli, platformProviders: () => [KINDS], connected: [] }));
      expect(provider(withCli, "transcription", KINDS).current).toMatchObject({ status: "current" });
    });

    it("an explicit choice wins over Player One Provider", () => {
      const cfg = { tools: { media: { audio: { models: [{ provider: API }] } } } } as PlayerOneConfig;
      const media = () => [mediaProvider(API, ["audio"]), mediaProvider(KINDS, ["audio"])];
      const payload = modelPurposesPayload(deps({ cfg, platformProviders: () => [KINDS], mediaProviders: media }));
      expect(provider(payload, "transcription", KINDS).current).toBeUndefined();
    });

    it("never lists Player One Provider without the platform's key, and never as an operator's unconnected account", () => {
      const media = () => [mediaProvider("player-one-voice", ["audio"]), mediaProvider(KINDS, ["audio"])];
      const payload = modelPurposesPayload(deps({ mediaProviders: media }));
      expect(payload.purposes.transcription.providers.map((entry) => entry.provider)).not.toContain("player-one-voice");
    });

    it("offers a transcriber that runs on its voice key when the key is there, as an API key", () => {
      // KINDS stands in for ElevenLabs: no account, a voice key, and a transcriber that runs on it.
      const media = () => [{ ...mediaProvider(KINDS, ["audio"]), transcribesOnVoiceKey: true as const }];
      const onKey = modelPurposesPayload(
        deps({ connected: [], mediaProviders: media, accountKind: () => "subscription" }),
      );
      expect(provider(onKey, "transcription", KINDS)).toMatchObject({ usable: true, accountKind: "api" });
      expect(provider(onKey, "transcription", KINDS)).not.toHaveProperty("reason");

      const noKey = modelPurposesPayload(
        deps({ connected: [], mediaProviders: media, voiceKeyProviders: () => new Set() }),
      );
      expect(provider(noKey, "transcription", KINDS)).toMatchObject({ usable: false, reason: "not-connected" });
    });

    it("a voice key connects no transcriber that does not run on one", () => {
      const payload = modelPurposesPayload(deps({ connected: [] }));
      expect(provider(payload, "transcription", KINDS)).toMatchObject({ usable: false, reason: "not-connected" });
    });

    it("a transcriber with an account of its own is labelled by that account, voice key or not", () => {
      const media = () => [{ ...mediaProvider(KINDS, ["audio"]), transcribesOnVoiceKey: true as const }];
      const payload = modelPurposesPayload(deps({ mediaProviders: media, accountKind: () => "subscription" }));
      expect(provider(payload, "transcription", KINDS)).toMatchObject({ usable: true, accountKind: "subscription" });
    });

    it("calls a list of several entries, or a CLI entry, custom", () => {
      const several = {
        tools: { media: { audio: { models: [{ provider: KINDS }, { type: "cli", command: "transcribe" }] } } },
      } as PlayerOneConfig;
      const answer = modelPurposesPayload(deps({ cfg: several })).purposes.transcription;
      expect(answer.custom).toBe(true);
      expect(answer.providers.every((entry) => entry.current === undefined)).toBe(true);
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
      const stated = deps({ voiceProviders: () => [KINDS, STATED], voiceKeyProviders: () => new Set([KINDS, STATED]) });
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

    it("needs the provider's own voice key: no key when only its chat account is connected", () => {
      const noVoiceKey = deps({ voiceKeyProviders: () => new Set() });
      expect(provider(modelPurposesPayload(noVoiceKey), "speech", KINDS)).toMatchObject({
        usable: false,
        reason: "no-key",
      });
      const nothing = deps({ voiceKeyProviders: () => new Set(), connected: [] });
      expect(provider(modelPurposesPayload(nothing), "speech", KINDS)).toMatchObject({
        usable: false,
        reason: "not-connected",
      });
      expect(provider(modelPurposesPayload(deps()), "speech", KINDS)).toMatchObject({ usable: true });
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

    it("reads memory search's provider and model, a spelling as its row and no model as the default", () => {
      const read = (model?: string) =>
        provider(
          modelPurposesPayload(
            deps({
              cfg: {
                agents: { defaults: { memorySearch: { provider: KINDS, ...(model ? { model } : {}) } } },
              },
            }),
          ),
          "embedding",
          KINDS,
        ).current;
      expect(read("embed-text-v1")).toEqual({ saved: "embed-text-v1", row: "embed-text", status: "current" });
      expect(read()).toEqual({ saved: "embed-text", row: "embed-text", status: "current" });
      expect(read("embed-old")).toEqual({ saved: "embed-old", row: "embed-text", status: "replaced" });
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

    it("calls a custom provider connection custom, as it does a local model", () => {
      const custom = { agents: { defaults: { memorySearch: { provider: "my-embedder", model: "bge-m3" } } } };
      expect(modelPurposesPayload(deps({ cfg: custom })).purposes.embedding.custom).toBe(true);
      const adapter = { agents: { defaults: { memorySearch: { provider: KINDS } } } };
      expect(modelPurposesPayload(deps({ cfg: adapter })).purposes.embedding.custom).toBeUndefined();
    });

    it("calls a local model custom, and shows nothing as chosen on auto", () => {
      const local = { agents: { defaults: { memorySearch: { provider: "local" as const } } } };
      expect(modelPurposesPayload(deps({ cfg: local })).purposes.embedding.custom).toBe(true);
      const auto = modelPurposesPayload(deps()).purposes.embedding;
      expect(auto.custom).toBeUndefined();
      expect(auto.providers.every((entry) => entry.current === undefined)).toBe(true);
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

    it("says no key when the provider is connected for chat but has no search key", () => {
      const noKey = deps({ webSearchProviders: () => [searchPlugin("fixture-search", SEARCH)] });
      expect(provider(modelPurposesPayload(noKey), "web-search", SEARCH)).toMatchObject({
        usable: false,
        reason: "no-key",
      });
    });

    // Brave: a search service with no chat provider behind it. Kimi: a search
    // API that runs no model, on a provider (Moonshot) that can be connected for chat.
    it("gives a search provider that runs no model the same reasons, with and without a key", () => {
      const reasons = (connected: string[], keys: { brave?: string; kimi?: string }) => {
        const payload = modelPurposesPayload(
          deps({
            connected,
            webSearchProviders: () => [
              searchPlugin("brave", "brave", { key: keys.brave }),
              searchPlugin("kimi", "moonshot", { key: keys.kimi }),
            ],
          }),
        );
        return {
          brave: provider(payload, "web-search", "brave"),
          kimi: provider(payload, "web-search", "kimi"),
        };
      };

      const withKeys = reasons(["moonshot"], { brave: "set", kimi: "set" });
      // Each reads a search key of its own: an API key, which says "API" with or without a catalogue file.
      expect(withKeys.brave).toEqual({
        provider: "brave",
        label: "Search brave",
        rows: [],
        usable: true,
        accountKind: "api",
      });
      expect(withKeys.kimi).toEqual({
        provider: "kimi",
        label: "Search kimi",
        rows: [],
        usable: true,
        accountKind: "api",
      });

      const connectedNoKeys = reasons(["moonshot"], {});
      expect(connectedNoKeys.brave).toMatchObject({ usable: false, reason: "not-connected" });
      expect(connectedNoKeys.kimi).toMatchObject({ rows: [], usable: false, reason: "no-key" });

      const nothing = reasons([], {});
      expect(nothing.brave).toMatchObject({ usable: false, reason: "not-connected" });
      expect(nothing.kimi).toMatchObject({ usable: false, reason: "not-connected" });
    });

    // #850: Kimi searches on the connected Kimi API account, so the account is its search key.
    it("counts a connected account its search runs on as the search key", () => {
      const kimi = (account: boolean) =>
        provider(
          modelPurposesPayload(
            deps({
              connected: ["moonshot"],
              webSearchProviders: () => [searchPlugin("kimi", "moonshot", { account })],
            }),
          ),
          "web-search",
          "kimi",
        );

      expect(kimi(true)).toEqual({
        provider: "kimi",
        label: "Search kimi",
        rows: [],
        usable: true,
        accountKind: "api",
      });
      expect(kimi(false)).toMatchObject({ usable: false, reason: "no-key" });
    });

    it("reads the configured provider and model, and reports the provider in effect", () => {
      const cfg = { tools: { web: { search: { provider: "fixture-search" } } } } as PlayerOneConfig;
      const payload = modelPurposesPayload(deps({ cfg, activeWebSearchProvider: () => "fixture-search" }));
      expect(provider(payload, "web-search", SEARCH).current).toEqual({
        saved: "named-small",
        row: "named-small",
        status: "current",
      });
      expect(payload.purposes["web-search"].active).toBe("fixture-search");
      expect(payload.purposes["web-search"].configured).toBe("fixture-search");
    });

    it("reports a configured search provider that runs no model, which no row can show", () => {
      const cfg = { tools: { web: { search: { provider: "keyless" } } } } as PlayerOneConfig;
      const answer = modelPurposesPayload(deps({ cfg })).purposes["web-search"];
      expect(answer.configured).toBe("keyless");
      expect(answer.providers.every((entry) => entry.current === undefined)).toBe(true);
      expect(modelPurposesPayload(deps()).purposes["web-search"].configured).toBeUndefined();
    });
  });

  describe("judgement", () => {
    it("lists the judgement rows of providers the judge can call, and honours the Providers page switch", () => {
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

    it("reads the installation's judgement model as the judge does: current, successor, or not offered", () => {
      const judge = fixtureModel("media-judge");
      const read = (judgementModel: string) =>
        provider(modelPurposesPayload(deps({ cfg: { agents: { defaults: { judgementModel } } } })), "judgement", JUDGE)
          .current;
      expect(read(judge.ref)).toEqual({ saved: judge.id, row: judge.id, status: "current" });
      expect(read(`${JUDGE}/fixture-judge-legacy`)).toEqual({
        saved: "fixture-judge-legacy",
        row: judge.id,
        status: "replaced",
      });
      expect(read(`${JUDGE}/media-judge-unlisted`)).toEqual({ saved: "media-judge-unlisted", status: "not-offered" });
      // A choice on another provider says nothing about this one.
      expect(read("player-one-fixture-judge-elsewhere/judge-x")).toBeUndefined();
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

  it("gives a use that reads a key of its own the key's kind, an API key, whatever the chat accounts are", () => {
    const payload = modelPurposesPayload(deps({ accountKind: () => "subscription" }));
    expect(provider(payload, "speech", KINDS).accountKind).toBe("api");
    expect(provider(payload, "realtime-transcription", KINDS).accountKind).toBe("api");
    expect(provider(payload, "web-search", SEARCH).accountKind).toBe("api");
    // A search service that needs no key has no account, so no kind.
    expect(provider(payload, "web-search", "keyless")).not.toHaveProperty("accountKind");
  });

  it("calls a search service the catalogue has no file for API when it reads a key of its own", () => {
    const payload = modelPurposesPayload(
      deps({ webSearchProviders: () => [searchPlugin("custom-search", "custom-search", { key: "set" })] }),
    );
    expect(provider(payload, "web-search", "custom-search").accountKind).toBe("api");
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
  it("offers xAI and ElevenLabs for files only when connected: xAI by its account, ElevenLabs by its voice key", () => {
    const media = () => [...BUNDLED_MEDIA_UNDERSTANDING_PROVIDERS];
    const nothing = modelPurposesPayload({
      ...deps({ connected: [] }),
      mediaProviders: media,
      voiceKeyProviders: () => new Set(),
    });
    for (const id of ["xai", "elevenlabs"]) {
      expect(provider(nothing, "transcription", id)).toMatchObject({
        usable: false,
        reason: "not-connected",
        default: realCatalogue.kindDefault("transcription", id, "transcription").id,
      });
    }

    const connected = modelPurposesPayload({
      ...deps({ connected: ["xai"] }),
      mediaProviders: media,
      voiceKeyProviders: () => new Set(["elevenlabs"]),
      // An xAI sign-in; ElevenLabs has no account, only the voice key.
      accountKind: (id) => (id === "xai" ? accountKindForCredential(id, { type: "oauth" }) : undefined),
    });
    expect(provider(connected, "transcription", "xai")).toMatchObject({ usable: true, accountKind: "subscription" });
    expect(provider(connected, "transcription", "elevenlabs")).toMatchObject({ usable: true, accountKind: "api" });
    expect(provider(connected, "transcription", "elevenlabs").rows.map((row) => row.id)).toEqual(
      realCatalogue.kindRows("transcription", "elevenlabs").map((row) => row.id),
    );
  });

  it("lists each voice call provider's catalogue rows and defaults", () => {
    const payload = modelPurposesPayload({
      ...deps({ connected: [] }),
      voiceProviders: () => VOICE_CALL_PROVIDERS,
      voiceKeyProviders: () => new Set(),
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

  it("marks a spoken-reply row a live call cannot speak with, and only on the spoken-reply list", () => {
    const payload = modelPurposesPayload({
      ...deps({ connected: [] }),
      voiceProviders: () => VOICE_CALL_PROVIDERS,
      voiceKeyProviders: () => new Set(),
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
