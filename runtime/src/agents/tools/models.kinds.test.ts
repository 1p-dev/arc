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
  pdfReading: undefined as Record<string, unknown> | undefined,
  catalog: [] as Record<string, unknown>[],
}));

const loopbackRequest = vi.fn(async (method: string): Promise<unknown> => {
  if (method === "models.purposes") {
    return { revision: 1, purposes: state.purposes, ...(state.pdfReading ? { pdfReading: state.pdfReading } : {}) };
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
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }], defaults: {} } }),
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
  state.catalog = [];
  state.pdfReading = undefined;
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
          {
            key: "fixture-search",
            provider: "fixture-search",
            name: "Fixture Search",
            billing: "free",
            decidedBy: "nothing",
            usable: true,
            placed: false,
          },
          {
            key: "brave",
            provider: "brave",
            name: "Brave",
            billing: "pay_per_use",
            decidedBy: "off",
            usable: false,
            placed: true,
          },
        ],
        notRoutable: [
          {
            key: "exa",
            provider: "exa",
            name: "Exa",
            billing: "pay_per_use",
            decidedBy: "blocked",
            usable: true,
            placed: true,
          },
        ],
        off: [],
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

  it("answers image generation as every purpose is answered: from models.purposes, with the two lists", async () => {
    state.purposes["image-generation"] = {
      providers: [
        {
          provider: IMAGE.provider,
          rows: [{ id: IMAGE.id, name: IMAGE.row.name }],
          default: IMAGE.id,
          usable: false,
          reason: "needs-api-key",
          current: { saved: IMAGE.id, row: IMAGE.id, status: "current" },
        },
      ],
      lists: {
        routable: [
          { key: IMAGE.ref, usable: false },
          { key: "openai-codex/gpt-image-2", usable: true },
        ],
        notRoutable: [{ key: "openai/gpt-image-2", usable: true, billing: "pay_per_use", decidedBy: "account" }],
        off: [],
        customised: true,
      },
    };
    const result = await run({ kind: "image-generation", format: "full" });
    expect(result).toMatchObject({
      kind: "image-generation",
      setting: "the Routing & Models page, Other Uses, Images lists (routing store)",
      routable: [`${IMAGE.ref} (cannot serve now)`, "openai-codex/gpt-image-2"],
      notRoutable: ["openai/gpt-image-2 · Pay per use · not-routable:account"],
    });
    const [group] = groups(result) as (Group & { default?: string; current?: unknown })[];
    expect(group).toMatchObject({
      provider: IMAGE.provider,
      usable: false,
      reason: "needs-api-key",
      default: IMAGE.id,
    });
    expect(group?.models[0]).toMatchObject({ id: IMAGE.id, current: true });
  });

  it("says when the config holds command-line entries that run first, and which web-search provider is in effect", async () => {
    expect(String((await run({ kind: "embedding" })).note)).toContain("command-line entries");
    const search = await run({ kind: "web-search" });
    expect(search).toMatchObject({ active: "fixture-search" });
    expect(String(search.note)).toContain("(fixture-search)");
  });

  it("shows the two lists of a kind that has them: the order a call picks in, what cannot serve marked, and what is kept out, each row with how it bills and the level that decided it", async () => {
    expect(await run({ kind: "web-search" })).toMatchObject({
      routable: ["fixture-search · Free", "brave · Pay per use (cannot serve now)"],
      notRoutable: ["exa · Pay per use · not-routable:blocked"],
      setting: "the Routing & Models page, Other Uses, Web Search lists (routing store)",
    });
  });

  it("lists pdf-reading from models.purposes pdfReading.lists, with provider, search and grade filters and unavailable handling", async () => {
    expect(await run({ kind: "pdf-reading" })).toMatchObject({ status: "error", error: "kind_unavailable" });
    const g = curatedModelGrades(FLAGSHIP.provider, FLAGSHIP.id)?.provider;
    expect(g).toBeTruthy();
    state.pdfReading = {
      lists: {
        routable: [
          {
            key: FLAGSHIP.ref,
            provider: FLAGSHIP.provider,
            id: FLAGSHIP.id,
            name: FLAGSHIP.row.name,
            accountKind: "subscription",
            billing: "in_your_plan",
            decidedBy: "nothing",
            usable: true,
            placed: false,
          },
        ],
        notRoutable: [
          {
            key: "fixture-api/pdf-reader",
            provider: "fixture-api",
            id: "pdf-reader",
            name: "Fixture PDF Reader",
            accountKind: "api",
            billing: "pay_per_use",
            decidedBy: "account",
            usable: true,
            placed: false,
          },
        ],
        off: [],
        customised: false,
      },
    };
    expect(await run({ kind: "pdf-reading" })).toMatchObject({
      status: "ok",
      kind: "pdf-reading",
      setting: "the Routing & Models page, Other Uses, Vision & PDFs, PDFs lists (routing store)",
      routable: [`${FLAGSHIP.ref} · In your plan`],
      notRoutable: ["fixture-api/pdf-reader · Pay per use · not-routable:account"],
    });
    expect(await run({ kind: "pdf-reading", provider: FLAGSHIP.provider })).toMatchObject({
      routable: [`${FLAGSHIP.ref} · In your plan`],
      notRoutable: [],
    });
    expect(await run({ kind: "pdf-reading", minPower: (g?.power ?? 0) + 1 })).toMatchObject({
      routable: [],
      notRoutable: [],
      note: "Nothing matched.",
    });
    expect(await run({ kind: "pdf-reading", search: "no-such-model" })).toMatchObject({
      routable: [],
      notRoutable: [],
      note: "Nothing matched.",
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
