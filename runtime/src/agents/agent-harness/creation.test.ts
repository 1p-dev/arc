import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";
import { HARNESS_WITHOUT_TOOLS } from "../agent-profiles/layers.js";
import { type HarnessCreationDeps, type HarnessCreator, planHarnessCreation } from "./creation.js";

/**
 * Making a harness agent (round brief, milestone 3): the harness block, and
 * the gates a harness start has. A sandboxed or jailed creator, a turn that a
 * contact, a peer or a job started, and an agent without coding harnesses in
 * its tools make none; a paired computer to run on is the operator's. What it
 * may change starts at its folder unless the creator chooses (Frank's ruling,
 * 21 Nov 2026).
 */

const AGENT: HarnessCreator = { kind: "agent", sessionKey: "agent:main:main", runId: "run-1" };
const OPERATOR: HarnessCreator = { kind: "operator" };
const MACHINES: Record<string, MachineRecord> = {
  "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  "web-01": {
    name: "web-01",
    kind: "ssh",
    address: { host: "web-01.example.com", port: 22, user: "deploy", keyRef: "vault:{item-1}" },
    setup: [],
    notes: "",
  },
};

function deps(overrides: Partial<HarnessCreationDeps> = {}): HarnessCreationDeps {
  const cfg = { mcp: { servers: { github: { command: "gh-mcp" } } } } as unknown as PlayerOneConfig;
  return {
    drives: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => false,
    config: () => cfg,
    readMachine: (name) => MACHINES[name],
    // Claude Code, Codex and Kimi Code bring their family's model; OpenCode is made on what its list serves.
    arcDefaultModel: async ({ harness }) =>
      ["claude", "codex", "kimi"].includes(harness)
        ? { own: true }
        : { own: false, model: "anthropic/claude-opus-5-5" },
    // Every model may run by itself, unless a test says the operator keeps it out of automatic use.
    pinGate: { refusal: () => null, spend: () => true },
    ...overrides,
  };
}

async function plan(harness: unknown, creator: HarnessCreator = AGENT, using = deps(), extra = {}) {
  return await planHarnessCreation({ harness, ...extra }, creator, using);
}

describe("the harness block", () => {
  it("takes a harness by name, on its harness's own routing profile, folder reach and writes allowed by default", async () => {
    const made = await plan("claude");
    expect(made).toMatchObject({
      ok: true,
      plan: {
        row: {
          harness: "claude",
          machine: null,
          routingProfile: null,
          reach: "folder",
          readOnly: false,
          model: null,
          models: [],
          mcpServers: [],
        },
      },
    });
    if (made.ok) {
      expect(made.plan.profilePlan.profile).toBe("harness");
      expect(made.plan.profilePlan.toolConfig.deny).toEqual(expect.arrayContaining(HARNESS_WITHOUT_TOOLS));
    }
  });

  // Claude Code has a read-only setting; Codex has none since lane F found its read-only sandbox writes under approve-all.
  it("takes its settings: read-only, its models and MCP servers from this installation", async () => {
    // Claude Code, since read-only is refused for a harness with none (Codex has none since the canon's verified facts).
    const made = await plan({
      name: "claude",
      readOnly: true,
      model: "anthropic/claude-sonnet-5-5",
      models: ["anthropic/claude-sonnet-5-5", "anthropic/claude-haiku-5-5"],
      mcpServers: ["github"],
    });
    expect(made).toMatchObject({
      ok: true,
      plan: {
        row: {
          harness: "claude",
          readOnly: true,
          model: "anthropic/claude-sonnet-5-5",
          mcpServers: ["github"],
        },
      },
    });
  });

  // Security review of arc/ha-int, M9: a server that needs a secret is the operator's to give, at creation too,
  // a secret in its url or args included.
  it("refuses an agent creator a registry server that needs a secret, and lets the operator give it", async () => {
    const servers = {
      github: { command: "gh-mcp" },
      envKey: { command: "x-mcp", env: { TOKEN: "plain" } }, // secret-scan-ok: a test entry
      queryKey: { url: "https://mcp.example.com/sse?api_key=abc123" }, // secret-scan-ok: a test entry
      userinfo: { url: "https://sam:pw@mcp.example.com/sse" }, // secret-scan-ok: a test entry
      // A GitHub token's shape, built here so no token is written in the source.
      argToken: { command: "x-mcp", args: ["--token", `ghp_${"0123456789abcdefghij".repeat(2)}AB`] },
    };
    const using = deps({ config: () => ({ mcp: { servers } }) as unknown as PlayerOneConfig });
    for (const name of ["envKey", "queryKey", "userinfo", "argToken"]) {
      const made = await plan({ name: "claude", mcpServers: ["github", name] }, AGENT, using);
      expect(made, name).toMatchObject({ ok: false, error: "harness_mcp_server_operator" });
      expect(await plan({ name: "claude", mcpServers: [name] }, { kind: "operator" }, using), name).toMatchObject({
        ok: true,
      });
    }
    expect(await plan({ name: "claude", mcpServers: ["github"] }, AGENT, using)).toMatchObject({
      ok: true,
    });
  });

  // Lane F verified them through Arc's provider (decision 23); the orchestrator made them creatable on 21 Nov.
  it.each(["kimi", "opencode"])("makes a harness agent on %s", async (name) => {
    expect(await plan({ name })).toMatchObject({ ok: true, plan: { row: { harness: name } } });
  });

  // Frank, 22 Nov 2026: "we can get rid of harnesses using their own keys method". Every harness runs only through
  // Arc's endpoint, on its own account list, so the block takes no account: one that names any, its harness's own login
  // above all, is refused and nothing is made.
  describe("an account in the block", () => {
    it.each(["claude", "codex", "kimi", "opencode", "copilot"])(
      "is refused for %s, own login or Arc's",
      async (name) => {
        for (const account of ["own", "arc"]) {
          const refused = await plan({ name, account });
          expect(refused, `${name} ${account}`).toMatchObject({ ok: false, error: "invalid_harness" });
          expect(refused.ok ? "" : refused.message).toContain("routingProfile");
        }
      },
    );

    it.each(["copilot"])("is not needed for %s, which is made through Arc", async (name) => {
      expect(await plan({ name })).toMatchObject({ ok: true, plan: { row: { harness: name, routingProfile: null } } });
    });
  });

  // instance.example.com, 21 Nov: an agent made on Arc's account with no model was started on its harness's own login, and told to
  // sign it in. A harness with no family and no rule has no model to go through Arc on without one.
  describe("a harness that brings no model of its own", () => {
    it("is made with the first model its account list can serve", async () => {
      const made = await plan({ name: "opencode" });
      expect(made).toMatchObject({
        ok: true,
        plan: { row: { harness: "opencode", model: "anthropic/claude-opus-5-5" } },
      });
    });

    it("is made on the first of the models named for it that its list serves", async () => {
      const arcDefaultModel = vi.fn(async () => ({ own: false as const, model: "openai/gpt-5.5" }));
      const made = await plan(
        { name: "opencode", models: ["moonshot/kimi-k2", "openai/gpt-5.5"] },
        AGENT,
        deps({ arcDefaultModel }),
      );
      expect(arcDefaultModel).toHaveBeenCalledWith({
        harness: "opencode",
        among: ["moonshot/kimi-k2", "openai/gpt-5.5"],
      });
      expect(made).toMatchObject({ ok: true, plan: { row: { model: "openai/gpt-5.5" } } });
    });

    it.each([
      ["its list can serve none", async () => ({ own: false as const })],
      [
        "its list cannot be read",
        async (): Promise<{ own: false }> => {
          throw new Error("auth store busy");
        },
      ],
    ])("is refused when %s, saying to give it a model in the agent's settings", async (_why, arcDefaultModel) => {
      const made = await plan({ name: "opencode" }, OPERATOR, deps({ arcDefaultModel }));
      expect(made).toMatchObject({ ok: false, error: "harness_model_needed" });
      if (!made.ok) {
        expect(made.message).toContain("harness.model");
        expect(made.message).toContain("agent's settings");
        expect(made.message).toContain("with no pool set, in its own list with the harness_pools tool");
        expect(made.message).not.toContain("auth store busy");
      }
    });

    it("is refused when no reader of its list is given, rather than made with no model", async () => {
      const made = await plan({ name: "opencode" }, OPERATOR, deps({ arcDefaultModel: undefined }));
      expect(made).toMatchObject({ ok: false, error: "harness_model_needed" });
    });

    it("makes an Antigravity CLI agent with a paired computer and no model, reading no list: its own sign-in brings its models", async () => {
      const arcDefaultModel = vi.fn(async () => ({ own: false as const }));
      const made = await plan({ name: "antigravity", machine: "runner-host" }, OPERATOR, deps({ arcDefaultModel }));
      expect(made).toMatchObject({
        ok: true,
        plan: { row: { harness: "antigravity", model: null, machine: "runner-host" } },
      });
      expect(arcDefaultModel).not.toHaveBeenCalled();

      const refused = await plan(
        { name: "antigravity" },
        OPERATOR,
        deps({ arcDefaultModel, listMachines: () => Object.values(MACHINES) }),
      );
      expect(refused).toEqual({
        ok: false,
        error: "harness_machine_required",
        message:
          "Antigravity CLI runs only on a paired computer where its own sign-in was made, so choose the computer for this agent: runner-host is the only one paired. Nothing was created.",
      });
    });

    it("keeps the model it is given, reading no list for it", async () => {
      const arcDefaultModel = vi.fn(async () => ({ own: false as const }));
      expect(await plan({ name: "opencode", model: "openai/gpt-5.5" }, AGENT, deps({ arcDefaultModel }))).toMatchObject(
        {
          ok: true,
          plan: { row: { model: "openai/gpt-5.5" } },
        },
      );
      expect(arcDefaultModel).not.toHaveBeenCalled();
    });
  });

  it.each([
    ["a harness Arc does not define", { name: "cursor" }, "unknown_harness"],
    ["Pi, which Arc no longer runs as a harness", { name: "pi" }, "unknown_harness"],
    ["no harness", { readOnly: true }, "unknown_harness"],
    [
      "a paired computer to run on, which the operator sets",
      { name: "claude", machine: "runner-host" },
      "harness_machine_operator",
    ],
    ["an account, which no harness takes", { name: "claude", account: "borrowed" }, "invalid_harness"],
    [
      "a model outside its list",
      { name: "claude", model: "anthropic/opus", models: ["anthropic/sonnet"] },
      "invalid_harness",
    ],
    ["a model that is no model ref", { name: "claude", model: "../../etc/passwd" }, "invalid_harness"],
    ["an MCP server this installation lacks", { name: "claude", mcpServers: ["linear"] }, "unknown_mcp_server"],
    ["a field it does not take", { name: "claude", sandbox: "off" }, "invalid_harness"],
    ["an empty name", "", "unknown_harness"],
  ])("refuses %s", async (_what, block, error) => {
    expect(await plan(block)).toMatchObject({ ok: false, error });
  });

  // An agent creator cannot name a machine, so what it makes runs here, where the container is the limit.
  it("lets an agent creator choose what it may change, in either spelling, never read-only unless chosen", async () => {
    for (const [block, row] of [
      [{ name: "claude" }, { reach: "folder", readOnly: false }],
      [
        { name: "claude", mayChange: "anything" },
        { reach: "computer", readOnly: false },
      ],
      [
        { name: "claude", reach: "computer" },
        { reach: "computer", readOnly: false },
      ],
      [
        { name: "claude", mayChange: "nothing" },
        { reach: "folder", readOnly: true },
      ],
      [
        { name: "claude", mayChange: "folder" },
        { reach: "folder", readOnly: false },
      ],
    ] as const) {
      expect(await plan(block), JSON.stringify(block)).toMatchObject({ ok: true, plan: { row } });
    }
    expect(await plan({ name: "claude", machine: "runner-host", mayChange: "anything" })).toMatchObject({
      ok: false,
      error: "harness_machine_operator",
    });
    expect(await plan({ name: "claude", machine: "runner-host", mayChange: "anything" }, OPERATOR)).toMatchObject({
      ok: true,
      plan: { row: { machine: "runner-host", reach: "computer" } },
    });
  });

  it("refuses a mix that disagrees, and nothing for a harness with no read-only setting", async () => {
    expect(await plan({ name: "claude", mayChange: "folder", readOnly: true })).toMatchObject({
      ok: false,
      error: "invalid_harness",
    });
    expect(await plan({ name: "codex", mayChange: "nothing" })).toMatchObject({
      ok: false,
      error: "harness_read_only_unsupported",
    });
  });

  it("takes a computer paired through Sidekick from the operator, and this installation by its name", async () => {
    expect(await plan({ name: "codex", machine: "runner-host" }, OPERATOR)).toMatchObject({
      ok: true,
      plan: { row: { machine: "runner-host" } },
    });
    expect(await plan({ name: "codex", machine: "local" }, OPERATOR)).toMatchObject({
      ok: true,
      plan: { row: { machine: null } },
    });
    expect(await plan({ name: "codex", machine: "local" })).toMatchObject({
      ok: true,
      plan: { row: { machine: null } },
    });
  });

  it.each([
    ["a server reached over SSH", "web-01", "harness_machine_kind"],
    ["a machine the list does not have", "gone-box", "unknown_machine"],
    ["a name past the list's length", "x".repeat(200), "unknown_machine"],
    ["no name at all", 7, "invalid_harness"],
  ])("refuses the operator %s", async (_what, machine, error) => {
    expect(await plan({ name: "codex", machine }, OPERATOR)).toMatchObject({ ok: false, error });
  });

  it("tells an agent who sets the computer", async () => {
    expect(await plan({ name: "codex", machine: "runner-host" })).toMatchObject({
      ok: false,
      error: "harness_machine_operator",
      message: expect.stringContaining("confirming its own call"),
    });
  });

  it.each([
    ["a profile", { profile: "coding" }],
    ["tools", { tools: { deny: ["exec"] } }],
    ["skills", { skills: ["github"] }],
    ["preloaded skills", { preloadSkills: ["github"] }],
    ["the sandbox", { sandbox: true }],
  ])("refuses %s beside it", async (_what, extra) => {
    expect(await plan("claude", AGENT, deps(), extra)).toMatchObject({ ok: false, error: "not_for_a_harness_agent" });
  });
});

// The security review of lane I, M-1: a default model an agent gives at the making meets the operator's rules, as one
// it names for a chat or a start does.
describe("a harness agent's default model, given by an agent", () => {
  const kept = { refusal: () => null, spend: () => false };

  it("is refused when the operator keeps it out of automatic use and gave no yes, and nothing is made", async () => {
    expect(
      await plan({ name: "claude", model: "anthropic/model-kept-out" }, AGENT, deps({ pinGate: kept })),
    ).toMatchObject({
      ok: false,
      error: "model_not_routable",
      message: expect.stringContaining("Nothing was created."),
    });
  });

  it("is judged by its model's own name, with the account named beside it", async () => {
    const refusal = vi.fn(() => null);
    const spend = vi.fn(() => true);
    await plan(
      { name: "claude", model: "anthropic/model-a@anthropic:work" },
      AGENT,
      deps({ pinGate: { refusal, spend } }),
    );
    expect(refusal).toHaveBeenCalledWith({
      provider: "anthropic",
      model: "model-a",
      profileId: "anthropic:work",
    });
    expect(spend).toHaveBeenCalledWith({ provider: "anthropic", model: "model-a" });
  });

  it("is recorded as set by whoever made the agent, never by the block", async () => {
    const byAgent = await plan({ name: "claude", model: "anthropic/model-a" }, AGENT);
    expect(byAgent).toMatchObject({ ok: true, plan: { row: { model: "anthropic/model-a", modelSetBy: "agent" } } });
    const byOperator = await plan({ name: "claude", model: "anthropic/model-a" }, OPERATOR);
    expect(byOperator).toMatchObject({ ok: true, plan: { row: { modelSetBy: "operator" } } });
    // One Arc found for a harness that brings none is its maker's; no default has no setter.
    expect(await plan({ name: "opencode" }, AGENT)).toMatchObject({ ok: true, plan: { row: { modelSetBy: "agent" } } });
    expect(await plan("claude", OPERATOR)).toMatchObject({
      ok: true,
      plan: { row: { model: null, modelSetBy: null } },
    });
    expect(await plan({ name: "claude", model: "anthropic/model-a", modelSetBy: "operator" }, AGENT)).toMatchObject({
      ok: false,
      error: "invalid_harness",
    });
    expect(await plan({ name: "claude", routingProfile: "op-list" }, AGENT)).toMatchObject({
      ok: true,
      plan: { row: { routingProfile: "op-list", routingProfileSetBy: "agent" } },
    });
    expect(await plan({ name: "claude", routingProfile: "op-list" }, OPERATOR)).toMatchObject({
      ok: true,
      plan: { row: { routingProfile: "op-list", routingProfileSetBy: "operator" } },
    });
    expect(
      await plan({ name: "claude", routingProfile: "op-list", routingProfileSetBy: "operator" }, AGENT),
    ).toMatchObject({ ok: false, error: "invalid_harness" });
  });

  it("is not gated when the operator gives it", async () => {
    expect(
      (await plan({ name: "claude", model: "anthropic/model-kept-out" }, OPERATOR, deps({ pinGate: kept }))).ok,
    ).toBe(true);
  });
});

describe("who may make a harness agent", () => {
  it("the operator, without the agent gates", async () => {
    const using = deps({ drives: () => false, mayStartHarness: async () => false });
    expect((await plan("claude", OPERATOR, using)).ok).toBe(true);
  });

  // Hostile: a sandboxed or jailed creator, whatever it says of itself.
  it("not a sandboxed or jailed agent", async () => {
    expect(await plan("claude", { ...AGENT, sandboxed: true })).toMatchObject({ error: "harness_creator_forbidden" });
    expect(await plan("claude", AGENT, deps({ isSessionSandboxed: () => true }))).toMatchObject({
      error: "harness_creator_forbidden",
      message: expect.stringContaining("sandboxed"),
    });
  });

  // Hostile: a turn a contact, a peer, a hook or a job started.
  it("not an agent in a turn from outside this installation", async () => {
    const mayStart = vi.fn(async () => true);
    expect(await plan("claude", AGENT, deps({ drives: () => false, mayStartHarness: mayStart }))).toMatchObject({
      error: "harness_creator_forbidden",
      message: expect.stringContaining("from inside this installation"),
    });
  });

  it("not an agent whose tools do not include coding harnesses, nor one with no session", async () => {
    expect(await plan("claude", AGENT, deps({ mayStartHarness: async () => false }))).toMatchObject({
      error: "harness_creator_forbidden",
      message: expect.stringContaining("coding harnesses"),
    });
    expect(await plan("claude", { kind: "agent" })).toMatchObject({ error: "harness_creator_forbidden" });
  });
});

// A harness agent's routing profile (lane W): a profile names models and an option at a limit, never an account, so
// choosing one widens nothing; it must exist, its id is a slug an address can carry, and its harness's own built-in
// profile is stored as none, so there is one way to say it.
describe("the harness block's routing profile", () => {
  const known = (id: string) => ["gpt-coding", "codex"].includes(id);
  const using = deps({ routingProfileExists: known });

  it("names a profile that exists, and its harness's own reads as none", async () => {
    expect(await plan({ name: "claude", routingProfile: "gpt-coding" }, AGENT, using)).toMatchObject({
      ok: true,
      plan: { row: { routingProfile: "gpt-coding" } },
    });
    expect(await plan({ name: "claude", routingProfile: "codex" }, AGENT, using)).toMatchObject({
      ok: true,
      plan: { row: { routingProfile: "codex" } },
    });
    expect(await plan({ name: "claude", routingProfile: "claude-code" }, AGENT, using)).toMatchObject({
      ok: true,
      plan: { row: { routingProfile: null } },
    });
    expect(await plan("codex", AGENT, using)).toMatchObject({ ok: true, plan: { row: { routingProfile: null } } });
  });

  it("refuses one that does not exist, and an id an address or a path could read another way", async () => {
    expect(await plan({ name: "claude", routingProfile: "ghost" }, AGENT, using)).toMatchObject({
      ok: false,
      error: "unknown_routing_profile",
    });
    for (const routingProfile of ["../codex", "Codex", "a/b", "a%2fb", "a.b", 7, { id: "codex" }]) {
      expect(await plan({ name: "claude", routingProfile }, AGENT, using)).toMatchObject({
        ok: false,
        error: "invalid_harness",
      });
    }
  });

  it("makes an agent on a profile of its own with no model, as the profile supplies them", async () => {
    const made = await plan({ name: "opencode", routingProfile: "gpt-coding" }, AGENT, using);
    expect(made).toMatchObject({ ok: true, plan: { row: { model: null, routingProfile: "gpt-coding" } } });
  });
});

// Review of lane W, finding 1: an agent's choice of a routing profile meets the operator's rules on models as a default
// model does: its first model kept out of automatic use needs their yes, its later ones may not be kept out at all, and
// one that puts a model that bills per use ahead of the plan's is theirs to give. The operator's own choice is not gated.
describe("an agent's choice of a routing profile", () => {
  const PROFILES: Record<string, string[]> = {
    "kept-first": ["openai/kept-out[high]", "anthropic/claude-opus-5-5"],
    "kept-later": ["anthropic/claude-opus-5-5", "openai/kept-out"],
    bills: ["openai/per-use", "anthropic/claude-opus-5-5"],
    fine: ["anthropic/claude-opus-5-5"],
  };
  const keptOut = (ref: { provider: string; model: string }) =>
    `${ref.provider}/${ref.model}` === "openai/kept-out"
      ? {
          kind: "MODEL_NOT_ROUTABLE" as const,
          candidate: "openai/kept-out",
          message: "openai/kept-out is kept out of automatic use.",
        }
      : null;
  const profileDeps = (granted = false) =>
    deps({
      routingProfileExists: (id) => id in PROFILES,
      routingProfileModels: (id) => PROFILES[id],
      profileBillingAhead: async (_before, after) => (after.includes("openai/per-use") ? ["openai/per-use"] : []),
      pinGate: {
        refusal: (ref) => (granted ? null : keptOut(ref)),
        spend: () => true,
        keptOut: (ref) => keptOut(ref) !== null,
      },
    });

  it("refuses a first model the operator keeps out of automatic use, unless they said yes to it", async () => {
    expect(await plan({ name: "claude", routingProfile: "kept-first" }, AGENT, profileDeps())).toMatchObject({
      ok: false,
      error: "model_not_routable",
    });
    expect(await plan({ name: "claude", routingProfile: "kept-first" }, AGENT, profileDeps(true))).toMatchObject({
      ok: true,
    });
  });

  it("refuses a later model kept out of automatic use, since a profile's later models run by themselves", async () => {
    const refused = await plan({ name: "claude", routingProfile: "kept-later" }, AGENT, profileDeps());
    expect(refused).toMatchObject({ ok: false, error: "model_not_routable" });
    expect(!refused.ok && refused.message).toContain("after its first model");
  });

  // Re-review of lane W, C: a yes is for a model chosen on purpose; a later one runs by itself, so no yes lets it in.
  it("refuses a later model kept out of automatic use even when the operator said yes to it", async () => {
    const refused = await plan({ name: "claude", routingProfile: "kept-later" }, AGENT, profileDeps(true));
    expect(refused).toMatchObject({ ok: false, error: "model_not_routable" });
  });

  it("leaves a profile that puts a model that bills per use ahead of the plan's to the operator", async () => {
    expect(await plan({ name: "claude", routingProfile: "bills" }, AGENT, profileDeps())).toMatchObject({
      ok: false,
      error: "operator_only",
    });
  });

  it("refuses a profile that names an account only a person picks, for an agent alone", async () => {
    const using = {
      ...profileDeps(),
      routingProfileExists: () => true,
      routingProfileModels: () => ["openai/gpt-6@openai:kept[high]"],
      namedAccountRefusal: (account: string) => (account === "openai:kept" ? "Only a person picks it." : undefined),
    };
    expect(await plan({ name: "claude", routingProfile: "named" }, AGENT, using)).toMatchObject({
      ok: false,
      error: "operator_only",
    });
    expect(await plan({ name: "claude", routingProfile: "named" }, OPERATOR, using)).toMatchObject({
      ok: true,
    });
  });

  it("gates nothing for the operator, nor a profile whose models the rules allow", async () => {
    for (const routingProfile of ["kept-first", "kept-later", "bills"]) {
      expect(await plan({ name: "claude", routingProfile }, OPERATOR, profileDeps())).toMatchObject({ ok: true });
    }
    expect(await plan({ name: "claude", routingProfile: "fine" }, AGENT, profileDeps())).toMatchObject({ ok: true });
  });
});
