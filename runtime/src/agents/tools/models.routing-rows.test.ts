/**
 * The models tool and the routing experience (lane 8a): each row says its
 * place, the level that decided it and how it bills, as the runtime answers
 * them (`models.list`, a kind's lists), and the tool decides none of them. An
 * agent blocks a model for a kind freely (the main agent, as every
 * instance-wide write), and is refused for each kind it tries to move a row up:
 * making a row used only when picked the one for a kind, or a background pick,
 * is the operator's. No action of the tool allows a model or lifts a block.
 * The loopback gateway is faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";

const state = vi.hoisted(() => ({
  catalog: [] as Record<string, unknown>[],
  purposes: {} as Record<string, unknown>,
  liveVoice: undefined as Record<string, unknown> | undefined,
  pdfReading: undefined as Record<string, unknown> | undefined,
  refuseSwitch: undefined as string | undefined,
  requests: [] as Array<{ method: string; params: Record<string, unknown> }>,
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown> = {}) => {
        state.requests.push({ method, params });
        if (method === "models.list") {
          return { models: state.catalog };
        }
        if (method === "models.purposes") {
          return {
            revision: 1,
            purposes: state.purposes,
            ...(state.liveVoice ? { liveVoice: state.liveVoice } : {}),
            ...(state.pdfReading ? { pdfReading: state.pdfReading } : {}),
          };
        }
        if (method === "routing.model.setSwitch") {
          if (state.refuseSwitch) {
            throw new Error(state.refuseSwitch);
          }
          return { ok: true, kind: params.kind, changed: true };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }, { id: "helper" }], defaults: {} } }),
}));

vi.mock("../auth-profiles/onboard-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/onboard-status.js")>()),
  checkOnboardStatus: () => ({ hasCredentials: false, sources: [], providers: [] }),
}));

vi.mock("./model-routing-status.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./model-routing-status.js")>()),
  readRoutingUnavailableModels: async () => [],
}));

vi.mock("./session-effort.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-effort.js")>()),
  getResolvedSessionEffort: async () => null,
}));

vi.mock("../../sessions/context-usage.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/context-usage.js")>()),
  getSessionContextUsage: async () => null,
}));

useFixtureCatalogue();

const { createModelsTool } = await import("./models.js");

const MAIN = "agent:main:main";
const HELPER = "agent:helper:main";
const PROVIDER = "fixture-route";

type ToolResult = Record<string, unknown>;

function run(sessionKey: string, params: Record<string, unknown>): Promise<ToolResult> {
  const agentId = sessionKey.split(":")[1] ?? "main";
  return (
    createModelsTool({
      sessionKey,
      operatorDeviceTurn: { sessionKey, agentId, origin: { origin: "operator", passedOn: false } },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", params);
}

/** One row of each level, as models.list answers them. */
const CHAT_ROWS = [
  { provider: PROVIDER, id: "alpha", name: "Alpha", billing: "in_your_plan", decidedBy: "nothing" },
  { provider: PROVIDER, id: "beta", name: "Beta", billing: "pay_per_use", decidedBy: "allowed" },
  {
    provider: PROVIDER,
    id: "gamma",
    name: "Gamma",
    billing: "pay_per_use",
    decidedBy: "account",
    notRoutable: { level: "account", reason: "placed_not_routable" },
  },
  {
    provider: PROVIDER,
    id: "delta",
    name: "Delta",
    billing: "pay_per_use",
    decidedBy: "blocked",
    notRoutable: { level: "model", reason: "model_placed_not_routable" },
  },
];

/** A kind's lists with a row above the line and one below it, kept out by its account. */
function listsWith(prefix: string) {
  return {
    routable: [
      {
        key: `${prefix}/up`,
        provider: prefix,
        name: "Up",
        billing: "in_your_plan",
        decidedBy: "nothing",
        usable: true,
      },
    ],
    notRoutable: [
      {
        key: `${prefix}/kept`,
        provider: prefix,
        name: "Kept",
        billing: "pay_per_use",
        decidedBy: "account",
        usable: true,
        placed: true,
      },
    ],
    off: [],
    customised: true,
  };
}

/** The settings `models set` writes as the first row of a kind's lists. */
const LISTED_SETTINGS = [
  "image-generation",
  "image-description",
  "video-description",
  "transcription",
  "embedding",
  "judgement",
] as const;

const switches = () => state.requests.filter((request) => request.method === "routing.model.setSwitch");

beforeEach(() => {
  state.catalog = CHAT_ROWS;
  state.purposes = {};
  state.liveVoice = undefined;
  state.pdfReading = undefined;
  state.refuseSwitch = undefined;
  state.requests = [];
});

describe("models tool: each row's place, level and phrase", () => {
  it("says them on the compact chat rows, from the runtime's answer", async () => {
    const result = await run(MAIN, { action: "list", provider: PROVIDER });
    const [group] = result.providers as Array<{ models: string[] }>;
    const flags = (index: number) => (group?.models[index] ?? "").split(" · ").flatMap((part) => part.split(" "));
    expect(flags(0)).toContain("bill:plan");
    expect(flags(0).some((flag) => flag.startsWith("not-routable") || flag === "allowed")).toBe(false);
    expect(flags(1)).toEqual(expect.arrayContaining(["allowed", "bill:per-use"]));
    expect(flags(2)).toEqual(expect.arrayContaining(["not-routable:account", "bill:per-use"]));
    expect(flags(3)).toEqual(expect.arrayContaining(["not-routable:blocked", "bill:per-use"]));
    expect(String(result.legend)).toContain("not-routable:account");
  });

  it("says them on the full chat rows, in the pages' words", async () => {
    const result = await run(MAIN, { action: "list", provider: PROVIDER, format: "full" });
    const [group] = result.providers as Array<{ models: Array<Record<string, unknown>> }>;
    expect(group?.models.map((row) => [row.id, row.place, row.decidedBy, row.billing])).toEqual([
      ["alpha", "routable", "nothing", "In your plan"],
      ["beta", "routable", "allowed", "Pay per use"],
      ["gamma", "not_routable", "account", "Pay per use"],
      ["delta", "not_routable", "blocked", "Pay per use"],
    ]);
  });
});

describe("models tool: a row the catalogue marks by hand only", () => {
  const ROUTER_ROW = {
    provider: PROVIDER,
    id: "astra",
    name: "Astra",
    billing: "in_your_plan",
    decidedBy: "nothing",
    manualOnly: true,
  };

  it("is not called used automatically, on a compact or a full row", async () => {
    state.catalog = [ROUTER_ROW, CHAT_ROWS[0] as Record<string, unknown>];
    const compact = await run(MAIN, { action: "list", provider: PROVIDER });
    const [group] = compact.providers as Array<{ models: string[] }>;
    expect(group?.models[0]).toContain("by-hand-only");
    expect(group?.models[1]).not.toContain("by-hand-only");
    expect(String(compact.legend)).toContain("by-hand-only");

    const full = await run(MAIN, { action: "list", provider: PROVIDER, format: "full" });
    const [fullGroup] = full.providers as Array<{ models: Array<Record<string, unknown>> }>;
    const [astra, alpha] = fullGroup?.models ?? [];
    expect(astra).toMatchObject({ id: "astra", place: "not_routable", manualOnly: true });
    expect(String(astra?.decided)).toContain("only when picked");
    expect(String(astra?.decided)).not.toContain("used automatically");
    expect(alpha).toMatchObject({ id: "alpha", place: "routable" });
    expect(alpha?.decided).toBe("used automatically: it follows its account");
  });

  it("keeps a row the operator switched off as off, not by hand only", async () => {
    state.catalog = [{ ...ROUTER_ROW, decidedBy: "off" }];
    const compact = await run(MAIN, { action: "list", provider: PROVIDER });
    const [group] = compact.providers as Array<{ models: string[] }>;
    expect(group?.models[0]).not.toContain("by-hand-only");
  });
});

describe("models tool: block, and no way up", () => {
  it("blocks a chat model for the main agent, by its catalogue row", async () => {
    const result = await run(MAIN, { action: "block", model: "alpha" });
    expect(result).toMatchObject({ status: "ok", blocked: true, kind: "chat", model: `${PROVIDER}/alpha` });
    expect(switches().map((request) => request.params)).toEqual([
      { kind: "chat", modelKey: `${PROVIDER}/alpha`, switch: "never" },
    ]);
  });

  it("blocks a row of each kind with lists, by the key its list gives, and only ever writes never", async () => {
    for (const kind of [...LISTED_SETTINGS, "web-search"] as const) {
      state.purposes[kind] = { providers: [], lists: listsWith(kind) };
    }
    state.purposes.speech = { providers: [], lists: listsWith("spoken") };
    state.liveVoice = { lists: listsWith("live") };
    state.pdfReading = { lists: listsWith("pdf") };
    const kinds: Array<[string, string]> = [
      ...[...LISTED_SETTINGS, "web-search"].map((kind): [string, string] => [kind, kind]),
      ["spoken-replies", "spoken"],
      ["live-voice", "live"],
      ["pdf-reading", "pdf"],
    ];
    for (const [kind, prefix] of kinds) {
      state.requests = [];
      const result = await run(MAIN, { action: "block", kind, model: `${prefix}/up` });
      expect(result, kind).toMatchObject({ status: "ok", kind, model: `${prefix}/up` });
      expect(
        switches().map((request) => request.params),
        kind,
      ).toEqual([{ kind, modelKey: `${prefix}/up`, switch: "never" }]);
    }
  });

  it("refuses a block from any agent but main, a row its kind does not list, and a kind with no list, writing nothing", async () => {
    state.purposes["image-generation"] = { providers: [], lists: listsWith("img") };
    expect(await run(HELPER, { action: "block", model: "alpha" })).toMatchObject({
      details: { error: "main_agent_only" },
    });
    expect(await run(MAIN, { action: "block", kind: "image-generation", model: "img/nope" })).toMatchObject({
      error: "unknown_model",
    });
    expect(await run(MAIN, { action: "block", kind: "pdf-reading", model: "img/up" })).toMatchObject({
      error: "invalid_kind",
    });
    expect(await run(MAIN, { action: "block", kind: "dreams", model: "alpha" })).toMatchObject({
      error: "invalid_kind",
    });
    expect(switches()).toEqual([]);
  });

  // The embedding kind's operator_only answer went with the memory index (2fe15d284e): a block is refused only in the
  // runtime's own words now, as for any kind.
  it("passes on the runtime's refusal of a block in its own words, as a fault", async () => {
    state.purposes.embedding = { providers: [], lists: listsWith("embedding") };
    state.refuseSwitch = "The routing store could not be written.";
    const result = await run(MAIN, { action: "block", kind: "embedding", model: "embedding/up" });
    expect(result).toMatchObject({ status: "error", error: "models_failed" });
    expect(String(result.message)).toBe("The routing store could not be written. Nothing was changed.");
  });

  it("is refused for each kind it tries to move a row up: a row used only when picked never becomes the one", async () => {
    for (const setting of LISTED_SETTINGS) {
      state.purposes[setting] = {
        providers: [{ provider: setting, rows: [{ id: "kept", name: "Kept" }], usable: true }],
        lists: listsWith(setting),
      };
    }
    for (const setting of LISTED_SETTINGS) {
      for (const sessionKey of [MAIN, HELPER]) {
        state.requests = [];
        const result = await run(sessionKey, {
          action: "set",
          setting,
          model: `${setting}/kept`,
          reason: "the operator asked for it",
        });
        expect(result, `${setting} ${sessionKey}`).toMatchObject({ status: "error", error: "set_refused" });
        expect(String(result.message), setting).toContain("its account is kept out of");
        expect(
          state.requests.filter(
            (request) => request.method.startsWith("routing.") || request.method === "config.patch",
          ),
          setting,
        ).toEqual([]);
      }
    }
  });

  it("asks the operator before a row used only when picked becomes a background pick, even for the main agent", async () => {
    for (const decidedBy of ["account", "blocked"]) {
      for (const setting of ["cheap", "fast"]) {
        state.requests = [];
        state.catalog = [{ provider: PROVIDER, id: "pick", name: "Pick", connected: true, decidedBy }];
        const result = await run(MAIN, { action: "set", setting, model: `${PROVIDER}/pick` });
        expect(result, `${setting} ${decidedBy}`).toMatchObject({ status: "error", error: "reason_required" });
        expect(String(result.message)).toContain(
          decidedBy === "blocked" ? "the operator blocked it" : "its account is kept out of chat",
        );
        expect(state.requests.filter((request) => request.method === "config.patch")).toEqual([]);
      }
    }
    state.requests = [];
    state.catalog = [{ provider: PROVIDER, id: "pick", name: "Pick", connected: true, decidedBy: "nothing" }];
    expect(await run(MAIN, { action: "set", setting: "cheap", model: `${PROVIDER}/pick` })).toMatchObject({
      status: "ok",
      applied: true,
    });
    expect(state.requests.filter((request) => request.method === "config.patch")).toHaveLength(1);
  });

  it("asks the operator before a row that bills per use becomes a kind's first, ahead of a plan row, even for main", async () => {
    const lists = {
      routable: [
        {
          key: "plan-img/draw",
          provider: "plan-img",
          name: "Draw",
          billing: "in_your_plan",
          decidedBy: "nothing",
          usable: true,
          placed: false,
        },
        {
          key: "key-img/paint",
          provider: "key-img",
          name: "Paint",
          billing: "pay_per_use",
          decidedBy: "nothing",
          usable: true,
          placed: false,
        },
      ],
      notRoutable: [],
      off: [],
      customised: false,
    };
    state.purposes["image-generation"] = {
      providers: [
        { provider: "plan-img", rows: [{ id: "draw", name: "Draw" }], usable: true, accountKind: "subscription" },
        { provider: "key-img", rows: [{ id: "paint", name: "Paint" }], usable: true, accountKind: "api" },
      ],
      lists,
    };
    const asked = await run(MAIN, { action: "set", setting: "image-generation", model: "key-img/paint" });
    expect(asked).toMatchObject({ status: "error", error: "reason_required" });
    expect(String(asked.message)).toContain("changes what bills first");
    expect(state.requests.filter((request) => request.method === "routing.kind.set")).toEqual([]);
    state.requests = [];
    expect(await run(MAIN, { action: "set", setting: "image-generation", model: "plan-img/draw" })).toMatchObject({
      status: "ok",
      applied: true,
    });
    expect(state.requests.filter((request) => request.method === "routing.kind.set")).toHaveLength(1);
  });

  it("never asks the runtime to allow a model or lift a block, whatever it is asked", async () => {
    for (const action of ["allow", "unblock", "block", "list", "set"]) {
      await run(MAIN, { action, model: "delta", kind: "chat", setting: "image-generation" });
    }
    expect(switches().every((request) => request.params.switch === "never")).toBe(true);
  });
});
