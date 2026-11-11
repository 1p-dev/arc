import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  entry: {} as Record<string, any>,
  mutations: 0,
}));

// Doubles follow the code: the moved module imports the runtime modules
// directly, so a double on the seam it no longer uses would be inert.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      state.mutations += 1;
      return await mutator({ agents: { list: [state.entry] } });
    },
  };
});

import { resolveTools, sameResolvedConfig } from "player-one/plugin-sdk/tool-policy";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  TOOL_CONFIG_VERSION,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";
import { isRetainedAgentToolPolicy, resolveAgentTools } from "../../runtime/src/agents/registry/provision.js";
import { registerAgentToolsRpc } from "../../runtime/src/agents/tools/rpc.js";

/**
 * Chunk 07 stage two: the precedence between a stored operator override
 * (plugin-state.json) and a hand-authored `profile: "minimal"` policy in the
 * agent's registration file, pinned exactly as it stands (coordinator ruling,
 * 2026-08-29, after the verify-10 finding).
 *
 * THE RULE, in one line: a stored override wins wherever one exists; a
 * retained hand-authored file is authoritative wherever none does.
 *
 * With a stored entry (first block):
 *  - the boot sweep asks `isRetainedAgentToolPolicy` WITHOUT the store, so the
 *    file's minimal shape survives boot;
 *  - `agent.tools.get` reports the STORED group's resolution (the file's shape
 *    is reported as `current`, not as the answer);
 *  - `agent.tools.set` reconciles the file to the stored resolution. That is a
 *    real change to the file's content and stays allowed: since the no-op
 *    tighten, a set that would change NOTHING writes nothing at all (the store
 *    compares, the reconcile returns SKIP_WRITE), so a write here means the
 *    resolution genuinely differs from what the file holds;
 *  - `clear` deletes the store and reconciles from the role default, which does
 *    not restore the file's shape either.
 *
 * Without one (second block): the file is the authority. The sweep keeps it,
 * `agent.tools.get` answers from it, and a set that would replace it is
 * REFUSED unless the caller confirms -- the confirmation being the operator
 * saying "yes, replace my hand-authored policy", which is the only thing that
 * turns the file into a group's.
 *
 * "One owner" is achieved by the store being the only WRITE path and the file
 * being derived from it; a refusal on top of that would be an operator-facing
 * behaviour change and needs its own ruling (PLAN).
 *
 * Real store in a temp state dir; the config write is doubled so the mutated
 * entry can be inspected.
 */

type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

const AGENT = "probe";
const MINIMAL = { profile: "minimal" };

let directory = "";
let previousStateDir: string | undefined;
let previousConfigPath: string | undefined;
let previousAgentFiles: string | undefined;
let handlers: Map<string, Handler>;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "stored-override-precedence-"));
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
  previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");

  state.entry = { id: AGENT, tools: { ...MINIMAL } };
  state.mutations = 0;
  fs.mkdirSync(path.join(directory, "agents", AGENT), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "agents", AGENT, "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent: state.entry }, null, 2)}\n`,
  );
  // The stored override: group worker, no per-agent lists (the dev-fake-128k shape).
  fs.writeFileSync(
    path.join(directory, "plugin-state.json"),
    `${JSON.stringify({
      toolConfigVersion: TOOL_CONFIG_VERSION,
      toolConfig: { [AGENT]: { group: "worker", alsoAllow: [], deny: [], updatedAt: 1755000000000 } },
    })}\n`,
  );
  loadToolConfigCache();

  handlers = new Map();
  registerAgentToolsRpc({
    registerGatewayMethod: (name, handler) => handlers.set(name, handler),
    logger: { info: vi.fn(), warn: vi.fn() },
  });
});

afterEach(() => {
  if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
  else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
  if (previousAgentFiles === undefined) delete process.env.PLAYER_ONE_AGENT_FILES;
  else process.env.PLAYER_ONE_AGENT_FILES = previousAgentFiles;
  fs.rmSync(directory, { recursive: true, force: true });
  loadToolConfigCache();
});

async function call(method: string, params: Record<string, unknown>) {
  let response: { ok: boolean; payload?: any } | undefined;
  await handlers.get(method)?.({
    params,
    respond: (ok, payload) => {
      response = { ok, payload };
    },
  });
  if (!response) throw new Error(`${method} did not respond`);
  return response;
}

describe("a stored override beside a hand-authored minimal file", () => {
  it("is retained by the boot sweep's guard but resolved to the stored group by the resolver", () => {
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "worker" });
    // The sweep site (agent-provision.ts, non-core loop) consults only this
    // predicate before deciding to keep the file's shape...
    expect(isRetainedAgentToolPolicy(MINIMAL, AGENT, false)).toBe(true);
    // ...while every set/get path resolves through here, where the store wins.
    const resolved = resolveAgentTools(AGENT, "worker", false, false);
    expect(sameResolvedConfig(resolved, resolveTools("worker"))).toBe(true);
    expect(resolved.profile).not.toBe("minimal");
  });

  it("agent.tools.get reports the stored group's resolution, not the file's policy", async () => {
    const response = await call("agent.tools.get", { agentId: AGENT });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      stored: true,
      policySource: "operator-override",
      group: "worker",
      current: MINIMAL,
    });
    expect(sameResolvedConfig(response.payload.resolved, resolveTools("worker"))).toBe(true);
  });

  it("a no-op agent.tools.set (same group, same lists) rewrites the file to the stored resolution", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, group: "worker" });
    expect(response.ok).toBe(true);
    expect(state.mutations).toBe(1);
    expect(state.entry.tools.profile).not.toBe("minimal");
    expect(sameResolvedConfig(state.entry.tools, resolveTools("worker"))).toBe(true);
  });

  it("clear deletes the store and reconciles from the role default, never restoring minimal", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({ cleared: true });
    expect(getAgentToolConfig(AGENT)).toBeNull();
    expect(state.mutations).toBe(1);
    expect(state.entry.tools.profile).not.toBe("minimal");
    expect(sameResolvedConfig(state.entry.tools, resolveTools("worker"))).toBe(true);
  });
});

describe("the former `coder` group name on the Tools tab's RPCs", () => {
  // `coder` was `worker` under a second name (agent profiles, phase 4). A tab
  // loaded before the release can still send it, and an entry stored before
  // the release can still say it; neither may cost the agent its lists or
  // change its tools.
  const lists = { alsoAllow: ["customer_runtime_tool"], deny: ["exec"] };

  function storedOnDisk(): Record<string, unknown> {
    const file = JSON.parse(fs.readFileSync(path.join(directory, "plugin-state.json"), "utf-8"));
    return file.toolConfig[AGENT];
  }

  it("agent.tools.get reports a stored coder override as worker, with its lists", async () => {
    fs.writeFileSync(
      path.join(directory, "plugin-state.json"),
      `${JSON.stringify({ toolConfigVersion: TOOL_CONFIG_VERSION, toolConfig: { [AGENT]: { group: "coder", ...lists } } })}\n`,
    );
    loadToolConfigCache();

    const response = await call("agent.tools.get", { agentId: AGENT });
    expect(response.payload).toMatchObject({ stored: true, group: "worker", ...lists });
    expect(sameResolvedConfig(response.payload.resolved, resolveTools("worker", lists))).toBe(true);
    // The stored group still beats the role's default, and the lists still apply.
    const resolved = resolveAgentTools(AGENT, "coordinator", false, false);
    expect(sameResolvedConfig(resolved, resolveTools("worker", lists))).toBe(true);
    expect(resolved.deny).toContain("exec");
    expect(resolved.alsoAllow).toContain("customer_runtime_tool");
  });

  it("agent.tools.set accepts coder and stores worker", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, group: "coder", ...lists });
    expect(response.ok).toBe(true);
    expect(response.payload.stored).toMatchObject({ group: "worker", ...lists });
    expect(storedOnDisk()).toMatchObject({ group: "worker", ...lists });
    expect(sameResolvedConfig(state.entry.tools, resolveTools("worker", lists))).toBe(true);
  });

  it("still refuses a name that was never a group, and stores nothing", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, group: "wizard", ...lists });
    expect(response).toEqual({ ok: false, payload: { error: "invalid_group", value: "wizard" } });
    expect(storedOnDisk()).toMatchObject({ group: "worker", alsoAllow: [], deny: [] });
    expect(state.mutations).toBe(0);
  });
});

/** The paired negative: the same agent file, with nothing stored for it. */
function withoutStoredOverride(): void {
  fs.writeFileSync(
    path.join(directory, "plugin-state.json"),
    `${JSON.stringify({ toolConfigVersion: TOOL_CONFIG_VERSION, toolConfig: {} })}\n`,
  );
  loadToolConfigCache();
}

describe("a hand-authored minimal file with no stored override", () => {
  beforeEach(withoutStoredOverride);

  it("is the authority: nothing is stored, the sweep keeps it, the resolver is not consulted for it", () => {
    expect(getAgentToolConfig(AGENT)).toBeNull();
    expect(isRetainedAgentToolPolicy(MINIMAL, AGENT, false)).toBe(true);
    // The sweep's target for a retained policy is the file itself, so the
    // rewrite it would otherwise do is skipped (sameResolvedConfig agrees).
    expect(sameResolvedConfig(MINIMAL, MINIMAL)).toBe(true);
    // The role default it would otherwise resolve to is a different policy --
    // this is what the retention guard is protecting the file from.
    expect(sameResolvedConfig(resolveAgentTools(AGENT, "worker", false, false), MINIMAL)).toBe(
      false,
    );
  });

  it("agent.tools.get answers from the file, as agent-config with no group", async () => {
    const response = await call("agent.tools.get", { agentId: AGENT });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      stored: false,
      policySource: "agent-config",
      group: null,
      current: MINIMAL,
    });
    expect(response.payload.resolved.profile).toBe("minimal");
  });

  it("refuses a set that would replace the file until the caller confirms, and writes nothing", async () => {
    const refused = await call("agent.tools.set", { agentId: AGENT, group: "worker" });
    expect(refused).toEqual({
      ok: false,
      payload: expect.objectContaining({ error: "agent_policy_replacement_requires_confirmation" }),
    });
    expect(state.mutations).toBe(0);
    expect(state.entry.tools).toEqual(MINIMAL);
    expect(getAgentToolConfig(AGENT)).toBeNull();
  });

  it("clear is an idempotent no-op that leaves the file alone", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({ cleared: false, unchanged: true });
    expect(state.mutations).toBe(0);
    expect(state.entry.tools).toEqual(MINIMAL);
  });

  it("a CONFIRMED replacement is allowed: it stores the group and the file becomes derived", async () => {
    const response = await call("agent.tools.set", {
      agentId: AGENT,
      group: "worker",
      replaceAgentPolicy: true,
    });
    expect(response.ok).toBe(true);
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "worker" });
    expect(state.mutations).toBe(1);
    expect(state.entry.tools.profile).not.toBe("minimal");
    expect(sameResolvedConfig(state.entry.tools, resolveTools("worker"))).toBe(true);
  });
});
