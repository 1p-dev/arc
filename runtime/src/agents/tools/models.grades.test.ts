/**
 * The models tool shows each chat model's power, cost and speed, filters on
 * them, and answers `pick`: what a job with a need gets here, as the router
 * answers it. Fixture rows throughout ({L7}'s graded ones), so no real model
 * is named; the loopback gateway is faked, so the pick's chain is whatever the
 * fake `routing.test` answers, and the tool's part is the reading of it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fixtureModel, useFixtureCatalogue } from "../../../test/helpers/models.js";
import { curatedModelGrades } from "../../catalog/curated-models.js";

const plan = vi.hoisted(() => ({ providers: new Set<string>(), picks: {} as Record<string, string> }));

const loopbackRequest = vi.fn(async (_method: string, _params: Record<string, unknown>): Promise<unknown> => ({}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({ request: (method: string, params: Record<string, unknown>) => loopbackRequest(method, params) }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({
    agents: { list: [{ id: "main", default: true }], defaults: { modelPicks: plan.picks } },
  }),
}));

vi.mock("../model-billing.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-billing.js")>()),
  isSubscriptionServed: (provider: string) => plan.providers.has(provider),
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

const FLAGSHIP = fixtureModel("l7-flagship");
const MINI = fixtureModel("l7-mini");
const SMALL = fixtureModel("l7-small");
const UNGRADED = fixtureModel("l7-ungraded");
const PLAN_QUICK = fixtureModel("plan-quick");
const PLAN_STRONG = fixtureModel("plan-strong");

const CATALOG = [FLAGSHIP, MINI, SMALL, UNGRADED, PLAN_QUICK, PLAN_STRONG].map((m) => ({
  id: m.id,
  name: m.row.name,
  provider: m.provider,
}));

type ToolResult = Record<string, unknown>;

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({ sessionKey: "agent:main:main" }).execute as (
      id: string,
      params: Record<string, unknown>,
    ) => Promise<ToolResult>
  )("call", params);
}

function grades(m: { provider: string; id: string }) {
  const g = curatedModelGrades(m.provider, m.id)?.provider;
  if (!g) {
    throw new Error(`${m.provider}/${m.id} has no grades in the fixture`);
  }
  return g;
}

/** Every listed row, flattened out of the provider groups. */
function listedRows(result: ToolResult): (string | Record<string, unknown>)[] {
  return (result.providers as { models: (string | Record<string, unknown>)[] }[]).flatMap((group) => group.models);
}

function simulate(route: Record<string, unknown>, effort: { model: string; level: string }[] = []) {
  loopbackRequest.mockImplementation(async (method: string) => {
    if (method === "models.list") {
      return { models: CATALOG };
    }
    if (method === "routing.test") {
      return { route, effort };
    }
    return {};
  });
}

beforeEach(() => {
  loopbackRequest.mockReset();
  plan.providers.clear();
  plan.picks = {};
  loopbackRequest.mockImplementation(async (method: string) => (method === "models.list" ? { models: CATALOG } : {}));
});

describe("models list shows the grades", () => {
  it("puts power, cost and speed on a compact row, explained in the legend, and nothing on an ungraded row", async () => {
    const result = await run({ provider: FLAGSHIP.provider });
    const rows = listedRows(result) as string[];
    const g = grades(FLAGSHIP);
    expect(rows.find((row) => row.startsWith(`${FLAGSHIP.id} `))).toContain(`P${g.power} C${g.cost} S${g.speed}`);
    expect(rows.find((row) => row.startsWith(`${UNGRADED.id} `))).not.toMatch(/ P\d+ C\d+ S\d+/);
    expect(String(result.legend)).toContain("P C S rc = power (at its default effort), cost");
  });

  it("gives a full entry a grades field", async () => {
    const result = await run({ provider: FLAGSHIP.provider, format: "full" });
    const rows = listedRows(result) as Record<string, unknown>[];
    const g = grades(MINI);
    expect(rows.find((row) => row.id === MINI.id)?.grades).toMatchObject({
      provider: { power: g.power, cost: g.cost, speed: g.speed },
    });
    expect(rows.find((row) => row.id === UNGRADED.id)).not.toHaveProperty("grades");
  });

  it("filters on the grades, leaving out a row the catalogue does not grade", async () => {
    const ids = async (params: Record<string, unknown>) =>
      (listedRows(await run({ ...params, format: "full" })) as { id: string }[]).map((row) => row.id).toSorted();
    expect(await ids({ minPower: 5, provider: FLAGSHIP.provider })).toEqual([FLAGSHIP.id, MINI.id].toSorted());
    expect(await ids({ maxCost: grades(SMALL).cost, provider: FLAGSHIP.provider })).toEqual([SMALL.id]);
    expect(await ids({ minSpeed: grades(MINI).speed })).toEqual([MINI.id]);
    expect(await ids({ minPower: 0 })).not.toContain(UNGRADED.id);
  });

  it("ignores a bound outside the scale rather than guessing one", async () => {
    const all = listedRows(await run({ provider: FLAGSHIP.provider }));
    expect(listedRows(await run({ provider: FLAGSHIP.provider, minPower: 11 }))).toEqual(all);
  });
});

describe("models pick", () => {
  it("asks the router for the need and relays its chain, each model with its effort, grades and reason", async () => {
    plan.providers.add(PLAN_QUICK.provider);
    simulate(
      {
        primary: { provider: PLAN_QUICK.provider, model: PLAN_QUICK.id },
        fallbacks: [MINI.ref],
        source: "need",
      },
      [
        { model: PLAN_QUICK.ref, level: "adaptive" },
        { model: MINI.ref, level: "low" },
      ],
    );
    const result = await run({ action: "pick", need: "fast" });
    expect(loopbackRequest).toHaveBeenCalledWith("routing.test", { context: { need: "fast", attended: true } });
    expect(result).toMatchObject({ status: "ok", need: "fast", source: "need" });
    const picks = result.picks as Record<string, unknown>[];
    expect(picks.map((pick) => [pick.model, pick.effort, pick.subscription])).toEqual([
      [PLAN_QUICK.ref, "adaptive", true],
      [MINI.ref, "low", false],
    ]);
    expect(picks[0]?.name).toBe(PLAN_QUICK.row.name);
    expect(String(picks[0]?.why)).toContain("on a plan here");
    const g = grades(MINI);
    expect(picks[1]?.grades).toMatchObject({ provider: { power: g.power, cost: g.cost, speed: g.speed } });
    expect(String(picks[1]?.why)).toBe(`billed per token, cost ${g.cost}; speed ${g.speed}, power ${g.power}`);
  });

  it("names the operator's own pick when it leads", async () => {
    plan.picks = { cheap: `${FLAGSHIP.ref}[high]` };
    simulate({ primary: { provider: FLAGSHIP.provider, model: FLAGSHIP.id }, fallbacks: [], source: "need" }, [
      { model: FLAGSHIP.ref, level: "high" },
    ]);
    const picks = (await run({ action: "pick", need: "cheap" })).picks as Record<string, unknown>[];
    expect(String(picks[0]?.why)).toContain("agents.defaults.modelPicks.cheap");
  });

  it("says so when nothing connected can serve the need, and when an operator rule decides first", async () => {
    simulate({ primary: { provider: FLAGSHIP.provider, model: FLAGSHIP.id }, fallbacks: [], source: "platform" });
    const none = await run({ action: "pick", need: "fast" });
    expect(String(none.note)).toContain("Nothing connected can serve the fast need");
    expect((none.picks as Record<string, unknown>[])[0]).not.toHaveProperty("why");

    simulate({
      primary: { provider: FLAGSHIP.provider, model: FLAGSHIP.id },
      fallbacks: [],
      source: "rule",
      matchedRuleId: "fold",
    });
    expect(String((await run({ action: "pick", need: "cheap" })).note)).toContain('Operator rule "fold"');
  });

  it("answers the ordinary route for need=default, with no need in the simulated context", async () => {
    simulate({ primary: { provider: FLAGSHIP.provider, model: FLAGSHIP.id }, fallbacks: [], source: "platform" });
    const result = await run({ action: "pick", need: "default" });
    expect(loopbackRequest).toHaveBeenCalledWith("routing.test", { context: {} });
    expect(result).toMatchObject({ status: "ok", need: "default", source: "platform" });
  });

  it("says no route can be picked when nothing is connected", async () => {
    simulate({ fallbacks: [], source: "none" });
    const result = await run({ action: "pick", need: "cheap" });
    expect(result).toMatchObject({ status: "ok", source: "none", picks: [] });
    expect(String(result.note)).toContain("Connect a provider first");
  });

  it("refuses a need it does not know, without asking the router", async () => {
    const result = await run({ action: "pick", need: "quick" });
    expect(result).toMatchObject({ status: "error", error: "need_required" });
    expect(loopbackRequest).not.toHaveBeenCalled();
  });
});
