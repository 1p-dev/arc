/**
 * The instance model defaults `models set` and an approved `model-default`
 * request change: each is resolved against what the admin pages list (a
 * replaced id becomes its successor, an unusable provider is refused with the
 * reason) and written exactly as its page writes it, config.get then
 * config.patch with the base hash. The loopback gateway is faked; the rows and
 * their effort levels are the fixture catalogue's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { curatedEffortSpec, pickEffort } from "../../catalog/curated-models.js";

const state = vi.hoisted(() => ({
  purposes: {} as Record<string, unknown>,
  models: [] as Record<string, unknown>[],
  config: {} as Record<string, unknown>,
}));

const loopbackRequest = vi.fn(async (method: string, _params: Record<string, unknown>): Promise<unknown> => {
  if (method === "models.purposes") {
    return { revision: 1, purposes: state.purposes };
  }
  if (method === "models.list") {
    return { models: state.models };
  }
  if (method === "config.get") {
    return { hash: "base-hash", config: state.config };
  }
  return {};
});

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

useFixtureCatalogue();

const { applyModelDefaultChange, applyResolvedModelDefault, modelDefaultPatch, resolveModelDefault } =
  await import("./model-defaults.js");

const VOICE = "player-one-fixture-am";
const MINI = fixtureModel("l7-mini");
const IMAGE = fixtureModel("media-image");
const JUDGE = fixtureModel("media-judge");

function speechAnswer(usable = true) {
  return {
    providers: [
      {
        provider: VOICE,
        rows: [
          { id: "am-speech-fast", name: "Fixture AM Speech Fast" },
          { id: "am-speech-alt", name: "Fixture AM Speech Alt" },
        ],
        default: "am-speech-fast",
        usable,
        ...(usable ? {} : { reason: "needs-api-key" }),
      },
    ],
  };
}

function patchesWritten(): unknown[] {
  return loopbackRequest.mock.calls
    .filter(([method]) => method === "config.patch")
    .map(([, params]) => ({ ...params, raw: JSON.parse(String(params.raw)) }));
}

beforeEach(() => {
  loopbackRequest.mockClear();
  state.config = {};
  state.models = [];
  state.purposes = {
    speech: speechAnswer(),
    embedding: {
      providers: [
        {
          provider: "player-one-fixture-embed",
          settingId: "fixture-memory",
          rows: [{ id: "embed-small", name: "Fixture Embed Small", dimensions: 512, dimensionOptions: [256, 512] }],
          usable: true,
        },
      ],
    },
    "web-search": {
      providers: [{ provider: "fixture-search", label: "Fixture Search", rows: [], usable: true }],
    },
    judgement: {
      providers: [{ provider: JUDGE.provider, rows: [{ id: JUDGE.id, name: JUDGE.row.name }], usable: true }],
    },
  };
});

describe("resolving a model default", () => {
  it("names the row and its label, and moves a replaced id to its successor", async () => {
    const plain = await resolveModelDefault({ setting: "speech", model: `${VOICE}/am-speech-fast` });
    expect(plain).toMatchObject({
      ok: true,
      resolved: {
        change: { kind: "model-default", setting: "speech", provider: VOICE, model: "am-speech-fast" },
        settingId: VOICE,
      },
    });
    const moved = await resolveModelDefault({ setting: "speech", model: `${VOICE}/am-speech-old` });
    expect(moved).toMatchObject({
      ok: true,
      resolved: { change: { model: "am-speech-alt" }, replaced: "am-speech-old" },
    });
  });

  it("refuses a provider this installation cannot use for the job, with the reason", async () => {
    state.purposes.speech = speechAnswer(false);
    const refused = await resolveModelDefault({ setting: "speech", model: `${VOICE}/am-speech-fast` });
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.reason).toContain("needs an API key added to the same provider");
  });

  it("refuses a model the provider does not offer for the job, a provider that does not do it, and a bad setting", async () => {
    for (const [input, words] of [
      [{ setting: "speech", model: `${VOICE}/am-speech-story-of-nothing` }, "not one of"],
      [{ setting: "speech", model: "player-one-fixture-nobody/x" }, "does not offer"],
      [{ setting: "video", model: `${VOICE}/x` }, "setting is one of"],
      [{ setting: "speech", model: `${VOICE}/am-speech-fast`, effort: "low" }, "only the cheap and fast picks"],
    ] as const) {
      const result = await resolveModelDefault(input);
      expect(result.ok ? "" : result.reason).toContain(words);
    }
  });

  it("gives a cheap pick the row's quickest setting unless an effort is asked, and refuses one the row lacks", async () => {
    state.models = [{ id: MINI.id, name: MINI.row.name, provider: MINI.provider, connected: true }];
    const spec = curatedEffortSpec(MINI.provider, MINI.id);
    const quickest = spec ? pickEffort(spec) : undefined;
    expect(quickest).toBeDefined();
    const plain = await resolveModelDefault({ setting: "cheap", model: MINI.ref });
    expect(plain).toMatchObject({ ok: true, resolved: { change: { setting: "cheap", effort: quickest } } });
    expect(plain.ok ? plain.resolved.note : "").toContain("quickest setting");
    const asked = await resolveModelDefault({ setting: "fast", model: `${MINI.ref}[high]` });
    expect(asked).toMatchObject({ ok: true, resolved: { change: { effort: "high" } } });
    const wrong = await resolveModelDefault({ setting: "fast", model: MINI.ref, effort: "max" });
    expect(wrong.ok ? "" : wrong.reason).toContain("does not take 'max'");
  });

  it("carries the kind of account the job would run on, for the approval card", async () => {
    // A purpose list says it per provider; voice runs on an API-key account of the provider's connection.
    const speech = speechAnswer();
    state.purposes = { ...state.purposes, speech: { providers: [{ ...speech.providers[0], accountKind: "api" }] } };
    const voice = await resolveModelDefault({ setting: "speech", model: `${VOICE}/am-speech-fast` });
    expect(voice).toMatchObject({ ok: true, resolved: { change: { accountKind: "api" } } });
    // A chat pick asks the provider's own accounts: this fixture provider bills per token.
    state.models = [{ id: MINI.id, name: MINI.row.name, provider: MINI.provider, connected: true }];
    const cheap = await resolveModelDefault({ setting: "cheap", model: MINI.ref });
    expect(cheap).toMatchObject({ ok: true, resolved: { change: { accountKind: "api" } } });
    // A list that names no kind leaves the change without one.
    const judge = await resolveModelDefault({ setting: "judgement", model: JUDGE.ref });
    expect(judge.ok ? judge.resolved.change : undefined).not.toHaveProperty("accountKind");
  });

  it("refuses a pick on a provider with no account, and an image model on a provider that cannot serve", async () => {
    state.models = [{ id: MINI.id, provider: MINI.provider, connected: false }];
    const cheap = await resolveModelDefault({ setting: "cheap", model: MINI.ref });
    expect(cheap.ok ? "" : cheap.reason).toContain("has no account on this instance");
    // Image generation is a purpose: models.purposes says whether its provider can serve.
    state.purposes["image-generation"] = {
      providers: [
        {
          provider: IMAGE.provider,
          rows: [{ id: IMAGE.id, name: IMAGE.row.name }],
          usable: false,
          reason: "not-connected",
        },
      ],
    };
    const image = await resolveModelDefault({ setting: "image-generation", model: IMAGE.ref });
    expect(image.ok ? "" : image.reason).toContain("has no account on this instance");
  });
});

describe("writing a model default", () => {
  it("writes each setting as its admin page does", async () => {
    const patch = async (setting: string, model: string) => {
      const result = await resolveModelDefault({ setting, model });
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return modelDefaultPatch(result.resolved, {});
    };
    expect(await patch("speech", `${VOICE}/am-speech-fast`)).toEqual({
      agents: { defaults: { voiceModels: { speech: { [VOICE]: "am-speech-fast" } } } },
    });
    state.models = [{ id: MINI.id, name: MINI.row.name, provider: MINI.provider, connected: true }];
    const spec = curatedEffortSpec(MINI.provider, MINI.id);
    const quickest = spec ? pickEffort(spec) : undefined;
    expect(quickest).toBeDefined();
    const plain = await resolveModelDefault({ setting: "cheap", model: MINI.ref });
    expect(plain).toMatchObject({ ok: true, resolved: { change: { setting: "cheap", effort: quickest } } });
    expect(plain.ok ? plain.resolved.note : "").toContain("quickest setting");
    const asked = await resolveModelDefault({ setting: "fast", model: `${MINI.ref}[high]` });
    expect(asked).toMatchObject({ ok: true, resolved: { change: { effort: "high" } } });
    const wrong = await resolveModelDefault({ setting: "fast", model: MINI.ref, effort: "max" });
    expect(wrong.ok ? "" : wrong.reason).toContain("does not take 'max'");
  });

  it("carries the kind of account the job would run on, for the approval card", async () => {
    // A purpose list says it per provider; voice runs on an API-key account of the provider's connection.
    const speech = speechAnswer();
    state.purposes = { ...state.purposes, speech: { providers: [{ ...speech.providers[0], accountKind: "api" }] } };
    const voice = await resolveModelDefault({ setting: "speech", model: `${VOICE}/am-speech-fast` });
    expect(voice).toMatchObject({ ok: true, resolved: { change: { accountKind: "api" } } });
    // A chat pick asks the provider's own accounts: this fixture provider bills per token.
    state.models = [{ id: MINI.id, name: MINI.row.name, provider: MINI.provider, connected: true }];
    const cheap = await resolveModelDefault({ setting: "cheap", model: MINI.ref });
    expect(cheap).toMatchObject({ ok: true, resolved: { change: { accountKind: "api" } } });
    // A list that names no kind leaves the change without one.
    const judge = await resolveModelDefault({ setting: "judgement", model: JUDGE.ref });
    expect(judge.ok ? judge.resolved.change : undefined).not.toHaveProperty("accountKind");
  });

  it("refuses a pick on a provider with no account, and an image model on a provider that cannot serve", async () => {
    state.models = [{ id: MINI.id, provider: MINI.provider, connected: false }];
    const cheap = await resolveModelDefault({ setting: "cheap", model: MINI.ref });
    expect(cheap.ok ? "" : cheap.reason).toContain("has no account on this instance");
    // Image generation is a purpose: models.purposes says whether its provider can serve.
    state.purposes["image-generation"] = {
      providers: [
        {
          provider: IMAGE.provider,
          rows: [{ id: IMAGE.id, name: IMAGE.row.name }],
          usable: false,
          reason: "not-connected",
        },
      ],
    };
    const image = await resolveModelDefault({ setting: "image-generation", model: IMAGE.ref });
    expect(image.ok ? "" : image.reason).toContain("has no account on this instance");
  });
});

describe("writing a model default", () => {
  it("writes each setting as its admin page does", async () => {
    const patch = async (setting: string, model: string) => {
      const result = await resolveModelDefault({ setting, model });
      if (!result.ok) {
        throw new Error(result.reason);
      }
      return modelDefaultPatch(result.resolved, {});
    };
    expect(await patch("speech", `${VOICE}/am-speech-fast`)).toEqual({
      agents: { defaults: { voiceModels: { speech: { [VOICE]: "am-speech-fast" } } } },
    });
    expect(await patch("embedding", "fixture-memory/embed-small")).toEqual({
      agents: { defaults: { memorySearch: { provider: "fixture-memory", model: "embed-small" } } },
    });
    expect(
      await patch("embedding", "player-one-fixture-embed/embed-small", {
        agents: { defaults: { memorySearch: { outputDimensionality: 1024 } } },
      }),
    ).toEqual({
      agents: {
        defaults: { memorySearch: { provider: "fixture-memory", model: "embed-small", outputDimensionality: null } },
      },
    });
    state.models = [{ id: MINI.id, provider: MINI.provider, connected: true }];
    expect(await patch("fast", `${MINI.ref}[high]`)).toEqual({
      agents: { defaults: { modelPicks: { fast: `${MINI.ref}[high]` } } },
    });
  });

  it("writes decision models and web search as the first row of their lists, never into the config", async () => {
    const asked = async (setting: string, model: string) => {
      const result = await resolveModelDefault({ setting, model });
      if (!result.ok) {
        throw new Error(result.reason);
      }
      loopbackRequest.mockClear();
      await applyResolvedModelDefault(result.resolved);
      return loopbackRequest.mock.calls.filter(([method]) => method === "routing.kind.set").map(([, params]) => params);
    };
    // The rows the operator placed stay behind the pick, in their order, and the lower list is kept as it is.
    state.purposes.judgement = {
      providers: [{ provider: JUDGE.provider, rows: [{ id: JUDGE.id, name: JUDGE.row.name }], usable: true }],
      lists: {
        routable: [
          { key: "other/model-a", placed: true },
          { key: JUDGE.ref, placed: true },
          { key: "other/model-b", placed: false },
        ],
        notRoutable: [
          { key: "kept/model-c", placed: true },
          { key: "offered/model-d", placed: false },
        ],
      },
    };
    expect(await asked("judgement", JUDGE.ref)).toEqual([
      { kind: "judgement", routable: [JUDGE.ref, "other/model-a"], notRoutable: ["kept/model-c"] },
    ]);
    expect(patchesWritten()).toEqual([]);
    expect(await asked("web-search", "fixture-search")).toEqual([
      { kind: "web-search", routable: ["fixture-search"], notRoutable: [] },
    ]);
    expect(patchesWritten()).toEqual([]);
    // An embedding model is a row of memory's own adapter (`fixture-memory`, not the catalogue's provider), and the
    // operator's approval of the request is the confirmation of a rebuild: the write says so.
    expect(await asked("embedding", "fixture-memory/embed-small")).toEqual([
      { kind: "embedding", routable: ["fixture-memory/embed-small"], notRoutable: [], confirmRebuild: true },
    ]);
    expect(patchesWritten()).toEqual([]);
    // Images, video and transcription are the same: the first row of the kind's routable list.
    state.purposes["image-generation"] = {
      providers: [{ provider: IMAGE.provider, rows: [{ id: IMAGE.id, name: IMAGE.row.name }], usable: true }],
    };
    expect(await asked("image-generation", IMAGE.ref)).toEqual([
      { kind: "image-generation", routable: [IMAGE.ref], notRoutable: [] },
    ]);
    expect(patchesWritten()).toEqual([]);
  });

  it("refuses to make a row in the Not routable list the first: only the operator moves it up", async () => {
    state.purposes.judgement = {
      providers: [{ provider: JUDGE.provider, rows: [{ id: JUDGE.id, name: JUDGE.row.name }], usable: true }],
      lists: { routable: [], notRoutable: [{ key: JUDGE.ref, placed: true }] },
    };
    const refused = await resolveModelDefault({ setting: "judgement", model: JUDGE.ref });
    expect(refused.ok ? "" : refused.reason).toContain("Not routable");
    state.purposes["web-search"] = {
      providers: [{ provider: "fixture-search", label: "Fixture Search", rows: [], usable: true }],
      lists: { routable: [], notRoutable: [{ key: "fixture-search", placed: true }] },
    };
    const search = await resolveModelDefault({ setting: "web-search", model: "fixture-search" });
    expect(search.ok ? "" : search.reason).toContain("Not routable");
  });

  it("warns before an embedding change that an index on another model is rebuilt, and that search is blind meanwhile", async () => {
    const result = await resolveModelDefault({ setting: "embedding", model: "fixture-memory/embed-small" });
    const warning = result.ok ? (result.resolved.warning ?? "") : "";
    expect(warning).toContain("rebuilds the memory index");
    expect(warning).toContain("blind until it finishes");
  });

  it("writes through config.get then config.patch with the base hash", async () => {
    const result = await resolveModelDefault({ setting: "speech", model: `${VOICE}/am-speech-fast` });
    if (!result.ok) {
      throw new Error(result.reason);
    }
    await applyResolvedModelDefault(result.resolved);
    expect(loopbackRequest.mock.calls.map(([method]) => method)).toContain("config.get");
    expect(patchesWritten()).toEqual([
      {
        raw: { agents: { defaults: { voiceModels: { speech: { [VOICE]: "am-speech-fast" } } } } },
        acknowledged_skills_loaded: true,
        baseHash: "base-hash",
      },
    ]);
  });

  it("resolves an approved request again, and writes nothing when it can no longer be made", async () => {
    const change = {
      kind: "model-default" as const,
      setting: "speech" as const,
      provider: VOICE,
      model: "am-speech-fast",
      label: "Fixture AM Speech Fast",
    };
    state.purposes.speech = speechAnswer(false);
    await expect(applyModelDefaultChange(change)).rejects.toThrow("Nothing was changed");
    expect(patchesWritten()).toEqual([]);
    state.purposes.speech = speechAnswer(true);
    await applyModelDefaultChange(change);
    expect(patchesWritten()).toHaveLength(1);
  });
});
