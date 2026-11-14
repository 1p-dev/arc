/**
 * `models list kind=...` lists the models for every job besides chatting, as
 * the admin model pages list them: the purposes answer is `models.purposes`
 * (faked here, since its own tests pin how it is built), and the tool adds the
 * price, the grades of chat-model rows, the retirement date and the voice
 * filters from the catalogue in hand. Fixture rows only.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { curatedModelGrades } from "../../catalog/curated-models.js";
import type { ModelPurposesPayload } from "../../gateway/server-methods/model-purposes.js";

const state = vi.hoisted(() => ({
  purposes: {} as Record<string, unknown>,
  catalog: [] as Record<string, unknown>[],
  imageGenerationModel: undefined as string | undefined,
  /** What `image_generate`'s own check answers per provider; absent means no image adapter. */
  imageAccess: {} as Record<string, { ok: true } | { ok: false; reason: "needs-api-key" | "not-connected" }>,
}));

const loopbackRequest = vi.fn(async (method: string): Promise<unknown> => {
  if (method === "models.purposes") {
    return { revision: 1, purposes: state.purposes };
  }
  if (method === "models.list") {
    return { models: state.catalog };
  }
  return {};
});

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string) => loopbackRequest(method) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({
    agents: {
      list: [{ id: "main", default: true }],
      defaults: state.imageGenerationModel ? { imageGenerationModel: state.imageGenerationModel } : {},
    },
  }),
}));

vi.mock("./models-kinds.runtime.js", () => ({
  imageGenerationAccessFor: () => (provider: string) => state.imageAccess[provider],
}));

useFixtureCatalogue();

const { createModelsTool } = await import("./models.js");
const { PURPOSE_KINDS } = await import("./models-kinds.js");
const { MODEL_PURPOSES } = await import("../../gateway/server-methods/model-purposes.js");

const VOICE = "player-one-fixture-l8";
const OTHER_VOICE = "player-one-fixture-am";
const FLAGSHIP = fixtureModel("l7-flagship");
const IMAGE = fixtureModel("media-image");

type ToolResult = Record<string, unknown>;
type Group = { provider: string; usable: boolean; why?: string; models: (string | Record<string, unknown>)[] };

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({ sessionKey: "agent:main:main" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<ToolResult>
  )("call", { action: "list", ...params });
}

const groups = (result: ToolResult) => result.providers as Group[];
/** The first provider's rows: strings in the compact format, objects in the full one. */
const compactRows = (result: ToolResult) => (groups(result)[0]?.models ?? []) as string[];
const fullRows = (result: ToolResult) => (groups(result)[0]?.models ?? []) as Record<string, unknown>[];

beforeEach(() => {
  loopbackRequest.mockClear();
  state.imageGenerationModel = undefined;
  state.imageAccess = {};
  state.catalog = [];
  state.purposes = {
    speech: {
      providers: [
        {
          provider: VOICE,
          rows: [
            {
              id: "l8-speech",
              name: "Fixture Speech",
              voices: ["voice-one", "voice-two", "voice-three"],
              voiceDetails: { "voice-one": { gender: "female", accent: "Fixture", description: "Bright and quick" } },
            },
          ],
          default: "l8-speech",
          usable: true,
          current: { saved: "l8-speech", row: "l8-speech", status: "current" },
        },
        {
          provider: OTHER_VOICE,
          rows: [{ id: "am-speech-fast", name: "Fixture AM Speech Fast" }],
          default: "am-speech-fast",
          usable: false,
          reason: "needs-api-key",
        },
      ],
    },
    "realtime-voice": {
      providers: [
        {
          provider: VOICE,
          rows: [
            {
              id: "l8-live",
              name: "Fixture Live",
              voices: ["voice-one", "voice-two", "voice-three"],
              voiceDetails: {
                "voice-one": { gender: "female", accent: "Fixture" },
                "voice-two": { description: "Calm" },
              },
            },
          ],
          default: "l8-live",
          usable: true,
        },
      ],
    },
    "image-description": {
      providers: [
        {
          provider: FLAGSHIP.provider,
          rows: [{ id: FLAGSHIP.id, name: FLAGSHIP.row.name }],
          default: FLAGSHIP.id,
          usable: true,
        },
      ],
    },
    "web-search": {
      providers: [],
      active: "fixture-search",
      lists: {
        routable: [
          { key: "fixture-search", provider: "fixture-search", name: "Fixture Search", usable: true, placed: false },
          { key: "brave", provider: "brave", name: "Brave", usable: false, placed: true },
        ],
        notRoutable: [{ key: "exa", provider: "exa", name: "Exa", usable: true, placed: true }],
        customised: true,
      },
    },
    embedding: { providers: [], custom: true },
  } satisfies Partial<ModelPurposesPayload["purposes"]> as Record<string, unknown>;
});

describe("models list by kind", () => {
  it("names every purpose models.purposes answers", () => {
    expect([...PURPOSE_KINDS].toSorted()).toEqual([...MODEL_PURPOSES].toSorted());
  });

  it("lists a voice kind per provider with its price, voices, default and current choice, and why a provider is unusable", async () => {
    const result = await run({ kind: "speech" });
    expect(loopbackRequest).toHaveBeenCalledWith("models.purposes");
    expect(result).toMatchObject({
      status: "ok",
      kind: "speech",
      setting: "agents.defaults.voiceModels.speech.<provider>",
    });
    const [voice, other] = groups(result);
    expect(voice).toMatchObject({ provider: VOICE, usable: true });
    expect(voice?.models[0]).toBe(
      "l8-speech (Fixture Speech) · $1/1M characters · 3 voices (1 female) · default current",
    );
    expect(other).toMatchObject({ provider: OTHER_VOICE, usable: false });
    expect(other?.why).toContain("needs an API key on the same provider");
    expect(String(result.legend)).toContain("current = what this instance uses");
  });

  it("filters voices by the gender and accent the provider states, and drops what matches nothing", async () => {
    const female = await run({ kind: "speech", gender: "female" });
    expect(groups(female).map((group) => group.provider)).toEqual([VOICE]);
    expect(compactRows(female)[0]).toContain("voices: voice-one (female, Fixture)");
    expect(groups(await run({ kind: "speech", accent: "fixture" }))).toHaveLength(1);
    const male = await run({ kind: "speech", gender: "male" });
    expect(groups(male)).toEqual([]);
    expect(String(male.note)).toContain("Nothing matched");
  });

  it("gives a full voice row each voice with its stated details, and the kind row's price", async () => {
    const result = await run({ kind: "realtime-voice", format: "full" });
    const row = fullRows(result)[0];
    expect(row).toMatchObject({ id: "l8-live", price: "$0.01/min", default: true });
    expect(row?.voices).toEqual([
      { id: "voice-one", gender: "female", accent: "Fixture" },
      { id: "voice-two", description: "Calm" },
      { id: "voice-three" },
    ]);
  });

  it("puts a chat model's grades and price on a row of a chat-model kind, and filters on them", async () => {
    const g = curatedModelGrades(FLAGSHIP.provider, FLAGSHIP.id)?.provider;
    expect(g).toBeTruthy();
    const compact = await run({ kind: "image-description" });
    expect(compactRows(compact)[0]).toContain(`P${g?.power} C${g?.cost} S${g?.speed}`);
    expect(compactRows(compact)[0]).toContain("per 1M tokens");
    const full = await run({ kind: "image-description", format: "full" });
    expect(fullRows(full)[0]?.grades).toMatchObject({
      provider: { power: g?.power, cost: g?.cost, speed: g?.speed },
    });
    expect(groups(await run({ kind: "image-description", minPower: (g?.power ?? 0) + 1 }))).toEqual([]);
  });

  it("builds image generation from the rows that generate images, with the catalogue's default and the saved choice", async () => {
    state.catalog = [
      {
        id: IMAGE.id,
        name: IMAGE.row.name,
        provider: IMAGE.provider,
        capabilities: { image: "native" },
        connected: false,
      },
      { id: FLAGSHIP.id, provider: FLAGSHIP.provider, capabilities: { agentic: "native" }, connected: true },
    ];
    state.imageGenerationModel = IMAGE.ref;
    const result = await run({ kind: "image-generation", format: "full" });
    expect(result).toMatchObject({ kind: "image-generation", setting: "agents.defaults.imageGenerationModel" });
    const [group] = groups(result) as (Group & { default?: string; current?: unknown })[];
    expect(groups(result)).toHaveLength(1);
    expect(group).toMatchObject({ provider: IMAGE.provider, usable: false, default: IMAGE.id });
    expect(group?.current).toEqual({ saved: IMAGE.id, row: IMAGE.id, status: "current" });
    expect(group?.models[0]).toMatchObject({ id: IMAGE.id, current: true });
  });

  // xAI on mai: a SuperGrok sign-in made chat's `connected` flag true, so the
  // list said xAI could generate images while image_generate refused it.
  it("says a provider can generate images only when image_generate's own check would let it", async () => {
    state.catalog = [
      {
        id: IMAGE.id,
        name: IMAGE.row.name,
        provider: IMAGE.provider,
        capabilities: { image: "native" },
        connected: true,
      },
    ];
    const imageGroup = async () => groups(await run({ kind: "image-generation", format: "full" }))[0];
    state.imageAccess = { [IMAGE.provider]: { ok: false, reason: "needs-api-key" } };
    expect(await imageGroup()).toMatchObject({ provider: IMAGE.provider, usable: false, reason: "needs-api-key" });

    state.imageAccess = { [IMAGE.provider]: { ok: true } };
    const usable = await imageGroup();
    expect(usable).toMatchObject({ usable: true });
    expect(usable).not.toHaveProperty("reason");

    // No image adapter for the provider: the row's own flag stands.
    state.imageAccess = {};
    expect(await imageGroup()).toMatchObject({ usable: true });
  });

  it("says when the setting holds what the list cannot show, and which web-search provider is in effect", async () => {
    expect(String((await run({ kind: "embedding" })).note)).toContain("hand-made list or a local model");
    const search = await run({ kind: "web-search" });
    expect(search).toMatchObject({ active: "fixture-search" });
    expect(String(search.note)).toContain("(fixture-search)");
  });

  it("shows the two lists of a kind that has them: the order a call picks in, what cannot serve marked, and what is kept out", async () => {
    expect(await run({ kind: "web-search" })).toMatchObject({
      routable: ["fixture-search", "brave (cannot serve now)"],
      notRoutable: ["exa"],
      setting: "the Web Search lists (routing store)",
    });
  });

  it("refuses filters that do not fit the kind, and a kind it does not know", async () => {
    for (const params of [
      { kind: "embedding", gender: "female" },
      { gender: "female" },
      { kind: "speech", gender: "loud" },
      { kind: "speech", minPower: 3 },
    ]) {
      expect(await run(params)).toMatchObject({ status: "error", error: "invalid_filter" });
    }
    expect(await run({ kind: "video" })).toMatchObject({ status: "error", error: "invalid_kind" });
  });
});
