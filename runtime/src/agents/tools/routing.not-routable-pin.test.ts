/**
 * The routing tool is a pin by another door (canon/agent-model-choice.ts): an agent that writes its own chat's route,
 * an agent's route or a rule whose first model is outside routing goes through the one gate. While the operator lets
 * agents ask, it asks on a card whose yes writes the route as the operator's confirmed choice, or goes ahead when
 * the operator's own message in this turn names the model; with the switch off it is refused, and nothing is asked.
 * The loopback gateway is faked; the routing store and the permission-request registry are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const writes = vi.hoisted(() => [] as Array<{ method: string; params: Record<string, unknown> }>);

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string, params: Record<string, unknown>) => {
        if (method === "routing.get") {
          return { table: {} };
        }
        if (method === "routing.set" || method === "routing.session.set" || method === "routing.agentsMayAsk.set") {
          writes.push({ method, params });
          return { diagnostics: [] };
        }
        return {};
      },
    }),
  connectGatewayClient: vi.fn(),
  LoopbackGatewayClient: class {},
}));

// Whether the accounts behind a model can bill; undefined, no account tells.
const billing = vi.hoisted(() => ({
  canBill: undefined as boolean | undefined,
  byModel: {} as Record<string, boolean | undefined>,
}));
vi.mock("../availability/known-can-bill.js", () => ({
  knownCanBill: (_kind: string, row: { model: string }) =>
    row.model in billing.byModel ? billing.byModel[row.model] : billing.canBill,
}));

const { createRoutingTool } = await import("./routing.js");
const { applyModelDefaultChange } = await import("./model-defaults.js");
const { holdRunOperatorText } = await import("../run-operator-text.js");
const {
  closeRoutingStore,
  getSessionRouteEntry,
  grantModelPin,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setRoutingDbPathForTests,
} = await import("../routing/store.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

type ToolResult = Record<string, unknown>;

const CHAT = "agent:main:chat-1";
const RUN = "run-routing-pin";

function run(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createRoutingTool({
      sessionKey: CHAT,
      operatorDeviceTurn: {
        sessionKey: CHAT,
        agentId: "main",
        runId: RUN,
        origin: { origin: "operator", passedOn: false },
      },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", params);
}

const KEPT = "openai/gpt-6";
let releaseText: () => void = () => {};

beforeEach(() => {
  billing.canBill = undefined;
  billing.byModel = {};
  setRoutingDbPathForTests(":memory:");
  setModelNotRoutable(KEPT, true);
  // The operator lets agents ask for models outside routing; the switch's off state is its own case.
  setAgentsMayAskOutsideRouting(true);
  writes.length = 0;
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
    apply: async (record) => {
      if (record.change.kind === "model-default") {
        await applyModelDefaultChange(record.change);
      }
    },
    appendPassive: async () => undefined,
    deliverTurn: async () => undefined,
  });
});
afterEach(() => {
  releaseText();
  releaseText = () => {};
  resetPermissionRequestsForTests();
  closeRoutingStore();
  setRoutingDbPathForTests(null);
});

describe("an agent routing a chat, an agent or a rule at a model outside routing", () => {
  it("asks on a card for its own chat's route, and the yes writes it as the operator's confirmed choice", async () => {
    const result = await run({ action: "set_chat", models: [KEPT, "anthropic/opus"], reason: "The review needs it" });
    expect(result).toMatchObject({ status: "ok", pending: true, route: `chat:${CHAT}`, outsideRouting: [KEPT] });
    expect(String(result.warning)).toContain(`${KEPT} is used only when picked`);
    expect(writes).toEqual([]);
    const [request] = listPermissionRequests();
    expect(request?.question).toContain(
      "which is used only when picked and may bill per use, in this chat's own route",
    );
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(getSessionRouteEntry(CHAT)).toEqual({ use: { models: [KEPT, "anthropic/opus"] }, setBy: "confirmed" });
  });

  it("leaves the bill out of the card when no account behind the model can add to one", async () => {
    billing.canBill = false;
    await run({ action: "set_chat", models: [KEPT], reason: "The review needs it" });
    const [request] = listPermissionRequests();
    expect(request?.question).toContain("which is used only when picked, in this chat's own route");
  });

  it("warns and refuses with the bill unless every account is known to add none", async () => {
    const texts = async () => {
      setAgentsMayAskOutsideRouting(true);
      const { warning } = await run({ action: "set_chat", models: [KEPT], reason: "x" });
      setAgentsMayAskOutsideRouting(false);
      const { message } = await run({ action: "set_chat", models: [KEPT], reason: "x" });
      return [String(warning), String(message)];
    };
    for (const canBill of [undefined, true]) {
      billing.canBill = canBill;
      for (const text of await texts()) {
        expect(text).toContain("may bill per use");
      }
    }
    billing.canBill = false;
    for (const text of await texts()) {
      expect(text).toContain("used only when picked");
      expect(text).not.toMatch(/bill/);
    }
  });

  it("keeps the bill when one of several models is known to add none and no account tells of another", async () => {
    const OTHER = "openai/gpt-6-mini";
    setModelNotRoutable(OTHER, true);
    billing.byModel = { "gpt-6": false, "gpt-6-mini": undefined };
    const { warning } = await run({ action: "set_chat", models: [KEPT, OTHER], reason: "x" });
    expect(String(warning)).toContain("may bill per use");
    expect(listPermissionRequests()[0]?.question).toContain("may bill per use");
    setAgentsMayAskOutsideRouting(false);
    const { message } = await run({ action: "set_chat", models: [KEPT, OTHER], reason: "x" });
    expect(String(message)).toContain("may bill per use");
  });

  it("asks for the first model of an agent's route, and writes nothing until the yes", async () => {
    expect(
      await run({ action: "set_agent", agentId: "helper", models: [KEPT, "anthropic/opus"], reason: "x" }),
    ).toMatchObject({ status: "ok", pending: true, route: "agent:helper" });
    expect(writes).toEqual([]);
  });

  it("goes ahead with no card when the operator's message in this turn names the model, and warns", async () => {
    releaseText = holdRunOperatorText(RUN, "Route this chat through openai/gpt-6 for now.");
    const result = await run({ action: "set_chat", models: [KEPT] });
    expect(result).toMatchObject({ status: "ok", chain: [KEPT] });
    expect(String(result.warning)).toContain("You chose it because the operator's message in this turn names it.");
    expect(getSessionRouteEntry(CHAT)).toEqual({ use: { models: [KEPT] }, setBy: "told" });
    expect(listPermissionRequests()).toEqual([]);
  });

  it("is refused with the switch off, even when the operator named it, and asks nothing", async () => {
    setAgentsMayAskOutsideRouting(false);
    releaseText = holdRunOperatorText(RUN, "Route this chat through openai/gpt-6.");
    const result = await run({ action: "set_chat", models: [KEPT] });
    expect(result).toMatchObject({ status: "error", error: "outside_routing_off" });
    expect(writes).toEqual([]);
    expect(listPermissionRequests()).toEqual([]);
    expect(await run({ action: "set_agent", agentId: "helper", models: [KEPT], reason: "x" })).toMatchObject({
      error: "outside_routing_off",
    });
  });

  it("is written as the operator's confirmed choice with a pin's waiting yes, which is spent", async () => {
    grantModelPin(KEPT, Date.now() + 60_000);
    const result = await run({ action: "set_chat", models: [KEPT] });
    expect(result).toMatchObject({ status: "ok" });
    expect(String(result.warning)).toContain(`${KEPT} is used only when picked`);
    expect(getSessionRouteEntry(CHAT)).toEqual({ use: { models: [KEPT] }, setBy: "confirmed" });
    expect(await run({ action: "set_chat", models: [KEPT], reason: "x" })).toMatchObject({ pending: true });
  });

  it("leaves a route of models inside routing alone", async () => {
    expect(await run({ action: "set_chat", models: ["anthropic/opus"] })).toMatchObject({ status: "ok" });
    expect(await run({ action: "set_default", models: ["anthropic/opus"] })).toMatchObject({ status: "ok" });
  });
});

describe("an agent and the switch", () => {
  it("turns it off freely, and is refused turning it on, asking nothing", async () => {
    expect(await run({ action: "agents_may_ask", on: true })).toMatchObject({
      status: "error",
      error: "operator_only",
    });
    expect(writes).toEqual([]);
    expect(listPermissionRequests()).toEqual([]);
    expect(await run({ action: "agents_may_ask", on: false })).toMatchObject({
      status: "ok",
      agentsMayAskOutsideRouting: false,
    });
    expect(writes).toEqual([{ method: "routing.agentsMayAsk.set", params: { on: false } }]);
  });
});
