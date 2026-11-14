/**
 * `models ask_pin` (routable model lists plan, phase 3, decision 3): an agent
 * that wants to pin itself, or what it starts, to a model the operator keeps out
 * of automatic use asks on a card; nothing is asked for a model that is not kept
 * out, and the operator's yes becomes one grant the pin writer spends. Whether
 * a pin needs the card is the pin writer's own gate, asked in-process over a
 * routing store in memory. The loopback gateway is faked; the
 * permission-request registry is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";

const catalog = [
  { provider: "player-one-fixture-pin", id: "pin-flagship", name: "Fixture Pin Flagship" },
  { provider: "player-one-fixture-pin", id: "pin-small", name: "Fixture Pin Small" },
];

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: unknown) => Promise<unknown>) =>
    fn({
      request: async (method: string) => {
        if (method === "models.list") {
          return { models: catalog };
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

const { createModelsTool } = await import("./models.js");
const { holdRunOperatorText } = await import("../run-operator-text.js");
const {
  grantModelPin,
  redeemModelPinGrant,
  readModelSwitches,
  setAgentsMayAskOutsideRouting,
  setModelNotRoutable,
  setModelSwitch,
  setRoutingDbPathForTests,
  closeRoutingStore,
} = await import("../routing/store.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

const HELPER = "agent:helper:main";
const FLAGSHIP = "player-one-fixture-pin/pin-flagship";

type ToolResult = Record<string, unknown>;

const RUN = "run-ask-pin";

function ask(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({
      sessionKey: HELPER,
      operatorDeviceTurn: {
        sessionKey: HELPER,
        agentId: "helper",
        runId: RUN,
        origin: { origin: "operator", passedOn: false },
      },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", { action: "ask_pin", ...params });
}

let releaseText: () => void = () => {};

beforeEach(() => {
  setRoutingDbPathForTests(":memory:");
  setModelNotRoutable(FLAGSHIP, true);
  // The operator lets agents ask for models outside routing; the switch's off state has its own cases below.
  setAgentsMayAskOutsideRouting(true);
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
    apply: async (record) => {
      if (record.change.kind === "model-pin") {
        grantModelPin(`${record.change.provider}/${record.change.model}`, Date.now() + 60_000);
      }
      if (record.change.kind === "model-allow") {
        setModelSwitch("chat", record.change.rowKey, "always");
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

describe("models ask_pin", () => {
  it("raises a card for a model kept out, and the operator's yes becomes one grant", async () => {
    const result = await ask({ model: FLAGSHIP, reason: "The review needs the strongest model" });
    expect(result).toMatchObject({
      status: "ok",
      asked: true,
      pending: true,
      model: FLAGSHIP,
      question:
        "Helper asks to use Fixture Pin Flagship, which is used only when picked, for itself or for what it starts",
    });
    // The answer warns that it bills per token and is not to be done unasked, and names the switch's state.
    expect(String(result.warning)).toContain(`${FLAGSHIP} is outside the routing list`);
    expect(String(result.warning)).toContain("bill per token");
    expect(String(result.warning)).toContain("Do not choose a model like this unless the operator asked for it.");
    expect(String(result.warning)).toContain("has allowed agents to ask");
    const [request] = listPermissionRequests();
    expect(request).toMatchObject({ requesterId: "helper", change: { kind: "model-pin", model: "pin-flagship" } });
    expect(redeemModelPinGrant(FLAGSHIP)).toBe(false);
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(redeemModelPinGrant(FLAGSHIP)).toBe(true);
    expect(redeemModelPinGrant(FLAGSHIP)).toBe(false);
  });

  it("grants nothing when the operator says no", async () => {
    await ask({ model: FLAGSHIP, reason: "x" });
    const [request] = listPermissionRequests();
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "deny", resolvedBy: "operator" });
    expect(redeemModelPinGrant(FLAGSHIP)).toBe(false);
  });

  it("asks nothing for a model that is not kept out, and nothing without a reason or a model", async () => {
    expect(await ask({ model: "player-one-fixture-pin/pin-small", reason: "x" })).toMatchObject({
      status: "ok",
      asked: false,
    });
    expect(await ask({ model: FLAGSHIP })).toMatchObject({ status: "error", error: "reason_required" });
    expect(await ask({ reason: "x" })).toMatchObject({ status: "error", error: "model_required" });
    expect(listPermissionRequests()).toEqual([]);
  });

  it("asks once for the same pin", async () => {
    await ask({ model: FLAGSHIP, reason: "x" });
    expect(await ask({ model: FLAGSHIP, reason: "x" })).toMatchObject({ pending: true, alreadyAsked: true });
    expect(listPermissionRequests()).toHaveLength(1);
  });
});

describe("models ask_pin when the operator named the model, and the switch", () => {
  it("goes ahead with no card when the operator's message in this turn names it, and still warns", async () => {
    releaseText = holdRunOperatorText(RUN, "Use Fixture Pin Flagship for the review, please.");
    const result = await ask({ model: FLAGSHIP, reason: "The operator asked for it" });
    expect(result).toMatchObject({ status: "ok", asked: false, model: FLAGSHIP });
    expect(String(result.warning)).toContain("bill per token");
    expect(String(result.warning)).toContain("You chose it because the operator's message in this turn names it.");
    expect(listPermissionRequests()).toEqual([]);
    // ask_pin pins nothing, so it opens no pin another agent could spend: switch checks the message again and pins.
    expect(String(result.note)).toContain("Pin it with models(action=switch) in this turn.");
    expect(redeemModelPinGrant(FLAGSHIP)).toBe(false);
  });

  it("honours the operator's yes already given: asked again, it says the pin is waiting and raises no second card", async () => {
    await ask({ model: FLAGSHIP, reason: "x" });
    const [request] = listPermissionRequests();
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    const again = await ask({ model: FLAGSHIP, reason: "x" });
    expect(again).toMatchObject({ status: "ok", asked: false });
    expect(String(again.note)).toContain("is waiting");
    expect(String(again.warning)).toContain("bill per token");
    expect(listPermissionRequests().filter((entry) => entry.status === "pending")).toEqual([]);
  });

  it("asks on the card when the operator's message does not name it, and says the instruction did not count", async () => {
    releaseText = holdRunOperatorText(RUN, "Run the review.");
    const result = await ask({ model: FLAGSHIP, reason: "x", instruction: "message" });
    expect(result).toMatchObject({ status: "ok", asked: true, pending: true });
    expect(String(result.note)).toContain("The instruction did not count");
    expect(listPermissionRequests()).toHaveLength(1);
  });

  it("refuses with the switch off, even when the operator named it, and asks nothing", async () => {
    setAgentsMayAskOutsideRouting(false);
    releaseText = holdRunOperatorText(RUN, "Use Fixture Pin Flagship.");
    const result = await ask({ model: FLAGSHIP, reason: "x" });
    expect(result).toMatchObject({ status: "error", error: "outside_routing_off" });
    expect(String(result.message)).toContain("has not allowed agents to use models outside routing");
    expect(String(result.message)).toContain("The operator can pick it in the model picker.");
    expect(listPermissionRequests()).toEqual([]);
    expect(redeemModelPinGrant(FLAGSHIP)).toBe(false);
  });
});

describe("models allow", () => {
  function allow(params: Record<string, unknown>): Promise<ToolResult> {
    return (
      createModelsTool({
        sessionKey: HELPER,
        operatorDeviceTurn: {
          sessionKey: HELPER,
          agentId: "helper",
          runId: RUN,
          origin: { origin: "operator", passedOn: false },
        },
      }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
    )("call", { action: "allow", ...params });
  }

  it("asks on the model-allow card, and the yes allows the model for the kind", async () => {
    const result = await allow({ model: FLAGSHIP, reason: "The operator wants it used automatically" });
    expect(result).toMatchObject({ status: "ok", asked: true, pending: true, kind: "chat", model: FLAGSHIP });
    expect(String(result.warning)).toContain("bill per token");
    const [request] = listPermissionRequests();
    expect(request?.change).toMatchObject({ kind: "model-allow", routingKind: "chat", rowKey: FLAGSHIP });
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(readModelSwitches("chat").allowed).toContain(FLAGSHIP);
  });

  it("allows it at once when the operator's message names it, and refuses with the switch off", async () => {
    releaseText = holdRunOperatorText(RUN, "Let Player One use Fixture Pin Flagship by itself.");
    const told = await allow({ model: FLAGSHIP });
    expect(told).toMatchObject({ status: "ok", allowed: true });
    expect(readModelSwitches("chat").allowed).toContain(FLAGSHIP);
    setModelNotRoutable(FLAGSHIP, true);
    setAgentsMayAskOutsideRouting(false);
    expect(await allow({ model: FLAGSHIP, reason: "x" })).toMatchObject({
      status: "error",
      error: "outside_routing_off",
    });
  });
});
