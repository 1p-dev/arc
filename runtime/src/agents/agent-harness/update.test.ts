import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MachineRecord } from "../../machines/types.js";
import { mcpServerNeedsSecret } from "../harness-permissions/index.js";
import type { HarnessCreator } from "./creation.js";
import { defaultAgentHarnessRow, type AgentHarnessRow } from "./store.js";
import { type HarnessUpdateDeps, planHarnessUpdate, updateHarnessAgent } from "./update.js";

/**
 * Changing a harness agent's settings (round brief, milestone 4): the operator
 * changes them on the page; an agent through the gates a creation has, and
 * never to widen what the operator set. The harness stays the one the agent
 * was made on, and the computer it runs on is the operator's to set.
 */

const OPERATOR: HarnessCreator = { kind: "operator" };
const AGENT: HarnessCreator = { kind: "agent", sessionKey: "agent:main:main", runId: "run-1" };
const SERVERS = {
  docs: { url: "https://docs.example.com/mcp" },
  github: { command: "gh-mcp", env: { GITHUB_TOKEN: "vault:{item-1}" } },
  linear: { url: "https://mcp.linear.example/sse", headers: { Authorization: "Bearer vault:{item-2}" } },
};
const MACHINES: Record<string, MachineRecord> = {
  "runner-host": { name: "runner-host", kind: "sidekick", nodeId: "node-7", setup: [], notes: "" },
  "lab-mac": { name: "lab-mac", kind: "sidekick", nodeId: "node-8", setup: [], notes: "" },
  "web-01": {
    name: "web-01",
    kind: "ssh",
    address: { host: "web-01.example.com", port: 22, user: "deploy", keyRef: "vault:{item-3}" },
    setup: [],
    notes: "",
  },
};

function deps(rows: Record<string, AgentHarnessRow>, overrides: Partial<HarnessUpdateDeps> = {}) {
  const cfg = { mcp: { servers: SERVERS } } as unknown as PlayerOneConfig;
  const writes: AgentHarnessRow[] = [];
  const announced: string[] = [];
  const ended: string[] = [];
  const using: HarnessUpdateDeps = {
    drives: () => true,
    mayStartHarness: async () => true,
    isSessionSandboxed: () => false,
    config: () => cfg,
    readMachine: (name) => MACHINES[name],
    getHarness: (agentId) => rows[agentId],
    setHarness: async (row) => {
      writes.push(row);
      rows[row.agentId] = row;
    },
    announce: (agentId) => announced.push(agentId),
    endSessions: async (agentId) => {
      ended.push(agentId);
      return 1;
    },
    // Every model may run by itself, unless a test says the operator keeps it out of automatic use.
    pinGate: { refusal: () => null, spend: () => true },
    ...overrides,
  };
  return { using, writes, announced, ended };
}

function robin(overrides: Partial<AgentHarnessRow> = {}): Record<string, AgentHarnessRow> {
  return { robin: { ...defaultAgentHarnessRow("robin", "claude"), ...overrides } };
}

async function change(
  patch: unknown,
  editor: HarnessCreator = OPERATOR,
  rows = robin(),
  extra: Partial<HarnessUpdateDeps> = {},
) {
  const made = deps(rows, extra);
  const result = await updateHarnessAgent({ agentId: "robin", patch, editor }, made.using);
  return { result, ...made };
}

describe("the operator changing a harness agent's settings", () => {
  it("changes what it names and keeps the rest, and the pages hear of it", async () => {
    const { result, writes, announced } = await change({
      routingProfile: "gpt-coding",
      mayChange: "anything",
      model: "anthropic/claude-opus-4-7",
      models: ["anthropic/claude-opus-4-7", "anthropic/claude-sonnet-5"],
      mcpServers: ["github", "docs"],
    });
    expect(result).toMatchObject({
      ok: true,
      changed: ["reach", "model", "models", "mcpServers", "routingProfile"],
      harness: { harness: "claude", machine: null, routingProfile: "gpt-coding", reach: "computer", readOnly: false },
    });
    // The servers through the registry's selection, then the rest over them: the last write is the whole change.
    expect(writes.at(-1)).toMatchObject({
      routingProfile: "gpt-coding",
      reach: "computer",
      mcpServers: ["github", "docs"],
    });
    expect(announced).toEqual(["robin"]);
  });

  it("writes nothing for a change that changes nothing, and clears the model with null", async () => {
    const same = await change({ routingProfile: null });
    expect(same.result).toMatchObject({ ok: true, changed: [] });
    expect(same.writes).toEqual([]);
    expect(same.announced).toEqual([]);
    const cleared = await change({ model: null }, OPERATOR, robin({ model: "anthropic/claude-opus-4-7" }));
    expect(cleared.result).toMatchObject({ ok: true, changed: ["model"], harness: { model: null } });
  });

  // The security review of lane I, M-1: an agent set a harness agent's default to a model the operator keeps out of
  // automatic use, then started it naming none, and the worker ran on it with no card and no yes spent.
  it("refuses an agent's default model the operator keeps out of automatic use, and spends their one yes once", async () => {
    const MODEL = "anthropic/model-kept-out";
    let grants = 0;
    const pinGate = {
      refusal: vi.fn(() => null),
      spend: vi.fn(() => (grants > 0 ? (grants -= 1) >= 0 : false)),
    };
    const refused = await change({ model: MODEL }, AGENT, robin(), { pinGate });
    expect(refused.result).toMatchObject({ ok: false, error: "model_not_routable" });
    expect(!refused.result.ok && refused.result.message).toContain("Nothing was changed.");
    expect(refused.writes).toEqual([]);
    grants = 1;
    const granted = await change({ model: MODEL }, AGENT, robin(), { pinGate });
    expect(granted.result).toMatchObject({ ok: true, changed: ["model"], harness: { model: MODEL } });
    // The operator's own choice is not gated, and keeping the default asks nothing.
    const byOperator = await change({ model: MODEL }, OPERATOR, robin(), { pinGate });
    expect(byOperator.result).toMatchObject({ ok: true });
    const kept = await change({ readOnly: true }, AGENT, robin({ model: MODEL }), { pinGate });
    expect(kept.result).toMatchObject({ ok: true });
    expect(pinGate.spend).toHaveBeenCalledTimes(2);
  });

  // The re-read of lane I's fixes, note 1: the yes was spent before the server selection, which could still refuse.
  it("spends no yes on a change refused after the model was asked about", async () => {
    const pinGate = { refusal: vi.fn(() => null), spend: vi.fn(() => true) };
    const rows = robin();
    let reads = 0;
    // The row is there for the change, and gone by the time the servers are chosen: the selection refuses.
    const getHarness = (agentId: string) => (reads++ === 0 ? rows[agentId] : undefined);
    const { result, writes } = await change({ model: "anthropic/model-kept-out", mcpServers: ["docs"] }, AGENT, rows, {
      pinGate,
      getHarness,
    });
    expect(result).toMatchObject({ ok: false, error: "refused_mcp_server" });
    expect(pinGate.refusal).toHaveBeenCalledTimes(1);
    expect(pinGate.spend).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  // The ruling of 22 Nov 2026: a default the operator set is his standing yes for starts on it, one an agent set is
  // not, so the row says who set it, from who made the change and never from what it named.
  it("records who set the default model, from who made the change", async () => {
    const byOperator = await change({ model: "anthropic/model-a" });
    expect(byOperator.writes.at(-1)).toMatchObject({ model: "anthropic/model-a", modelSetBy: "operator" });
    const byAgent = await change({ model: "anthropic/model-a" }, AGENT);
    expect(byAgent.writes.at(-1)).toMatchObject({ model: "anthropic/model-a", modelSetBy: "agent" });
    // Another setting changed by an agent keeps the operator's default his; a new default from an agent is the agent's.
    const operators = robin({ model: "anthropic/model-a", modelSetBy: "operator" });
    const kept = await change({ readOnly: true }, AGENT, operators);
    expect(kept.writes.at(-1)).toMatchObject({ model: "anthropic/model-a", modelSetBy: "operator" });
    const taken = await change(
      { model: "anthropic/model-b" },
      AGENT,
      robin({ model: "anthropic/model-a", modelSetBy: "operator" }),
    );
    expect(taken.writes.at(-1)).toMatchObject({ model: "anthropic/model-b", modelSetBy: "agent" });
    expect(taken.result).toMatchObject({ ok: true, changed: ["model"] });
    const cleared = await change({ model: null }, OPERATOR, robin({ model: "anthropic/model-a", modelSetBy: "agent" }));
    expect(cleared.writes.at(-1)).toMatchObject({ model: null, modelSetBy: null });
  });

  // Hostile: who set it is never taken from input.
  it("refuses a change that names who set the default", async () => {
    const { result, writes } = await change({ modelSetBy: "operator" }, AGENT);
    expect(result).toMatchObject({ ok: false, error: "invalid_harness" });
    expect(writes).toEqual([]);
  });

  it("records who attached the routing profile and keeps it across unrelated changes", async () => {
    const byAgent = await change({ routingProfile: "op-list" }, AGENT);
    expect(byAgent.writes.at(-1)).toMatchObject({ routingProfile: "op-list", routingProfileSetBy: "agent" });
    const kept = await change(
      { readOnly: true },
      OPERATOR,
      robin({ routingProfile: "op-list", routingProfileSetBy: "agent" }),
    );
    expect(kept.writes.at(-1)).toMatchObject({ routingProfile: "op-list", routingProfileSetBy: "agent" });
    const cleared = await change(
      { routingProfile: null },
      OPERATOR,
      robin({ routingProfile: "op-list", routingProfileSetBy: "agent" }),
    );
    expect(cleared.writes.at(-1)?.routingProfile).toBeNull();
    expect(cleared.writes.at(-1)?.routingProfileSetBy).toBeUndefined();
    const forged = await change({ routingProfileSetBy: "operator" }, AGENT);
    expect(forged.result).toMatchObject({ ok: false, error: "invalid_harness" });
  });

  // Frank, 22 Nov 2026: the agent's default effort, beside its default model.
  it("sets and clears its default effort, one of the levels its harness takes, for the operator and an agent alike", async () => {
    const set = await change({ effort: "max" });
    expect(set.result).toMatchObject({ ok: true, changed: ["effort"], harness: { effort: "max" } });
    expect(set.writes.at(-1)?.effort).toBe("max");
    const byAgent = await change({ effort: "low" }, AGENT);
    expect(byAgent.result).toMatchObject({ ok: true, changed: ["effort"] });
    const cleared = await change({ effort: null }, OPERATOR, robin({ effort: "max" }));
    expect(cleared.result).toMatchObject({ ok: true, changed: ["effort"], harness: { effort: null } });
  });

  // Hostile: a level its harness does not take, or anything not a level, is refused and nothing is written.
  it("refuses a default effort its harness does not take, naming the levels it does", async () => {
    for (const effort of ["ultra", "high; rm -rf /", 7]) {
      const { result, writes } = await change({ effort });
      expect(result).toMatchObject({ ok: false, error: "invalid_harness" });
      expect(writes).toEqual([]);
    }
    const { result } = await change({ effort: "ultra" });
    expect(!result.ok && result.message).toContain("low, medium, high, xhigh, max");
  });

  it("keeps the harness the agent was made on", async () => {
    expect((await change({ name: "codex" })).result).toMatchObject({
      ok: false,
      error: "harness_fixed",
      message: expect.stringContaining("To use another harness, make a new agent."),
    });
    expect((await change({ name: "claude", readOnly: true })).result).toMatchObject({ ok: true });
  });

  it("moves it to a computer paired through Sidekick and back to this installation", async () => {
    const moved = await change({ machine: "runner-host" });
    expect(moved.result).toMatchObject({ ok: true, changed: ["machine"], harness: { machine: "runner-host" } });
    const back = await change({ machine: null }, OPERATOR, robin({ machine: "runner-host" }));
    expect(back.result).toMatchObject({ ok: true, changed: ["machine"], harness: { machine: null } });
    expect((await change({ machine: "web-01" })).result).toMatchObject({ ok: false, error: "harness_machine_kind" });
    expect((await change({ machine: "gone-box" })).result).toMatchObject({ ok: false, error: "unknown_machine" });
  });

  it("refuses read-only where the harness has no such setting, in either spelling", () => {
    for (const patch of [{ readOnly: true }, { mayChange: "nothing" }]) {
      const plan = planHarnessUpdate(robin().robin, patch, {
        editor: OPERATOR,
        mcpServers: SERVERS,
        readOnlySupported: () => false,
      });
      expect(plan, JSON.stringify(patch)).toMatchObject({ ok: false, error: "harness_read_only_unsupported" });
    }
  });

  it("stores each choice of what it may change as its columns, and refuses a mix that disagrees", async () => {
    expect((await change({ mayChange: "nothing" })).result).toMatchObject({
      ok: true,
      changed: ["readOnly"],
      harness: { reach: "folder", readOnly: true },
    });
    expect((await change({ mayChange: "folder" }, OPERATOR, robin({ reach: "computer" }))).result).toMatchObject({
      ok: true,
      changed: ["reach"],
      harness: { reach: "folder", readOnly: false },
    });
    expect((await change({ mayChange: "anything", reach: "computer", readOnly: false })).result).toMatchObject({
      ok: true,
      harness: { reach: "computer", readOnly: false },
    });
    for (const patch of [
      { mayChange: "folder", readOnly: true },
      { mayChange: "anything", reach: "folder" },
      { mayChange: "nothing", reach: "computer" },
      { mayChange: "everything" },
      { reach: "sideways" },
    ]) {
      const { result, writes } = await change(patch);
      expect(result, JSON.stringify(patch)).toMatchObject({ ok: false, error: "invalid_harness" });
      expect(writes).toEqual([]);
    }
  });

  // An older row's read-only computer reach reads as nothing, and a change writes it back as nothing's columns.
  it("writes an older read-only computer-reach row back as nothing at its next change", async () => {
    const { result } = await change(
      { model: "anthropic/claude-sonnet-5" },
      OPERATOR,
      robin({ reach: "computer", readOnly: true }),
    );
    expect(result).toMatchObject({ ok: true, harness: { reach: "folder", readOnly: true } });
  });

  // Frank's ruling, 21 Nov 2026: the operator's yes to anything was for the machine it ran on.
  // T-1214: the narrowing is never quiet; every path that narrows returns scopeNarrowed naming how to set it back.
  it("takes anything back to its folder when the operator moves it onto a paired computer without naming it, and names the narrowing", async () => {
    const anything = () => robin({ reach: "computer" });
    const ontoBox = (await change({ machine: "runner-host" }, OPERATOR, anything())).result;
    expect(ontoBox).toMatchObject({
      ok: true,
      harness: { machine: "runner-host", reach: "folder", readOnly: false },
      scopeNarrowed: {
        from: "anything",
        to: "folder",
        machine: "runner-host",
        reason: "moved to runner-host; set anything again to keep it there",
        message: "may change: folder (moved to runner-host; set anything again to keep it there)",
      },
    });
    const explicitAnything = (await change({ machine: "runner-host", mayChange: "anything" }, OPERATOR, anything()))
      .result;
    expect(explicitAnything).toMatchObject({
      ok: true,
      harness: { machine: "runner-host", reach: "computer" },
    });
    expect(explicitAnything.ok && explicitAnything.scopeNarrowed).toBeUndefined();
    const explicitFolder = (await change({ machine: "runner-host", mayChange: "folder" }, OPERATOR, anything())).result;
    expect(explicitFolder).toMatchObject({
      ok: true,
      harness: { machine: "runner-host", reach: "folder" },
    });
    expect(explicitFolder.ok && explicitFolder.scopeNarrowed).toBeUndefined();
    const onBox = robin({ reach: "computer", machine: "runner-host" });
    const boxToMac = (await change({ machine: "lab-mac" }, OPERATOR, onBox)).result;
    expect(boxToMac).toMatchObject({
      ok: true,
      harness: { machine: "lab-mac", reach: "folder" },
      scopeNarrowed: {
        from: "anything",
        to: "folder",
        machine: "lab-mac",
        reason: "moved to lab-mac; set anything again to keep it there",
        message: "may change: folder (moved to lab-mac; set anything again to keep it there)",
      },
    });
    const backLocal = (await change({ machine: null }, OPERATOR, robin({ reach: "computer", machine: "runner-host" })))
      .result;
    expect(backLocal).toMatchObject({
      ok: true,
      harness: { machine: null, reach: "computer" },
    });
    expect(backLocal.ok && backLocal.scopeNarrowed).toBeUndefined();
    const alreadyFolder = (await change({ machine: "runner-host" }, OPERATOR, robin({ reach: "folder" }))).result;
    expect(alreadyFolder).toMatchObject({ ok: true, harness: { machine: "runner-host", reach: "folder" } });
    expect(alreadyFolder.ok && alreadyFolder.scopeNarrowed).toBeUndefined();
  });

  it.each([
    ["no object", "readOnly"],
    ["a field it does not take", { sandbox: "off" }],
    ["an MCP server this installation lacks", { mcpServers: ["jira"] }],
    ["a model outside its list", { model: "anthropic/opus", models: ["anthropic/sonnet"] }],
  ])("refuses %s", async (_what, patch) => {
    const { result, writes } = await change(patch);
    expect(result.ok).toBe(false);
    expect(writes).toEqual([]);
  });

  it("refuses, through the registry's own check, a server whose secret would reach its command line", async () => {
    const leaky = { ...SERVERS, leaky: { command: "x", args: ["--token", "vault:{item-9}"] } };
    const made = deps(robin(), { config: () => ({ mcp: { servers: leaky } }) as unknown as PlayerOneConfig });
    const result = await updateHarnessAgent(
      { agentId: "robin", patch: { mcpServers: ["leaky"] }, editor: OPERATOR },
      made.using,
    );
    expect(result).toMatchObject({ ok: false, error: "refused_mcp_server" });
    expect(made.writes).toEqual([]);
  });

  it("refuses an agent that runs on no harness", async () => {
    const made = deps({});
    expect(
      await updateHarnessAgent({ agentId: "scout", patch: { readOnly: true }, editor: OPERATOR }, made.using),
    ).toMatchObject({ ok: false, error: "not_a_harness_agent" });
  });
});

describe("an agent changing a harness agent's settings", () => {
  it("changes its model, models, routing profile and plain MCP servers", async () => {
    const { result } = await change(
      {
        model: "anthropic/claude-sonnet-5",
        models: ["anthropic/claude-sonnet-5"],
        routingProfile: "gpt-coding",
        mcpServers: ["docs"],
      },
      AGENT,
    );
    expect(result).toMatchObject({ ok: true, changed: ["model", "models", "mcpServers", "routingProfile"] });
  });

  // Frank, 22 Nov 2026: no harness keeps its own keys. A change that names an account, its harness's own login above
  // all, is refused, whoever makes it, and nothing is written.
  it.each([
    ["its own login", { account: "own" }],
    ["Arc's account", { account: "arc" }],
  ])("refuses a change naming %s, for the operator and an agent alike", async (_what, patch) => {
    for (const editor of [OPERATOR, AGENT]) {
      const { result, writes } = await change(patch, editor);
      expect(result).toMatchObject({ ok: false, error: "invalid_harness" });
      expect(result.ok ? "" : result.message).toContain("routingProfile");
      expect(writes).toEqual([]);
    }
  });

  // Hostile: the gates a harness start and a creation have.
  it.each([
    ["a sandboxed agent", { ...AGENT, sandboxed: true }, {}],
    ["a jailed agent", AGENT, { isSessionSandboxed: () => true }],
    ["a turn a contact, a peer or a job started", AGENT, { drives: () => false }],
    ["an agent whose tools do not include coding harnesses", AGENT, { mayStartHarness: async () => false }],
    ["an agent with no session to judge", { kind: "agent" } as HarnessCreator, {}],
  ])("changes nothing for %s", async (_who, editor, extra) => {
    const { result, writes } = await change({ model: "anthropic/claude-sonnet-5" }, editor, robin(), extra);
    expect(result).toMatchObject({ ok: false, error: "harness_creator_forbidden" });
    expect(writes).toEqual([]);
  });

  // Frank's ruling, 21 Nov 2026: on this installation the container is the limit.
  it("lets an agent widen its folder to anything on this installation, in either spelling, with no card", async () => {
    for (const patch of [{ mayChange: "anything" }, { reach: "computer" }]) {
      const { result } = await change(patch, AGENT);
      expect(result, JSON.stringify(patch)).toMatchObject({
        ok: true,
        changed: ["reach"],
        harness: { reach: "computer" },
      });
    }
    const kept = await change({ model: "anthropic/claude-sonnet-5" }, AGENT, robin({ reach: "computer" }));
    expect(kept.result).toMatchObject({ ok: true, harness: { reach: "computer" } });
  });

  it("can make an agent read-only, and keeps a read-only agent read-only when it changes something else", async () => {
    expect((await change({ readOnly: true }, AGENT)).result).toMatchObject({ ok: true, changed: ["readOnly"] });
    expect((await change({ mayChange: "nothing" }, AGENT, robin({ reach: "computer" }))).result).toMatchObject({
      ok: true,
      harness: { reach: "folder", readOnly: true },
    });
    expect((await change({ routingProfile: "gpt-coding" }, AGENT, robin({ readOnly: true }))).result).toMatchObject({
      ok: true,
      harness: { readOnly: true },
    });
  });

  // Hostile, the orchestrator's decision 1: turning read-only off stays the operator's, however it is spelled.
  it.each([
    ["readOnly false", { readOnly: false }],
    ["computer reach", { reach: "computer" }],
    ["folder reach and writes", { reach: "folder", readOnly: false }],
    ["mayChange folder", { mayChange: "folder" }],
    ["mayChange anything", { mayChange: "anything" }],
  ])("refuses an agent letting a read-only agent change anything again: %s", async (_what, patch) => {
    for (const row of [
      robin({ readOnly: true }),
      robin({ readOnly: true, machine: "runner-host" }),
      robin({ readOnly: true, reach: "computer" }),
    ]) {
      const { result, writes, announced } = await change(patch, AGENT, row);
      expect(result).toMatchObject({ ok: false, error: "harness_read_only_operator" });
      expect(writes).toEqual([]);
      expect(announced).toEqual([]);
    }
    expect((await change(patch, OPERATOR, robin({ readOnly: true }))).result).toMatchObject({ ok: true });
  });

  it("cannot give an MCP server that needs a secret, and can take one away or keep one the operator gave", async () => {
    expect((await change({ mcpServers: ["github"] }, AGENT)).result).toMatchObject({
      error: "harness_mcp_server_operator",
      message: expect.stringContaining("'github'"),
    });
    expect((await change({ mcpServers: ["docs", "linear"] }, AGENT)).result).toMatchObject({
      error: "harness_mcp_server_operator",
    });
    const given = robin({ mcpServers: ["github"] });
    expect((await change({ mcpServers: ["github", "docs"] }, AGENT, given)).result).toMatchObject({ ok: true });
    expect((await change({ mcpServers: [] }, AGENT, robin({ mcpServers: ["github"] }))).result).toMatchObject({
      ok: true,
      harness: { mcpServers: [] },
    });
  });

  it("cannot choose the computer without confirming, nor move it off the operator's, and is told who can", async () => {
    const refused = {
      ok: false,
      error: "harness_machine_operator",
      message: expect.stringContaining("confirming its own call"),
    };
    expect((await change({ machine: "runner-host" }, AGENT)).result).toMatchObject(refused);
    const onBox = () => robin({ machine: "runner-host" });
    expect((await change({ machine: "lab-mac" }, AGENT, onBox())).result).toMatchObject(refused);
    expect((await change({ machine: null }, AGENT, onBox())).result).toMatchObject(refused);
    expect((await change({ machine: "local" }, AGENT, onBox())).result).toMatchObject(refused);
    // The computer the operator chose stays when the agent changes something else.
    expect((await change({ model: "anthropic/claude-sonnet-5" }, AGENT, onBox())).result).toMatchObject({
      ok: true,
      harness: { machine: "runner-host" },
    });
  });
});

// Review of lane W, finding 1: an agent's change of a routing profile meets the gates its creation does, and writes
// nothing when refused; the operator's own change is not gated.
describe("an agent changing a harness agent's routing profile", () => {
  const PROFILES: Record<string, string[]> = {
    "kept-later": ["anthropic/claude-opus-5-5", "openai/kept-out"],
    bills: ["openai/per-use", "anthropic/claude-opus-5-5"],
    fine: ["anthropic/claude-sonnet-5"],
  };
  const gated: Partial<HarnessUpdateDeps> = {
    routingProfileExists: (id) => id in PROFILES,
    routingProfileModels: (id) => PROFILES[id],
    profileBillingAhead: async (_before, after) => (after.includes("openai/per-use") ? ["openai/per-use"] : []),
    // A yes for every model kept out, which a later model must not ride on (re-review of lane W, C).
    pinGate: {
      refusal: () => null,
      spend: () => true,
      keptOut: (ref) => `${ref.provider}/${ref.model}` === "openai/kept-out",
    },
  };

  it.each([
    ["a later model kept out of automatic use, though the operator said yes to it", "kept-later", "model_not_routable"],
    ["a model that bills per use ahead of the plan's", "bills", "operator_only"],
  ])("refuses one with %s, writing nothing", async (_what, routingProfile, error) => {
    const { result, writes, ended } = await change({ routingProfile }, AGENT, robin(), gated);
    expect(result).toMatchObject({ ok: false, error });
    expect(writes).toEqual([]);
    expect(ended).toEqual([]);
    expect((await change({ routingProfile }, OPERATOR, robin(), gated)).result).toMatchObject({ ok: true });
  });

  it("refuses a profile that does not exist, and takes one the rules allow", async () => {
    expect((await change({ routingProfile: "ghost" }, AGENT, robin(), gated)).result).toMatchObject({
      ok: false,
      error: "unknown_routing_profile",
    });
    expect((await change({ routingProfile: "fine" }, AGENT, robin(), gated)).result).toMatchObject({
      ok: true,
      changed: ["routingProfile"],
    });
  });
});

// Security review of arc/ha-int 60122f12a3, M8: robin kept running in bypassPermissions on the laptop after the
// operator turned read-only on, until the gateway restarted. A tightening ends its open sessions; they reopen with it.
describe("a change that tightens a harness agent's settings", () => {
  it.each([
    ["read-only turned on", robin(), { readOnly: true }],
    ["computer reach dropped", robin({ reach: "computer" }), { reach: "folder" }],
    ["its machine changed", robin({ machine: "runner-host" }), { machine: "lab-mac" }],
    // The review of lane G, L6, and of lane W, finding 4: a session holds the profile and the models it opened with.
    ["its routing profile changed", robin(), { routingProfile: "gpt-coding" }],
    [
      "its routing profile back to its harness's own",
      robin({ routingProfile: "gpt-coding" }),
      { routingProfile: null },
    ],
    [
      "a model it may use taken away",
      robin({ models: ["anthropic/claude-opus-4-7", "anthropic/claude-sonnet-5"] }),
      { models: ["anthropic/claude-sonnet-5"] },
    ],
    ["any model narrowed to a list", robin(), { models: ["anthropic/claude-sonnet-5"] }],
  ] as const)("ends its open sessions: %s", async (_what, rows, patch) => {
    const { result, ended } = await change(patch, OPERATOR, { ...rows });
    expect(result.ok).toBe(true);
    expect(ended).toEqual(["robin"]);
  });

  it("leaves them open for a change that takes nothing away", async () => {
    const { result, ended } = await change({ model: "anthropic/claude-opus-4-7" });
    expect(result.ok).toBe(true);
    expect(ended).toEqual([]);
    const { ended: loosened } = await change({ readOnly: false }, OPERATOR, robin({ readOnly: true }));
    expect(loosened).toEqual([]);
    const { ended: moreModels } = await change(
      { models: ["anthropic/claude-sonnet-5", "anthropic/claude-opus-4-7"] },
      OPERATOR,
      robin({ models: ["anthropic/claude-sonnet-5"] }),
    );
    expect(moreModels).toEqual([]);
    const { ended: anyModel } = await change(
      { models: [] },
      OPERATOR,
      robin({ models: ["anthropic/claude-sonnet-5"] }),
    );
    expect(anyModel).toEqual([]);
  });
});

describe("which MCP servers need a secret", () => {
  it("is any with an environment, headers, a vault reference or a signed connection, and any that is missing", () => {
    expect(mcpServerNeedsSecret({ url: "https://docs.example.com/mcp" })).toBe(false);
    expect(mcpServerNeedsSecret({ command: "local-mcp", args: ["--stdio"] })).toBe(false);
    expect(mcpServerNeedsSecret({ command: "x", env: { TOKEN: "plain" } })).toBe(true);
    expect(mcpServerNeedsSecret({ url: "https://x", headers: { Authorization: "Bearer y" } })).toBe(true);
    expect(mcpServerNeedsSecret({ command: "x", args: ["--token", "vault:{item-3}"] })).toBe(true);
    expect(mcpServerNeedsSecret({ url: "https://x", auth: "instance-signature" } as never)).toBe(true);
    expect(mcpServerNeedsSecret(undefined)).toBe(true);
  });
});

describe("the agent tool's door", () => {
  it("answers as the tool does when the change is refused", async () => {
    const announce = vi.fn();
    const made = deps(robin({ readOnly: true }), { announce });
    const result = await updateHarnessAgent(
      { agentId: "robin", patch: { reach: "computer" }, editor: AGENT },
      made.using,
    );
    expect(result.ok).toBe(false);
    expect(announce).not.toHaveBeenCalled();
  });
});

// Frank's ruling, 21 Nov 2026: on a paired computer anything runs the harness with its sandbox off on somebody's own
// machine, so an agent's widening there waits for the operator's yes on a card, and changes nothing meanwhile.
// A-1127-07: the widening on a paired computer no longer raises a card. An agent's tool call confirms it
// (`update.confirm.test.ts`); a call that cannot confirm is refused, and writes nothing.
describe("an agent widening a harness agent on a paired computer", () => {
  const onBox = () => robin({ machine: "runner-host" });

  it.each([
    ["mayChange anything", { mayChange: "anything" }],
    ["the old spelling, computer reach", { reach: "computer" }],
  ])("is refused for a call that cannot confirm, and writes, announces and ends nothing: %s", async (_what, patch) => {
    const { result, writes, announced, ended } = await change(patch, AGENT, onBox());
    expect(result).toMatchObject({ ok: false, error: "harness_reach_operator" });
    expect(writes).toEqual([]);
    expect(announced).toEqual([]);
    expect(ended).toEqual([]);
  });

  it("still lets it narrow there, which ends its sessions, and lets the operator widen with nothing to confirm", async () => {
    const narrowed = await change({ mayChange: "folder" }, AGENT, robin({ machine: "runner-host", reach: "computer" }));
    expect(narrowed.result).toMatchObject({ ok: true, harness: { reach: "folder" } });
    expect(narrowed.ended).toEqual(["robin"]);
    const widened = await change({ mayChange: "anything" }, OPERATOR, onBox());
    expect(widened.result).toMatchObject({ ok: true, harness: { reach: "computer" } });
  });

  it("keeps an agent that cannot confirm off the computer itself", async () => {
    const { result } = await change({ machine: "lab-mac", mayChange: "anything" }, AGENT, onBox());
    expect(result).toMatchObject({ ok: false, error: "harness_machine_operator" });
  });
});

describe("a default or allowed model Arc does not offer", () => {
  const offeredModels = vi.fn(async () => ({ models: ["anthropic/claude-opus-4-7", "anthropic/claude-sonnet-5"] }));

  it("is refused for the operator and an agent alike, naming what is offered, and writes nothing", async () => {
    for (const editor of [OPERATOR, AGENT]) {
      const { result, writes } = await change({ model: "anthropic/claude-haiku-4-5" }, editor, robin(), {
        offeredModels,
      });

      expect(result).toMatchObject({ ok: false, error: "harness_model_not_offered" });
      expect(result.ok ? "" : result.message).toContain(
        "Offered: anthropic/claude-opus-4-7, anthropic/claude-sonnet-5.",
      );
      expect(writes).toEqual([]);
    }
  });

  it("is judged on the routing profile the row will have, so changing both at once is checked together", async () => {
    const byProfile = vi.fn(async (row: AgentHarnessRow) => ({
      models: row.routingProfile === "haiku-first" ? ["anthropic/claude-haiku-4-5"] : ["anthropic/claude-opus-4-7"],
    }));
    const { result } = await change(
      { routingProfile: "haiku-first", model: "anthropic/claude-haiku-4-5" },
      OPERATOR,
      robin(),
      { offeredModels: byProfile },
    );

    expect(result).toMatchObject({
      ok: true,
      harness: { routingProfile: "haiku-first", model: "anthropic/claude-haiku-4-5" },
    });
  });

  it("checks only the models a change adds or sets, so a row holding one the account no longer serves can still change", async () => {
    const holding = robin({ model: "anthropic/claude-gone", models: ["anthropic/claude-gone"] });

    const asked = vi.fn(async () => ({ models: ["anthropic/claude-opus-4-7"] }));
    const { result } = await change({ readOnly: true }, OPERATOR, holding, { offeredModels: asked });

    expect(result).toMatchObject({ ok: true, changed: ["readOnly"] });
    expect(asked).not.toHaveBeenCalled();
  });

  it("asks nothing where no list is wired, as in a caller that cannot say what is offered", async () => {
    const { result } = await change({ model: "anthropic/anything" }, OPERATOR, robin());

    expect(result).toMatchObject({ ok: true });
  });
});
