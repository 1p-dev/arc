/**
 * An agent's chat route that puts a model that bills per use ahead of the
 * models in the operator's plan changes what bills first, so the routing tool
 * does not write it: it asks the operator on the `model-default` card, the
 * main agent included, and the approval writes the chain (the routing
 * experience, lane 8a). A plan model first stays free, and so does a route on
 * an instance with no plan. The loopback gateway is faked; the
 * permission-request registry is real, with a host whose apply is the real
 * model-defaults helper, so a write of a chain that bills first can only come
 * from the approval.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";

const state = vi.hoisted(() => ({
  table: {} as Record<string, unknown>,
  models: [] as Record<string, unknown>[],
  writes: [] as Record<string, unknown>[],
  /** The router's connected providers, in its discovery order. */
  connected: [] as string[],
  /** Whether Auto has a chat model used automatically (auto-model/available.ts). */
  autoRoutable: true,
}));

vi.mock("../routing/router.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/router.js")>()),
  resolveProviderConnectivity: () => ({ ids: state.connected, disabled: new Set<string>() }),
}));

vi.mock("../auto-model/available.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-model/available.js")>()),
  autoHasRoutableChoice: () => state.autoRoutable,
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown> = {}) => {
        if (method === "routing.get") {
          return { table: structuredClone(state.table) };
        }
        if (method === "routing.set") {
          state.table = structuredClone(params.table as Record<string, unknown>);
          state.writes.push(state.table);
          return { diagnostics: [] };
        }
        if (method === "models.list") {
          return { models: state.models };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({ agents: { list: [{ id: "main", default: true }, { id: "helper" }] } }),
}));

useFixtureCatalogue();

const { createRoutingTool } = await import("./routing.js");
const { applyModelDefaultChange, resolveModelDefaultChange } = await import("./model-defaults.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

const MAIN = "agent:main:main";
const PLAN = "fx-plan/plan-a";
const KEY = "fx-key/key-pro";

/** A plan row and a key row, as models.list answers them. */
const PLAN_AND_KEY = [
  { provider: "fx-plan", id: "plan-a", name: "Plan A", billing: "in_your_plan", connected: true, decidedBy: "nothing" },
  { provider: "fx-key", id: "key-pro", name: "Key Pro", billing: "pay_per_use", connected: true, decidedBy: "nothing" },
];

type ToolResult = Record<string, unknown>;

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createRoutingTool({
      sessionKey: MAIN,
      operatorDeviceTurn: { sessionKey: MAIN, agentId: "main", origin: { origin: "operator", passedOn: false } },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", params);
}

async function approveTheCard(): Promise<void> {
  const [request] = listPermissionRequests();
  await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
}

beforeEach(() => {
  state.table = { default: { models: [PLAN] } };
  state.models = PLAN_AND_KEY;
  state.writes = [];
  state.connected = ["fx-plan", "fx-key"];
  state.autoRoutable = true;
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
    // The host's own check before a card is raised: the change can still be made.
    checkChange: async (_target, change) => {
      if (change.kind !== "model-default") {
        return null;
      }
      const resolved = await resolveModelDefaultChange(change);
      return resolved.ok ? null : resolved.reason;
    },
    apply: async (record) => {
      if (record.change.kind === "model-default") {
        await applyModelDefaultChange(record.change);
      }
    },
    appendPassive: async () => undefined,
    deliverTurn: async () => undefined,
  });
});

afterEach(() => resetPermissionRequestsForTests());

describe("routing: a model that bills per use ahead of the plan asks the operator", () => {
  it("asks for the main agent's default chain, writes nothing, and the approval writes it", async () => {
    expect(await run({ action: "set_default", models: [KEY, PLAN] })).toMatchObject({
      status: "error",
      error: "reason_required",
    });
    expect(listPermissionRequests()).toEqual([]);
    const asked = await run({ action: "set_default", models: [KEY, PLAN], reason: "the operator wants Key Pro first" });
    expect(asked).toMatchObject({ status: "ok", applied: false, pending: true, aheadOfPlan: [KEY] });
    expect(String(asked.question)).toContain(
      "put Key Pro, which bills per use, ahead of the models in your plan in the default chat route",
    );
    expect(listPermissionRequests()[0]).toMatchObject({
      change: { kind: "model-default", setting: "chat-route", route: { target: "default", models: [KEY, PLAN] } },
    });
    expect(state.writes).toEqual([]);
    await approveTheCard();
    expect(state.table).toEqual({ default: { models: [KEY, PLAN] } });
  });

  it("asks for an agent's chain that leaves the plan out, and writes the agent's rule on approval", async () => {
    expect(
      await run({ action: "set_agent", agentId: "helper", models: [KEY], reason: "helper drafts on Key Pro" }),
    ).toMatchObject({ pending: true });
    expect(state.writes).toEqual([]);
    await approveTheCard();
    expect(state.table.rules).toEqual([
      { id: "agent-helper", when: [{ provider: "agent", value: "helper" }], use: { models: [KEY] } },
    ]);
  });

  it("asks for an existing rule's chain and writes its chain alone, and refuses a new rule that leads with one", async () => {
    state.table = {
      default: { models: [PLAN] },
      rules: [{ id: "voice", when: [{ provider: "surface", value: "voice" }], use: { models: [PLAN] } }],
    };
    const when = [{ provider: "surface", value: "voice" }];
    expect(
      await run({ action: "set_rule", ruleId: "voice", when, models: [KEY, PLAN], reason: "faster voice" }),
    ).toMatchObject({ pending: true });
    await approveTheCard();
    expect(state.table.rules).toEqual([{ id: "voice", when, use: { models: [KEY, PLAN] } }]);

    const fresh = await run({ action: "set_rule", ruleId: "night", when, models: [KEY], reason: "x" });
    expect(fresh).toMatchObject({ status: "error", error: "operator_only" });
    expect(String(fresh.message)).toContain("in the operator's plan leading its chain");
    expect(state.writes).toHaveLength(1);
  });

  it("asks for an Auto route's models never, and for a key's spelling the router reads as the same row", async () => {
    expect(await run({ action: "set_agent", agentId: "helper", auto: true, models: [KEY, PLAN] })).toMatchObject({
      status: "ok",
    });
    expect(listPermissionRequests()).toEqual([]);
    expect(await run({ action: "set_default", models: ["FX-KEY/key-pro[high]", PLAN], reason: "x" })).toMatchObject({
      pending: true,
    });
  });

  it("asks nothing when a route of keys alone swaps one key for another", async () => {
    state.table = {
      default: { models: [PLAN] },
      rules: [{ id: "agent-helper", when: [{ provider: "agent", value: "helper" }], use: { models: [KEY] } }],
    };
    state.models = [
      ...PLAN_AND_KEY,
      {
        provider: "fx-key",
        id: "key-mini",
        name: "Key Mini",
        billing: "pay_per_use",
        connected: true,
        decidedBy: "nothing",
      },
    ];
    expect(await run({ action: "set_agent", agentId: "helper", models: ["fx-key/key-mini"] })).toMatchObject({
      status: "ok",
    });
    expect(listPermissionRequests()).toEqual([]);
  });

  it("keeps out of an Auto pick a listed model that does not run by itself, asking nothing, and refuses a list of only those", async () => {
    const BLOCKED = "fx-key/key-mini";
    state.models = [
      ...PLAN_AND_KEY,
      {
        provider: "fx-key",
        id: "key-mini",
        name: "Key Mini",
        billing: "pay_per_use",
        connected: true,
        decidedBy: "blocked",
      },
    ];
    const written = await run({ action: "set_agent", agentId: "helper", auto: true, models: [BLOCKED, PLAN] });
    expect(written).toMatchObject({ status: "ok", models: [PLAN], skipped: [BLOCKED] });
    expect(state.table.rules).toEqual([
      { id: "agent-helper", when: [{ provider: "agent", value: "helper" }], use: { auto: true, models: [PLAN] } },
    ]);
    expect(listPermissionRequests()).toEqual([]);

    const writes = state.writes.length;
    const refused = await run({ action: "set_default", auto: true, models: [BLOCKED, "fx-gone/unknown"] });
    expect(refused).toMatchObject({ status: "error", error: "model_not_routable" });
    // An Auto pick of every model, while no chat model is used automatically, is refused too.
    state.autoRoutable = false;
    expect(
      await run({ action: "set_rule", ruleId: "night", when: [{ provider: "surface", value: "voice" }], auto: true }),
    ).toMatchObject({
      status: "error",
      error: "model_not_routable",
    });
    expect(state.writes).toHaveLength(writes);
    expect(listPermissionRequests()).toEqual([]);
  });

  it("asks for a clear of the provider order when the implicit default would then lead with a provider billing per use", async () => {
    // The router puts its preferred providers (Anthropic first) ahead of the rest once the order no longer ranks them.
    state.models = [
      PLAN_AND_KEY[0],
      {
        provider: "anthropic",
        id: "claude-x",
        name: "Claude X",
        billing: "pay_per_use",
        connected: true,
        decidedBy: "nothing",
      },
    ];
    state.connected = ["fx-plan", "anthropic"];
    state.table = { default: { models: [PLAN] }, providerOrder: ["fx-plan"] };
    const asked = await run({ action: "set_provider_order", providers: [], reason: "the operator wants no order" });
    expect(asked).toMatchObject({ pending: true, aheadOfPlan: ["anthropic"] });
    expect(String(asked.question)).toContain("clear the provider order");
    await approveTheCard();
    expect(state.table).not.toHaveProperty("providerOrder");
    // A provider's alias is the provider: z.ai ahead of the plan is zai ahead of it.
    state.models = [
      PLAN_AND_KEY[0],
      { provider: "zai", id: "glm-x", name: "GLM X", billing: "pay_per_use", connected: true, decidedBy: "nothing" },
    ];
    state.connected = ["fx-plan", "zai"];
    expect(await run({ action: "set_provider_order", providers: ["z.ai"], reason: "x" })).toMatchObject({
      pending: true,
    });
  });

  it("asks for a provider order that puts a provider billing per use ahead of the plan's, and writes it on approval", async () => {
    expect(await run({ action: "set_provider_order", providers: ["fx-key"] })).toMatchObject({
      status: "error",
      error: "reason_required",
    });
    const asked = await run({
      action: "set_provider_order",
      providers: ["fx-key"],
      reason: "the operator wants the key first",
    });
    expect(asked).toMatchObject({ status: "ok", applied: false, pending: true, aheadOfPlan: ["fx-key"] });
    expect(String(asked.question)).toContain("ahead of the providers in your plan in the provider order");
    expect(listPermissionRequests()[0]).toMatchObject({
      change: { kind: "model-default", setting: "provider-order", provider: "fx-key", order: ["fx-key"] },
    });
    expect(state.writes).toEqual([]);
    await approveTheCard();
    expect(state.table).toMatchObject({ providerOrder: ["fx-key"] });
  });

  it("writes at once a provider order that puts the plan first, a clear, and any order on an instance with no plan", async () => {
    state.table = { default: { models: [PLAN] }, providerOrder: ["fx-key"] };
    expect(await run({ action: "set_provider_order", providers: ["fx-plan", "fx-key"] })).toMatchObject({
      status: "ok",
    });
    expect(state.table.providerOrder).toEqual(["fx-plan", "fx-key"]);
    expect(await run({ action: "set_provider_order", providers: [] })).toMatchObject({ status: "ok" });
    expect(state.table).not.toHaveProperty("providerOrder");
    state.models = PLAN_AND_KEY.filter((row) => row.billing === "pay_per_use");
    expect(await run({ action: "set_provider_order", providers: ["fx-key"] })).toMatchObject({ status: "ok" });
    // A provider kept out of chat serves nothing by itself, so putting it first moves no bill.
    state.models = [
      ...PLAN_AND_KEY.filter((row) => row.billing === "in_your_plan"),
      { ...PLAN_AND_KEY[1], decidedBy: "account" },
    ];
    expect(await run({ action: "set_provider_order", providers: ["fx-key", "fx-plan"] })).toMatchObject({
      status: "ok",
    });
    expect(listPermissionRequests()).toEqual([]);
  });

  it("writes at once a chain that puts the plan first, and any chain on an instance with no plan", async () => {
    expect(await run({ action: "set_default", models: [PLAN, KEY] })).toMatchObject({ status: "ok" });
    expect(state.table).toEqual({ default: { models: [PLAN, KEY] } });
    state.table = { default: { models: [KEY] } };
    state.models = PLAN_AND_KEY.filter((row) => row.billing === "pay_per_use");
    expect(await run({ action: "set_agent", agentId: "helper", models: [KEY] })).toMatchObject({ status: "ok" });
    expect(listPermissionRequests()).toEqual([]);
  });
});
