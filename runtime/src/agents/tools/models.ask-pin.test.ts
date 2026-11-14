/**
 * `models ask_pin` (routable model lists plan, phase 3, decision 3): an agent
 * that wants to pin itself, or what it starts, to a model the operator keeps out
 * of automatic use asks on a card; nothing is asked for a model that is not kept
 * out, and the operator's yes becomes one grant the pin writer spends. The
 * loopback gateway is faked; the permission-request registry is real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useFixtureCatalogue } from "../../../test/helpers/models.js";

const state = vi.hoisted(() => ({ notRoutable: ["player-one-fixture-pin/pin-flagship"] as string[] }));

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
        if (method === "routing.get") {
          return { notRoutableModels: state.notRoutable };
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
const { grantModelPin, redeemModelPinGrant, setRoutingDbPathForTests, closeRoutingStore } =
  await import("../routing/store.js");
const {
  configurePermissionRequests,
  listPermissionRequests,
  resetPermissionRequestsForTests,
  resolvePermissionRequest,
} = await import("../../permission-requests/registry.js");

const HELPER = "agent:helper:main";
const FLAGSHIP = "player-one-fixture-pin/pin-flagship";

type ToolResult = Record<string, unknown>;

function ask(params: Record<string, unknown>): Promise<ToolResult> {
  return (
    createModelsTool({
      sessionKey: HELPER,
      operatorDeviceTurn: { sessionKey: HELPER, agentId: "helper", origin: { origin: "operator", passedOn: false } },
    }).execute as (id: string, params: Record<string, unknown>) => Promise<ToolResult>
  )("call", { action: "ask_pin", ...params });
}

beforeEach(() => {
  setRoutingDbPathForTests(":memory:");
  state.notRoutable = [FLAGSHIP];
  resetPermissionRequestsForTests();
  configurePermissionRequests({
    describeAgent: async (id) => ({ id, name: id === "main" ? "Nova" : "Helper", sandboxed: false }),
    apply: async (record) => {
      if (record.change.kind === "model-pin") {
        grantModelPin(`${record.change.provider}/${record.change.model}`, Date.now() + 60_000);
      }
    },
    appendPassive: async () => undefined,
    deliverTurn: async () => undefined,
  });
});

afterEach(() => {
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
        "Helper asks to use Fixture Pin Flagship, which is kept out of automatic use, for itself or for what it starts",
    });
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
