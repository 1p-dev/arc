/**
 * The UI's `models.purposes` fixture (ui/src/test/fixtures/model-purposes.json)
 * is this RPC's own answer on the fixture catalogue, with the fake accounts
 * below, so the admin model pages' tests draw exactly the shape the runtime
 * sends and name only fixture models. When the answer changes, regenerate the
 * file: `UPDATE_UI_FIXTURE=1 npx vitest run <this file>` from runtime/.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fixtureModel, installFixtureCatalogue } from "../../../test/helpers/models.js";
import { accountKindForCredential } from "../../agents/account-plan-predicate.js";
import { type ListedKind, resolveKindOrder } from "../../agents/routing/kind-resolver.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MediaUnderstandingProvider } from "../../media-understanding/types.js";
import type { PluginWebSearchProviderEntry, SpeechProviderPlugin } from "../../plugins/types.js";
import { kindPicksFromConfig } from "../kind-lists-seed.js";
import { modelPurposesPayload } from "./model-purposes.js";

const UI_FIXTURE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../../ui/src/test/fixtures/model-purposes.json",
);

// The fixture's providers, by the part each plays on the pages.
const IMAGE = "player-one-fixture-l2"; // connected, two image rows, one marked for image description
const API = "player-one-fixture-api"; // image rows, but no account: greyed out
const KINDS = "player-one-fixture-l6"; // connected, with a voice key; speech, transcription, realtime and embedding rows
const SEARCH = "player-one-fixture-l3"; // connected, a row marked for web search, which it searches on
const JUDGE = "player-one-fixture-media"; // connected, a judgment row

function media(id: string, can: "image" | "audio"): MediaUnderstandingProvider {
  return {
    id,
    ...(can === "image"
      ? { describeImage: async () => ({ text: "" }) }
      : { transcribeAudio: async () => ({ text: "" }) }),
  } as unknown as MediaUnderstandingProvider;
}

/** A search provider on `connection`'s connection, or a keyless one with none. */
function search(id: string, pluginId: string, connection?: string): PluginWebSearchProviderEntry {
  return {
    id,
    pluginId,
    label: `Fixture ${id}`,
    ...(connection ? { connection } : {}),
  } as unknown as PluginWebSearchProviderEntry;
}

// `memorySearch` is the retired embedding setting: the upgrade seed reads it from the config as stored.
const cfg = {
  agents: {
    defaults: {
      imageModel: `${IMAGE}/l2-flagship`,
      memorySearch: { provider: KINDS },
      // A saved speech pick, and a narration pick the catalogue superseded.
      voiceModels: { speech: { [KINDS]: "speech-classic" }, narration: { [KINDS]: "speech-old" } },
    },
  },
} as unknown as PlayerOneConfig;

/**
 * The fixture catalogue has no video row, so the Video list's answer is written here by hand, in the shape the
 * runtime sends for a provider that describes video.
 */
const VIDEO_DESCRIPTION = {
  providers: [
    {
      provider: JUDGE,
      rows: [{ id: "media-video", name: "Fixture Media Video" }],
      default: "media-video",
      usable: true,
      accountKind: "api",
    },
  ],
  lists: {
    routable: [
      {
        key: `${JUDGE}/media-video`,
        provider: JUDGE,
        id: "media-video",
        name: "Fixture Media Video",
        accountKind: "api",
        usable: true,
        placed: false,
      },
    ],
    notRoutable: [],
    customised: false,
  },
};

function fixturePayload() {
  const connected = new Set([IMAGE, KINDS, SEARCH, JUDGE]);
  const payload = modelPurposesPayload({
    cfg,
    // The old one-pick settings are read into the media kinds' lists, as the upgrade seed does.
    kindSources: (kind: ListedKind) => ({
      stored: () => ({
        routable: kindPicksFromConfig(cfg)
          .filter((pick) => pick.kind === kind)
          .flatMap((pick) => pick.keys),
        notRoutable: [],
      }),
      providerOrder: () => [],
      ignored: () => new Set<string>(),
    }),
    // Image generation: one image row on the fixture's specialist provider, whose connection serves.
    imageGenerationOrder: () =>
      resolveKindOrder({
        kind: "judgement",
        rows: [{ key: `${JUDGE}/media-image`, provider: JUDGE }],
        stored: { routable: [], notRoutable: [] },
        facts: { providerOrder: [] },
      }),
    imageGenerationAccess: () => ({ ok: true }),
    hasProviderAuth: (provider) => connected.has(provider),
    isSwitchedOff: () => false,
    connectionAccess: (provider) =>
      connected.has(provider) ? { usable: true } : { usable: false, reason: "not-connected" },
    mediaProviders: () => [media(IMAGE, "image"), media(API, "image"), media(KINDS, "audio")],
    platformProviders: () => [],
    voiceProviders: () => [KINDS],
    // The Spoken replies list: the fixture's voice provider on its connection, and the free voice that needs none.
    speechProviders: () =>
      [
        { id: "fixture-voice", label: "Fixture Voice", connection: KINDS },
        { id: "microsoft", label: "Microsoft" },
      ] as unknown as SpeechProviderPlugin[],
    embeddingAdapters: () => [KINDS],
    // The Live voice list: the fixture's one voice provider, whose connection serves a live call.
    liveVoiceOrder: () =>
      resolveKindOrder({
        kind: "live-voice",
        rows: [{ key: KINDS, provider: KINDS }],
        stored: { routable: [], notRoutable: [] },
        facts: { providerOrder: [] },
      }),
    judgementProviders: () => [JUDGE],
    webSearchProviders: () => [
      search("fixture-search", SEARCH, SEARCH),
      search("fixture-keyless", "fixture-keyless"),
      search("fixture-keyed", "fixture-keyed", "fixture-keyed"),
    ],
    judgementOrder: () =>
      resolveKindOrder({
        kind: "judgement",
        rows: [{ key: `${JUDGE}/${fixtureModel("media-judge").id}`, provider: JUDGE }],
        stored: { routable: [], notRoutable: [] },
        facts: { providerOrder: [] },
      }),
    webSearchOrder: (_cfg, plugins) =>
      resolveKindOrder({
        kind: "judgement",
        rows: plugins.map((plugin) => ({
          key: plugin.id,
          provider: plugin.connection ?? plugin.id,
          tier: plugin.connection ? 0 : 1,
        })),
        stored: { routable: [], notRoutable: [] },
        facts: {
          providerOrder: [],
          providerBlock: (row) =>
            connected.has(row.provider) || row.provider === "fixture-keyless" ? undefined : "not-connected",
        },
      }),
    // Each provider's kind as its catalogue file gives it to an account that states nothing (no store is read).
    accountKind: (provider) => accountKindForCredential(provider, undefined),
  });
  return { ...payload, purposes: { ...payload.purposes, "video-description": VIDEO_DESCRIPTION } };
}

describe("the UI's models.purposes fixture", () => {
  let restore: (() => void) | undefined;
  beforeEach(() => {
    restore = installFixtureCatalogue();
  });
  afterEach(() => {
    restore?.();
  });

  it("is this RPC's answer on the fixture catalogue", () => {
    const expected = `${JSON.stringify(fixturePayload(), null, 2)}\n`;
    if (process.env.UPDATE_UI_FIXTURE === "1") {
      fs.writeFileSync(UI_FIXTURE, expected);
    }
    expect(fs.readFileSync(UI_FIXTURE, "utf8"), "regenerate with UPDATE_UI_FIXTURE=1").toBe(expected);
  });
});
