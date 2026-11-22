import { beforeEach, describe, expect, it, vi } from "vitest";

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

const NO_USES = { harnessAgents: [], agents: [], rules: [], default: false };
const profile = (id: string, usedBy = NO_USES, models = ["openai/gpt-6"]) => ({ id, label: id, models, onLimit: "fallover", usedBy });

function gatewayAnswers(profiles: unknown[]) {
  world.request.mockImplementation(async (method: string, params: Record<string, unknown>) => {
    if (method === "routing.profiles.list") return { profiles };
    return { method, ...params };
  });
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
    expect(await runRoutingProfileAction("profiles", {}, { billingAhead: async () => [] })).toMatchObject({
      status: "ok",
      profiles: [{ id: "mine" }],
    });
  });

  it("write a profile only harness agents use, whose spending their own list's yes holds", async () => {
    gatewayAnswers([profile("mine", { ...NO_USES, harnessAgents: ["robin"] })]);
    const billingAhead = vi.fn(async () => ["openai/gpt-6"]);
    const out = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["openai/gpt-6 [HIGH]"], onLimit: "wait" },
      { billingAhead },
    );
    expect(out).toMatchObject({ status: "ok" });
    expect(billingAhead).not.toHaveBeenCalled();
    expect(writes()).toEqual([["routing.profiles.set", { id: "mine", models: ["openai/gpt-6[high]"], onLimit: "wait" }]]);
  });

  it("leave to the operator a profile an agent's own route uses, when the change puts a model that bills ahead", async () => {
    gatewayAnswers([profile("mine", { ...NO_USES, agents: ["scout"] })]);
    const out = await runRoutingProfileAction(
      "set_profile",
      { profile: "mine", models: ["openai/gpt-6"] },
      { billingAhead: async (target) => (target === "agent:scout" ? ["openai/gpt-6"] : []) },
    );
    expect(out).toMatchObject({ status: "error", error: "operator_only" });
    expect(writes()).toEqual([]);
  });

  it("change a harness agent's profile through its settings' one check, as the agent asking", async () => {
    world.harness = { agentId: "robin" };
    world.update.mockResolvedValue({ ok: true, agentId: "robin", harness: {}, changed: ["routingProfile"] });
    const out = await runRoutingProfileAction(
      "assign_profile",
      { agentId: "robin", profile: "mine" },
      { billingAhead: async () => [], sessionKey: "agent:main:main", runId: "run-1" },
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
    world.update.mockResolvedValue({ ok: false, error: "unknown_routing_profile", message: "There is no routing profile 'x'." });
    expect(
      await runRoutingProfileAction("assign_profile", { agentId: "robin", profile: "x" }, { billingAhead: async () => [] }),
    ).toEqual({ status: "error", error: "unknown_routing_profile", message: "There is no routing profile 'x'." });
  });

  it("leave to the operator giving an agent on Arc's runner a profile that puts a model that bills ahead", async () => {
    gatewayAnswers([profile("mine")]);
    const out = await runRoutingProfileAction(
      "assign_profile",
      { agentId: "scout", profile: "mine" },
      { billingAhead: async () => ["openai/gpt-6"] },
    );
    expect(out).toMatchObject({ status: "error", error: "operator_only" });
    expect(writes()).toEqual([]);
    gatewayAnswers([profile("mine")]);
    await runRoutingProfileAction("assign_profile", { agentId: "scout", profile: "mine" }, { billingAhead: async () => [] });
    expect(writes()).toEqual([["routing.profiles.assign", { agentId: "scout", profile: "mine" }]]);
  });

  it("remove a profile through the call the page makes, and refuse one with no id", async () => {
    gatewayAnswers([]);
    await runRoutingProfileAction("remove_profile", { profile: "mine" }, { billingAhead: async () => [] });
    expect(writes()).toEqual([["routing.profiles.remove", { id: "mine" }]]);
    expect(await runRoutingProfileAction("remove_profile", {}, { billingAhead: async () => [] })).toMatchObject({
      status: "error",
      error: "invalid_params",
    });
  });
});
