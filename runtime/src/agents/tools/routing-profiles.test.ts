import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveAuthProfileStore } from "../auth-profiles.js";

// The routing tool's profile actions (lane W): the agent equivalent of Admin › Harnesses › Profiles and of an agent's
// routing profile choice, through the same calls. A harness agent's profile is changed through the check its settings
// pass, as the agent asking; a profile an agent's own route on Arc's runner uses is spent like a route, so putting a
// model that bills per use ahead of the plan's models there is the operator's.

const world = vi.hoisted(() => ({
  request: vi.fn(),
  harness: undefined as unknown,
  update: vi.fn(),
}));

vi.mock("../../gateway/loopback/client.js", () => ({
  withLoopbackGateway: async (fn: (client: { request: typeof world.request }) => Promise<unknown>) =>
    await fn({ request: world.request }),
}));
vi.mock("../agent-harness/store.js", () => ({ getAgentHarness: () => world.harness }));
vi.mock("../agent-harness/update.js", () => ({ updateHarnessAgent: world.update }));
vi.mock("../agent-harness/update-deps.js", () => ({ defaultHarnessUpdateDeps: () => ({}) }));
vi.mock("../agent-harness/execution-kind.js", () => ({ rosterHarnessOf: (row: unknown) => row }));

const { runRoutingProfileAction } = await import("./routing-profiles.js");
type RoutingProfileToolDeps = Parameters<typeof runRoutingProfileAction>[2];

type Uses = { harnessAgents: string[]; agents: string[]; rules: string[]; default: boolean };
const NO_USES: Uses = { harnessAgents: [], agents: [], rules: [], default: false };
const profile = (id: string, usedBy: Uses = NO_USES, models = ["openai/gpt-6"]) => ({
  id,
  label: id,
  models,
  onLimit: "fallover",
  usedBy,
});

function gatewayAnswers(profiles: unknown[]) {
  world.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "routing.profiles.list") {
      return { profiles };
    }
    return { method, ...params };
  });
}

/** A gate that refuses every model kept out, as with no yes held. */
const NO_YES = {
  refusal: (ref: { provider: string; model: string }) => ({
    kind: "MODEL_NOT_ROUTABLE" as const,
    candidate: `${ref.provider}/${ref.model}`,
    message: "Ask for it with the models tool (action=ask_pin).",
  }),
  spend: () => false,
};

/** The tool's deps: nothing kept out of automatic use, no yes held, and a lock that only runs the write. */
function gates(over: Partial<RoutingProfileToolDeps> = {}): RoutingProfileToolDeps {
  return {
    billingAhead: async () => [],
    outsideRouting: () => [],
    pinGate: NO_YES,
    withLock: async (fn) => await fn(),
    ...over,
  };
}

const writes = () => world.request.mock.calls.filter(([method]) => method !== "routing.profiles.list");

beforeEach(() => {
  world.request.mockReset();
  world.update.mockReset();
  world.harness = undefined;
});

describe("the routing tool's profile actions", () => {
  it("list every profile through the call the page reads", async () => {
    gatewayAnswers([profile("mine")]);
    expect(await runRoutingProfileAction("profiles", {}, gates())).toMatchObject({
      status: "ok",
      profiles: [{ id: "mine" }],
    });
  });

  it("write a profile, its chain checked against the one it replaces, under the table's lock", async () => {
    gatewayAnswers([profile("mine", { ...NO_USES, harnessAgents: ["robin"] }, ["anthropic/claude-opus-5-5"])]);
    const billingAhead = vi.fn(async (): Promise<string[]> => []);
    const withLock = vi.fn(async (fn: () => Promise<unknown>) => await fn()) as RoutingProfileToolDeps["withLock"];
    const out = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["openai/gpt-6 [HIGH]"], onLimit: "wait" },
      gates({ billingAhead, withLock }),
    );
    expect(out).toMatchObject({ status: "ok" });
    expect(withLock).toHaveBeenCalledTimes(1);
    expect(billingAhead).toHaveBeenCalledWith(["openai/gpt-6[high]"], { replaces: ["anthropic/claude-opus-5-5"] });
    expect(writes()).toEqual([
      ["routing.profiles.set", { id: "mine", models: ["openai/gpt-6[high]"], onLimit: "wait" }],
    ]);
  });

  // Review of lane W, finding 1: the profile's models meet the operator's rules as a route's do.
  it("leave to the operator a profile that puts a model that bills ahead of the plan's", async () => {
    gatewayAnswers([profile("mine")]);
    const out = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["openai/gpt-6"] },
      gates({ billingAhead: async () => ["openai/gpt-6"] }),
    );
    expect(out).toMatchObject({ status: "error", error: "operator_only" });
    expect(writes()).toEqual([]);
  });

  it("refuse a later model kept out of automatic use, and a first one without the operator's yes, spending a yes given", async () => {
    gatewayAnswers([profile("mine")]);
    const later = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["anthropic/claude-opus-5-5", "openai/kept"] },
      gates({ outsideRouting: () => [{ index: 1, key: "openai/kept" }] }),
    );
    expect(later).toMatchObject({ status: "error", error: "model_not_routable" });
    const first = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["openai/kept"] },
      gates({ outsideRouting: () => [{ index: 0, key: "openai/kept" }] }),
    );
    expect(first).toMatchObject({ status: "error", error: "operator_only" });
    expect(writes()).toEqual([]);
    const spend = vi.fn(() => true);
    const granted = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["openai/kept"] },
      gates({ outsideRouting: () => [{ index: 0, key: "openai/kept" }], pinGate: { refusal: () => null, spend } }),
    );
    expect(granted).toMatchObject({ status: "ok" });
    expect(spend).toHaveBeenCalledWith({ provider: "openai", model: "kept" });
  });

  it("change a harness agent's profile through its settings' one check, as the agent asking", async () => {
    world.harness = { agentId: "robin" };
    world.update.mockResolvedValue({ ok: true, agentId: "robin", harness: {}, changed: ["routingProfile"] });
    const out = await runRoutingProfileAction(
      "assign_profile",
      { agentId: "robin", profile: "mine" },
      gates({ sessionKey: "agent:main:main", runId: "run-1" }),
    );
    expect(out).toMatchObject({ status: "ok", changed: ["routingProfile"] });
    expect(world.update).toHaveBeenCalledWith(
      {
        agentId: "robin",
        patch: { routingProfile: "mine" },
        editor: { kind: "agent", sessionKey: "agent:main:main", runId: "run-1" },
      },
      {},
    );
    expect(writes()).toEqual([]);
  });

  it("say a harness agent's refusal in its own words", async () => {
    world.harness = { agentId: "robin" };
    world.update.mockResolvedValue({
      ok: false,
      error: "unknown_routing_profile",
      message: "There is no routing profile 'x'.",
    });
    expect(await runRoutingProfileAction("assign_profile", { agentId: "robin", profile: "x" }, gates())).toEqual({
      status: "error",
      error: "unknown_routing_profile",
      message: "There is no routing profile 'x'.",
    });
  });

  it("leave to the operator giving an agent on Arc's runner a profile that puts a model that bills ahead", async () => {
    gatewayAnswers([profile("mine")]);
    const out = await runRoutingProfileAction(
      "assign_profile",
      { agentId: "scout", profile: "mine" },
      gates({ billingAhead: async () => ["openai/gpt-6"] }),
    );
    expect(out).toMatchObject({ status: "error", error: "operator_only" });
    expect(writes()).toEqual([]);
    gatewayAnswers([profile("mine")]);
    await runRoutingProfileAction("assign_profile", { agentId: "scout", profile: "mine" }, gates());
    expect(writes()).toEqual([["routing.profiles.assign", { agentId: "scout", profile: "mine" }]]);
  });

  it("remove a profile through the call the page makes, and refuse one with no id", async () => {
    gatewayAnswers([]);
    await runRoutingProfileAction("remove_profile", { profile: "mine" }, gates());
    expect(writes()).toEqual([["routing.profiles.remove", { id: "mine" }]]);
    expect(await runRoutingProfileAction("remove_profile", {}, gates())).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
  });
});

// Re-review of lane W, C: a profile's first model kept out of automatic use passes the same check an agent's pin of it
// does (`resolveAgentNotRoutablePinRefusal`), the operator's "agents may ask" switch included, not a bare look for a
// grant; and no yes lets a later model through.
describe("the routing tool's profile actions, on the operator's real rules", () => {
  let store: typeof import("../routing/store.js");
  let gate: typeof import("../harness-chat-model/pin-gate.js");

  beforeEach(async () => {
    store = await import("../routing/store.js");
    gate = await import("../harness-chat-model/pin-gate.js");
    store.setRoutingDbPathForTests(":memory:");
    store.setModelNotRoutable("openai/kept", true);
    store.grantModelPin("openai/kept", Date.now() + 60_000);
  });
  afterEach(() => {
    store.closeRoutingStore();
    store.setRoutingDbPathForTests(null);
  });

  const real = () =>
    gates({ outsideRouting: () => [{ index: 0, key: "openai/kept" }], pinGate: gate.HARNESS_PIN_GATE });

  it("refuses a first model the operator said yes to while their switch for agents asking is off", async () => {
    store.setAgentsMayAskOutsideRouting(false);
    gatewayAnswers([profile("mine")]);
    const out = await runRoutingProfileAction("set_profile", { profile: "mine", models: ["openai/kept"] }, real());
    expect(out).toMatchObject({ status: "error", error: "operator_only" });
    expect(writes()).toEqual([]);
    // The yes is still there for when the switch is on.
    expect(store.hasModelPinGrant("openai/kept")).toBe(true);
  });

  it("takes it on their yes with the switch on, spending the yes once", async () => {
    store.setAgentsMayAskOutsideRouting(true);
    gatewayAnswers([profile("mine")]);
    expect(
      await runRoutingProfileAction("set_profile", { profile: "mine", models: ["openai/kept"] }, real()),
    ).toMatchObject({ status: "ok" });
    expect(store.hasModelPinGrant("openai/kept")).toBe(false);
    gatewayAnswers([profile("mine")]);
    expect(
      await runRoutingProfileAction("set_profile", { profile: "mine", models: ["openai/kept"] }, real()),
    ).toMatchObject({ status: "error", error: "operator_only" });
  });

  it("refuses it after the first model whatever yes is held, since a later model runs by itself", async () => {
    store.setAgentsMayAskOutsideRouting(true);
    gatewayAnswers([profile("mine")]);
    const out = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["anthropic/claude-opus-5-5", "openai/kept"] },
      gates({ outsideRouting: () => [{ index: 1, key: "openai/kept" }], pinGate: gate.HARNESS_PIN_GATE }),
    );
    expect(out).toMatchObject({ status: "error", error: "model_not_routable" });
    expect(gate.harnessKeptOut("openai/kept")).toBe(true);
    expect(store.hasModelPinGrant("openai/kept")).toBe(true);
  });

  it("refuses assign_profile on an only-when-picked account before model gates and without spending a pin grant", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "routing-profiles-account-"));
    const previous = process.env.PLAYER_ONE_STATE_DIR;
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    try {
      saveAuthProfileStore({
        version: 1,
        profiles: {
          "openai:kept": { type: "api_key", provider: "openai", key: "sk-k" }, // secret-scan-ok
          "openai:on": { type: "api_key", provider: "openai", key: "sk-n" }, // secret-scan-ok
        },
        accountPlace: { "openai:kept": "not_routable", "openai:on": "routable" },
      });

      // With no pin grant: refuses on the account rule, not the model ask_pin gate.
      store.setAgentsMayAskOutsideRouting(true);
      store.redeemModelPinGrant("openai/kept");
      gatewayAnswers([profile("acct-prof", NO_USES, ["openai/kept@openai:kept"])]);
      const noGrant = await runRoutingProfileAction(
        "assign_profile",
        { agentId: "scout", profile: "acct-prof" },
        real(),
      );
      expect(noGrant).toMatchObject({ status: "error", error: "operator_only" });
      expect((noGrant as { message?: string }).message).toContain("only when a person picks it");
      expect((noGrant as { message?: string }).message).not.toContain("ask_pin");
      expect(writes()).toEqual([]);

      // With an active pin grant: refuses on the account rule and leaves the pin grant unspent.
      store.grantModelPin("openai/kept", Date.now() + 60_000);
      gatewayAnswers([profile("acct-prof", NO_USES, ["openai/kept@openai:kept"])]);
      const withGrant = await runRoutingProfileAction(
        "assign_profile",
        { agentId: "scout", profile: "acct-prof" },
        real(),
      );
      expect(withGrant).toMatchObject({ status: "error", error: "operator_only" });
      expect((withGrant as { message?: string }).message).toContain("only when a person picks it");
      expect(store.hasModelPinGrant("openai/kept")).toBe(true);
      expect(writes()).toEqual([]);
    } finally {
      if (previous === undefined) {
        delete process.env.PLAYER_ONE_STATE_DIR;
      } else {
        process.env.PLAYER_ONE_STATE_DIR = previous;
      }
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
