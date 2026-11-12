import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  entry: {} as Record<string, any>,
}));

// The config write is doubled so the reconcile has an entry to work on; the
// tool store, the registration the inference reads and 1p.db are real.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) =>
      await mutator({ agents: { list: [state.entry] } }),
  };
});

import { planProfiledCreation } from "../../runtime/src/agents/agent-profiles/creation.js";
import { guessWorkerKind, invalidateAgentProfileFactsCache } from "../../runtime/src/agents/agent-profiles/guess.js";
import { resolveAgentProfileId } from "../../runtime/src/agents/agent-profiles/resolve.js";
import { readAgentProfileRow, recordChosenAgentProfile } from "../../runtime/src/agents/agent-profiles/store.js";
import { applyAgentToolRequest, registerAgentToolsRpc } from "../../runtime/src/agents/tools/rpc.js";
import {
  getAgentToolConfig,
  loadToolConfigCache,
  setAgentToolConfig,
} from "../../runtime/src/agents/tools/registry/agent-tool-config.js";
import { clearConfigSnapshotCache } from "../../runtime/src/config/io.js";
import { closePlayerOneDb, getPlayerOneDb } from "../../runtime/src/player-one-db/database.js";

/**
 * A group change on the Tools tab is in the agent's profile row (agent
 * profiles, phase 4, piece 7).
 *
 * An agent's row of `agent_profiles` is written when it is registered. The one
 * thing that changes what it is afterwards is the operator giving it another
 * tool group, so `agent.tools.set` records that group's profile as a chosen
 * row, and clearing the override writes the inference back as a guessed one.
 * A save that keeps the group changes the lists and no row: a coding agent
 * given one tool back is still a coding agent. Without this the row would be
 * left behind the Tools tab on the day the rows become the authority.
 *
 * A reset of a coding agent is the exception: it stores the tool override
 * creation gives a coding agent and keeps the chosen row, where it used to
 * make the agent a plain worker for good (operator, 2026-11-12).
 *
 * The real RPC handlers, a real tool store in a temp state dir and a real
 * 1p.db; the harness is agent-tools-stored-override-precedence.test.ts's.
 */

type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

const AGENT = "probe";
const ENV_KEYS = ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"] as const;
const quiet = { info: vi.fn(), warn: vi.fn() };

let directory = "";
const saved = new Map<string, string | undefined>();
let handlers: Map<string, Handler>;

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-profile-row-"));
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
  }
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
  process.env.PLAYER_ONE_AGENT_FILES = "only";
  fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");

  // An ordinary worker, as agent_create registers one: no stored override.
  state.entry = { id: AGENT, tools: { profile: "coding", alsoAllow: ["tools_load"] } };
  fs.mkdirSync(path.join(directory, "agents", AGENT), { recursive: true });
  fs.writeFileSync(
    path.join(directory, "agents", AGENT, "agent.json"),
    `${JSON.stringify({ schemaVersion: 1, agent: state.entry }, null, 2)}\n`,
  );
  closePlayerOneDb();
  loadToolConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();

  handlers = new Map();
  registerAgentToolsRpc({
    registerGatewayMethod: (name, handler) => handlers.set(name, handler),
    logger: quiet,
  });
});

afterEach(() => {
  closePlayerOneDb();
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  fs.rmSync(directory, { recursive: true, force: true });
  loadToolConfigCache();
  clearConfigSnapshotCache();
  invalidateAgentProfileFactsCache();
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

/** The agent as a creation with the coding profile leaves it: a chosen row and the worker group with a deny. */
async function asCodingAgent() {
  await recordChosenAgentProfile({ agentId: AGENT, profile: "coding" });
  await setAgentToolConfig(AGENT, { group: "worker", deny: ["ui_show"] });
}

describe("a tool group the operator chooses on the Tools tab", () => {
  it("is the agent's chosen profile row, and what the agent resolves to", async () => {
    // The control: nothing is recorded for the agent, and it is a worker.
    expect(readAgentProfileRow(AGENT)).toBeUndefined();
    expect(resolveAgentProfileId(AGENT)).toBe("worker");

    const response = await call("agent.tools.set", { agentId: AGENT, group: "coordinator" });

    expect(response.ok).toBe(true);
    expect(readAgentProfileRow(AGENT)).toEqual({ agentId: AGENT, profile: "coordinator", provenance: "chosen" });
    expect(resolveAgentProfileId(AGENT)).toBe("coordinator");
  });

  it("replaces a profile chosen at creation: a coding agent moved to another group is that group's", async () => {
    await asCodingAgent();

    await call("agent.tools.set", { agentId: AGENT, group: "coordinator", deny: ["ui_show"] });

    expect(readAgentProfileRow(AGENT)).toEqual({ agentId: AGENT, profile: "coordinator", provenance: "chosen" });
  });

  it("keeps a worker's kind when the group it is moved to is the worker's", async () => {
    await call("agent.tools.set", { agentId: AGENT, group: "coordinator" });
    await call("agent.tools.set", { agentId: AGENT, group: "worker" });

    const workerKind = guessWorkerKind(AGENT);
    expect(readAgentProfileRow(AGENT)).toEqual({
      agentId: AGENT,
      profile: "worker",
      ...(workerKind ? { workerKind } : {}),
      provenance: "chosen",
    });
  });

  it("is recorded for a group the operator approved on a permission request too", async () => {
    await applyAgentToolRequest(AGENT, { group: "coordinator", allow: [], deny: [] }, quiet);
    expect(readAgentProfileRow(AGENT)).toEqual({ agentId: AGENT, profile: "coordinator", provenance: "chosen" });
  });
});

describe("a tools save that keeps the group", () => {
  it("writes no row for an agent that has none", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, group: "worker", deny: ["exec"] });

    expect(response.ok).toBe(true);
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "worker", deny: ["exec"] });
    expect(readAgentProfileRow(AGENT)).toBeUndefined();
  });

  it("leaves a coding agent a coding agent when its operator gives one tool back or takes another", async () => {
    await asCodingAgent();

    await call("agent.tools.set", { agentId: AGENT, group: "worker", deny: ["exec"] });
    await applyAgentToolRequest(AGENT, { allow: ["ui_show"], deny: [] }, quiet);

    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "worker", alsoAllow: ["ui_show"] });
    expect(readAgentProfileRow(AGENT)).toEqual({ agentId: AGENT, profile: "coding", provenance: "chosen" });
    expect(resolveAgentProfileId(AGENT)).toBe("coding");
  });
});

describe("clearing the override on the Tools tab", () => {
  it("writes what the agent is worked out to be back as a guessed row, over the chosen one", async () => {
    await call("agent.tools.set", { agentId: AGENT, group: "coordinator" });
    expect(readAgentProfileRow(AGENT)).toMatchObject({ profile: "coordinator", provenance: "chosen" });

    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });

    expect(response.payload).toMatchObject({ cleared: true });
    expect(getAgentToolConfig(AGENT)).toBeNull();
    expect(readAgentProfileRow(AGENT)).toMatchObject({ profile: "worker", provenance: "guessed" });
    expect(resolveAgentProfileId(AGENT)).toBe("worker");
  });

  it("returns a coding agent to the coding profile's own tools, and it stays a coding agent", async () => {
    // The operator gave a web-interface tool back and took the shell away.
    await asCodingAgent();
    await call("agent.tools.set", { agentId: AGENT, group: "worker", alsoAllow: ["ui_show"], deny: ["exec"] });
    const own = planProfiledCreation({ profile: "coding", deny: [] }).toolConfig;

    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });

    // What creation stores for a coding agent, and nothing the operator changed.
    expect(response.ok).toBe(true);
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: own.group, deny: own.deny, alsoAllow: own.alsoAllow });
    expect(response.payload.cleared).toBe(true);
    expect(response.payload.resolved.deny).toEqual(expect.arrayContaining(own.deny));
    expect(response.payload.resolved.deny).not.toContain("exec");
    expect(response.payload.resolved.alsoAllow).not.toContain("ui_show");
    expect(readAgentProfileRow(AGENT)).toEqual({ agentId: AGENT, profile: "coding", provenance: "chosen" });
    expect(resolveAgentProfileId(AGENT)).toBe("coding");
  });

  it("leaves a policy the operator wrote by hand in the registration as it is, even for a coding agent", async () => {
    state.entry = { id: AGENT, tools: { allow: ["read", "tools_load"] } };
    fs.writeFileSync(
      path.join(directory, "agents", AGENT, "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: state.entry }, null, 2)}\n`,
    );
    clearConfigSnapshotCache();
    await recordChosenAgentProfile({ agentId: AGENT, profile: "coding" });

    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });

    expect(response.ok).toBe(true);
    expect(getAgentToolConfig(AGENT)).toBeNull();
    expect(readAgentProfileRow(AGENT)).toMatchObject({ profile: "coding", provenance: "chosen" });
  });

  it("gives a coding agent whose override is gone the coding profile's tools back", async () => {
    await recordChosenAgentProfile({ agentId: AGENT, profile: "coding" });

    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });

    expect(response.payload).toMatchObject({ cleared: true });
    expect(getAgentToolConfig(AGENT)).toMatchObject({
      group: "worker",
      deny: planProfiledCreation({ profile: "coding", deny: [] }).toolConfig.deny,
    });
    expect(readAgentProfileRow(AGENT)).toEqual({ agentId: AGENT, profile: "coding", provenance: "chosen" });
  });

  it("takes a worker profile chosen at creation back with its override, as for any agent whose profile keeps its group", async () => {
    await recordChosenAgentProfile({ agentId: AGENT, profile: "worker" });
    await setAgentToolConfig(AGENT, { group: "worker", deny: ["exec"] });

    await call("agent.tools.set", { agentId: AGENT, clear: true });

    expect(getAgentToolConfig(AGENT)).toBeNull();
    expect(readAgentProfileRow(AGENT)).toMatchObject({ profile: "worker", provenance: "guessed" });
  });

  it("writes nothing when there was no override to clear", async () => {
    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });

    expect(response.payload).toMatchObject({ cleared: false, unchanged: true });
    expect(getAgentToolConfig(AGENT)).toBeNull();
    expect(readAgentProfileRow(AGENT)).toBeUndefined();
  });

  it("refuses, and changes nothing, while the profile row cannot be read", async () => {
    await asCodingAgent();
    getPlayerOneDb().exec("DROP TABLE agent_profiles");

    const response = await call("agent.tools.set", { agentId: AGENT, clear: true });

    expect(response).toMatchObject({ ok: false, payload: { error: "clear_failed" } });
    expect(getAgentToolConfig(AGENT)).toMatchObject({ group: "worker", deny: ["ui_show"] });
  });
});
