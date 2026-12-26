import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRoutingConfig } from "../../config/types.model-routing.js";

// The routing profile calls (lane W): one set for the pages and the routing tool, writing through the routing table's
// one gate. The table, the gate, the harness agents' rows and their update are doubled; what is pinned is what each
// call writes, and who it refuses.

const world = vi.hoisted(() => ({
  table: {} as ModelRoutingConfig,
  harnessRows: [] as Array<{ agentId: string; harness: string; routingProfile: string | null }>,
  update: vi.fn(),
}));

vi.mock("../../agents/routing/router.js", () => ({ resolveRoute: () => ({ source: "default" }) }));
vi.mock("../../agents/routing/store.js", () => ({ readRoutingTable: () => world.table }));
vi.mock("../../agents/routing/table-commit.js", () => ({
  commitRoutingTable: (table: ModelRoutingConfig) => {
    world.table = table;
    return { ok: true, diagnostics: [] };
  },
}));
vi.mock("../../agents/harness-model.js", () => ({ harnessCatalogueModels: () => ["anthropic/claude-opus-5-5"] }));
vi.mock("../../config/config.js", () => ({ loadConfig: () => ({}) }));
vi.mock("../../agents/agent-harness/store.js", () => ({
  listAgentHarnesses: () => world.harnessRows,
  getAgentHarness: (agentId: string) => world.harnessRows.find((row) => row.agentId === agentId),
}));
vi.mock("../../agents/agent-harness/update.js", () => ({ updateHarnessAgent: world.update }));
vi.mock("../../agents/agent-harness/update-deps.js", () => ({ defaultHarnessUpdateDeps: () => ({}) }));
vi.mock("../../agents/agent-harness/execution-kind.js", () => ({ rosterHarnessOf: (row: unknown) => row }));

const { routingProfilesHandlers } = await import("./routing-profiles.js");

const OPERATOR_CLIENT = { connect: { client: { id: "player-one-ui" } } };

async function call(method: string, params: Record<string, unknown>, client: unknown = OPERATOR_CLIENT) {
  let answer: { ok: boolean; payload: unknown } = { ok: false, payload: undefined };
  await routingProfilesHandlers[method]?.({
    params,
    client,
    respond: (ok: boolean, payload?: unknown) => {
      answer = { ok, payload };
    },
  } as never);
  return answer;
}

beforeEach(() => {
  world.table = {};
  world.harnessRows = [];
  world.update.mockReset();
});

describe("routing.profiles calls", () => {
  it("list every profile with who uses it", async () => {
    world.table = { lists: { mine: { models: ["openai/gpt-6"] } } };
    world.harnessRows = [{ agentId: "robin", harness: "claude", routingProfile: "mine" }];
    const { ok, payload } = await call("routing.profiles.list", {});
    const profiles = (payload as { profiles: Array<{ id: string; usedBy: { harnessAgents: string[] } }> }).profiles;
    expect(ok).toBe(true);
    expect(profiles.find((profile) => profile.id === "mine")?.usedBy.harnessAgents).toEqual(["robin"]);
    expect(profiles.find((profile) => profile.id === "claude-code")).toMatchObject({ followsCatalogue: true });
  });

  it("write a custom profile as a list, and a built-in one into its harness's rule", async () => {
    expect(
      (await call("routing.profiles.set", { id: "mine", label: "Mine", models: ["openai/gpt-6"], onLimit: "wait" })).ok,
    ).toBe(true);
    expect(world.table.lists?.mine).toEqual({ label: "Mine", models: ["openai/gpt-6"], onLimit: "wait" });
    expect((await call("routing.profiles.set", { id: "codex", models: ["anthropic/claude-opus-5-5"] })).ok).toBe(true);
    expect(world.table.rules?.[0]).toMatchObject({
      when: [{ provider: "scope", value: "harness:codex" }],
      use: { models: ["anthropic/claude-opus-5-5"] },
    });
  });

  it("refuse a bad id, a bad option at a limit, and a profile in use", async () => {
    expect((await call("routing.profiles.set", { id: "../x", models: ["openai/gpt-6"] })).ok).toBe(false);
    expect((await call("routing.profiles.set", { id: "x", models: ["openai/gpt-6"], onLimit: "explode" })).ok).toBe(
      false,
    );
    world.table = { lists: { mine: { models: ["openai/gpt-6"] } } };
    world.harnessRows = [{ agentId: "robin", harness: "claude", routingProfile: "mine" }];
    expect(await call("routing.profiles.remove", { id: "mine" })).toMatchObject({
      ok: false,
      payload: { error: "profile_in_use" },
    });
    expect(world.table.lists?.mine).toBeDefined();
  });

  it("assign a harness agent's profile through its settings' one check, as the operator", async () => {
    world.harnessRows = [{ agentId: "robin", harness: "claude", routingProfile: null }];
    world.update.mockResolvedValue({ ok: true, agentId: "robin", harness: {}, changed: ["routingProfile"] });
    expect((await call("routing.profiles.assign", { agentId: "robin", profile: "mine" })).ok).toBe(true);
    expect(world.update).toHaveBeenCalledWith(
      { agentId: "robin", patch: { routingProfile: "mine" }, editor: { kind: "operator" } },
      {},
    );
  });

  it("refuse harness profile assignment for non-operator connections", async () => {
    world.harnessRows = [{ agentId: "robin", harness: "claude", routingProfile: null }];
    const nonOperators: unknown[] = [
      null,
      { connect: { client: { id: "gateway-client" } } },
      { connect: { client: { id: "player-one-ui" } }, internal: { platformCaller: { actor: "svc" } } },
      {
        connect: { client: { id: "player-one-ui" } },
        internal: { app: { source: "workspace", name: "app-other", mintedByOwner: false } },
      },
    ];
    for (const client of nonOperators) {
      expect(await call("routing.profiles.assign", { agentId: "robin", profile: "mine" }, client)).toMatchObject({
        ok: false,
        payload: { error: "operator_only" },
      });
    }
    expect(world.update).not.toHaveBeenCalled();
  });

  it("point another agent's own route at a custom profile, never at a harness's built-in one", async () => {
    world.table = { lists: { mine: { models: ["openai/gpt-6"] } } };
    expect((await call("routing.profiles.assign", { agentId: "scout", profile: "mine" })).ok).toBe(true);
    expect(world.table.rules).toEqual([
      expect.objectContaining({ when: [{ provider: "agent", value: "scout" }], use: { list: "mine" } }),
    ]);
    expect(await call("routing.profiles.assign", { agentId: "scout", profile: "codex" })).toMatchObject({
      ok: false,
      payload: { error: "builtin_profile" },
    });
    expect(await call("routing.profiles.assign", { agentId: "scout", profile: "ghost" })).toMatchObject({
      ok: false,
      payload: { error: "unknown_profile" },
    });
  });

  it("clear an agent's own route only when it is a profile, so a chain set on its Models tab stays", async () => {
    world.table = {
      lists: { mine: { models: ["openai/gpt-6"] } },
      rules: [{ id: "agent-scout", when: [{ provider: "agent", value: "scout" }], use: { models: ["openai/gpt-6"] } }],
    };
    await call("routing.profiles.assign", { agentId: "scout", profile: null });
    expect(world.table.rules).toHaveLength(1);
    world.table = {
      ...world.table,
      rules: [{ id: "agent-scout", when: [{ provider: "agent", value: "scout" }], use: { list: "mine" } }],
    };
    await call("routing.profiles.assign", { agentId: "scout", profile: null });
    expect(world.table.rules).toEqual([]);
  });
});
