/**
 * The models tool shows both groups of a chat model's grades (the model
 * itself across every provider, and the model on this provider), filters on
 * the global grades and relative cost, and sorts by any grade. Fixture rows
 * throughout (player-one-fixture-families names families in the fixture's index), so no
 * real model is named; the loopback gateway is faked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";

const loopbackRequest = vi.fn(async (_method: string, _params: Record<string, unknown>): Promise<unknown> => ({}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }], defaults: {} } }),
}));

vi.mock("../model-billing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-billing.js")>()),
  isSubscriptionServed: () => false,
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

const CODER = fixtureModel("families-coder");
const AGENT = fixtureModel("families-agent");
const PLAIN = fixtureModel("families-plain");
const PROVIDER = CODER.provider;

const CATALOG = [CODER, AGENT, PLAIN].map((m) => ({ id: m.id, name: m.row.name, provider: m.provider }));

type ToolResult = Record<string, unknown>;

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({ sessionKey: "agent:main:main" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<ToolResult>
  )("call", params);
}

function listedRows(result: ToolResult): (string | Record<string, unknown>)[] {
  return (result.providers as { models: (string | Record<string, unknown>)[] }[]).flatMap((group) => group.models);
}

const ids = async (params: Record<string, unknown>) =>
  (listedRows(await run({ provider: PROVIDER, ...params, format: "full" })) as { id: string }[]).map((row) => row.id);

beforeEach(() => {
  loopbackRequest.mockReset();
  loopbackRequest.mockImplementation(async (method: string) => (method === "models.list" ? { models: CATALOG } : {}));
});

describe("models list shows both groups of grades", () => {
  it("puts the provider group and the model's own grades on a compact row, and explains both in the legend", async () => {
    const result = await run({ provider: PROVIDER });
    const rows = listedRows(result) as string[];
    const row = (id: string) => rows.find((line) => line.startsWith(`${id} `)) ?? "";
    expect(row(CODER.id)).toContain("P6 C7 S5 rc1");
    expect(row(CODER.id)).toContain("ov6 re5 cd9 ag5 sp5 ind");
    expect(row(AGENT.id)).toContain("P8 C9 S3 rc3");
    expect(row(AGENT.id)).toContain("ov7 cd5 ag9 sp3 mix");
    expect(row(PLAIN.id)).toContain("P4 C6 S7 rc0");
    expect(row(PLAIN.id)).not.toMatch(/ ov\d/);
    expect(String(result.legend)).toContain("ov re cd ag sp = overall, reasoning, coding, agent");
    expect(String(result.legend)).toContain("relative cost against this provider's other models");
  });

  it("gives a full entry both groups, with the evidence per grade, and leaves out a pick's own inputs", async () => {
    const rows = listedRows(await run({ provider: PROVIDER, format: "full" })) as Record<string, unknown>[];
    const agent = rows.find((row) => row.id === AGENT.id)?.grades as Record<string, Record<string, unknown>>;
    expect(agent.global).toEqual({
      family: "fixture-agent",
      name: "Fixture Agent",
      overall: 7,
      coding: 5,
      agent: 9,
      speed: 3,
      evidence: { overall: "independent", coding: "maker-reported", agent: "maker-reported" },
      reference: `${PROVIDER}/${AGENT.id}`,
    });
    expect(agent.provider).toEqual({
      power: 8,
      speed: 3,
      cost: 9,
      relativeCost: 3,
      relativeCostBasis: "price",
      speedBasis: "measured",
    });
    const coder = rows.find((row) => row.id === CODER.id)?.grades as Record<string, Record<string, unknown>>;
    expect(coder.provider).toMatchObject({ tokensPerSecond: 120 });
    expect(rows.find((row) => row.id === PLAIN.id)?.grades).not.toHaveProperty("global");
  });

  it("filters on the model's own grades and on relative cost, leaving out a row without the grade", async () => {
    expect(await ids({ minCoding: 8 })).toEqual([CODER.id]);
    expect(await ids({ minAgent: 8 })).toEqual([AGENT.id]);
    expect(await ids({ minOverall: 0 })).toEqual([CODER.id, AGENT.id]);
    expect(await ids({ maxRelativeCost: 1 })).toEqual([CODER.id, PLAIN.id]);
    expect(await ids({ minReasoning: 1 })).toEqual([CODER.id]);
  });

  it("sorts by any grade, best first, a row without the grade last", async () => {
    expect(await ids({ sortBy: "coding" })).toEqual([CODER.id, AGENT.id, PLAIN.id]);
    expect(await ids({ sortBy: "agent" })).toEqual([AGENT.id, CODER.id, PLAIN.id]);
    expect(await ids({ sortBy: "relativeCost" })).toEqual([PLAIN.id, CODER.id, AGENT.id]);
    expect(await ids({ sortBy: "speed" })).toEqual([PLAIN.id, CODER.id, AGENT.id]);
    expect(await run({ provider: PROVIDER, sortBy: "charm" })).toMatchObject({
      status: "error",
      error: "invalid_filter",
    });
  });

  it("refuses to sort a kind list, which is ordered by provider", async () => {
    expect(await run({ kind: "speech", sortBy: "power" })).toMatchObject({ status: "error", error: "invalid_filter" });
  });
});

describe("models pick", () => {
  it("answers each pick with both groups of its grades", async () => {
    loopbackRequest.mockImplementation(async (method: string) => {
      if (method === "models.list") {
        return { models: CATALOG };
      }
      if (method === "routing.test") {
        return {
          route: { primary: { provider: PROVIDER, model: PLAIN.id }, fallbacks: [], source: "need" },
          effort: [],
        };
      }
      return {};
    });
    const picks = (await run({ action: "pick", need: "cheap" })).picks as Record<string, unknown>[];
    expect(picks[0]?.grades).toMatchObject({ provider: { power: 4, cost: 6, speed: 7, relativeCost: 0 } });
    expect(picks[0]?.grades).not.toHaveProperty("global");
  });
});
