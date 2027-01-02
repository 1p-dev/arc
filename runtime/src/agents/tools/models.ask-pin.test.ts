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
import { withTempHome } from "../../../test/helpers/temp-home.js";
import { saveAuthProfileStore } from "../auth-profiles/store.js";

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

// Whether the accounts behind a model can bill; undefined, no account tells.
const billing = vi.hoisted(() => ({ canBill: undefined as boolean | undefined }));
vi.mock("../availability/known-can-bill.js", () => ({ knownCanBill: () => billing.canBill }));

// Whether allowing the model also switches its account on; undefined, one is on already.
const account = vi.hoisted(() => ({ goesOn: undefined as "can_bill" | "cannot_bill" | undefined }));
vi.mock("../auth-profiles/allowed-model-account.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/allowed-model-account.js")>()),
  accountGoesOnWithModel: () => account.goesOn,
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
  billing.canBill = undefined;
  account.goesOn = undefined;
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
    // The answer warns that it may bill per use and is not to be done unasked, and names the switch's state.
    expect(String(result.warning)).toContain(`${FLAGSHIP} is used only when picked`);
    expect(String(result.warning)).toContain("bill per use");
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
    expect(String(result.warning)).toContain("bill per use");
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
    expect(String(again.warning)).toContain("bill per use");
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
    expect(String(result.message)).toContain("has not allowed agents to ask for it");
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

  /**
   * An account that is on for chat, on which the model is set to Pay per use and waits for its own yes. Only inside a
   * home of the test's own: the accounts file follows HOME, not the state dir, and would stay for the tests after it.
   */
  function saveWaitingAccount() {
    const at = "2026-12-01T00:00:00.000Z";
    const id = "player-one-fixture-pin:via:cliproxy:a1";
    saveAuthProfileStore({
      version: 1,
      accountYesSince: 1,
      profiles: {
        [id]: {
          type: "api_key",
          provider: "player-one-fixture-pin",
          key: "fixture-router", // secret-scan-ok -- test fixture
          accountKind: "subscription",
          servedKinds: ["chat"],
          servedModels: ["pin-flagship"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "a1",
            label: "Shop Gateway",
          },
        },
      },
      accountPlace: { [id]: "not_routable" },
      ownerBilling: { [id]: { models: { "pin-flagship": { mode: "pay_per_use", by: "operator", at } } } },
    });
    return { id, at };
  }

  it("asks on the model-allow card, and the yes allows the model for the kind", async () => {
    const result = await allow({ model: FLAGSHIP, reason: "The operator wants it used automatically" });
    expect(result).toMatchObject({ status: "ok", asked: true, pending: true, kind: "chat", model: FLAGSHIP });
    expect(String(result.warning)).toContain("bill per use");
    const [request] = listPermissionRequests();
    expect(request?.change).toMatchObject({ kind: "model-allow", routingKind: "chat", rowKey: FLAGSHIP });
    await resolvePermissionRequest({ id: request?.id ?? "", decision: "approve", resolvedBy: "operator" });
    expect(readModelSwitches("chat").allowed).toContain(FLAGSHIP);
  });

  it("names on the card the accounts a Pay per use model would bill on, and tells the agent none of them", async () => {
    await withTempHome(async () => {
      const { id, at } = saveWaitingAccount();
      const result = await allow({ model: FLAGSHIP, reason: "The operator wants it used automatically" });
      expect(result).toMatchObject({ status: "ok", asked: true });
      const [request] = listPermissionRequests();
      expect(request?.change).toMatchObject({
        kind: "model-allow",
        modelSwitch: "always",
        accounts: [{ profileId: id, setAt: at }],
      });
      expect(JSON.stringify(result)).not.toContain("Shop Gateway");
      expect(JSON.stringify(result)).not.toContain(id);
    });
  });

  it("asks on a card that speaks of a bill unless no account behind the model can add to one", async () => {
    expect((await allow({ model: FLAGSHIP, reason: "x" })).question).toContain("may bill per use");
    billing.canBill = false;
    const { question } = await allow({ model: FLAGSHIP, reason: "x" });
    expect(question).toContain("although it is used only when picked");
    expect(question).not.toMatch(/bill/);
  });

  it("asks on a card that says the account goes on too, when it does", async () => {
    expect((await allow({ model: FLAGSHIP, reason: "x" })).question).not.toContain("switches the account on");
    account.goesOn = "can_bill";
    const { question } = await allow({ model: FLAGSHIP, reason: "x" });
    expect(question).toContain("This also switches the account on for chat.");
    expect(question).toContain("including any that bill");
  });

  it("asks on the card for a model that waits for its own yes, though the operator's message names it", async () => {
    await withTempHome(async () => {
      const { id } = saveWaitingAccount();
      releaseText = holdRunOperatorText(RUN, "Let Player One use Fixture Pin Flagship by itself.");
      const result = await allow({ model: FLAGSHIP });
      expect(result).toMatchObject({ status: "ok", allowed: false, asked: true, pending: true });
      expect(String(result.note)).toContain("needs a yes of its own");
      expect(readModelSwitches("chat").allowed).not.toContain(FLAGSHIP);
      expect(listPermissionRequests()[0]?.change).toMatchObject({ kind: "model-allow", accounts: [{ profileId: id }] });
    });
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

  it.each([
    { action: "allow", call: allow },
    { action: "ask_pin", call: ask },
  ])("$action warns and refuses with the bill unless every account is known to add none", async ({ call }) => {
    const texts = async () => {
      setAgentsMayAskOutsideRouting(true);
      const { warning } = await call({ model: FLAGSHIP, reason: "x" });
      setAgentsMayAskOutsideRouting(false);
      const { message } = await call({ model: FLAGSHIP, reason: "x" });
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
});
