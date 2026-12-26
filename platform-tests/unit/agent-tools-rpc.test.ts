import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  entry: {} as Record<string, unknown>,
  stored: null as {
    group: "worker";
    alsoAllow: string[];
    deny: string[];
  } | null,
  set: vi.fn(),
  remove: vi.fn(),
  mutate: vi.fn(),
  mutateResults: [] as unknown[],
}));

// Doubles follow the code: the moved module imports the runtime modules
// directly, so a double on the seam it no longer uses would be inert.
vi.mock("../../runtime/src/agents/tools/registry/agent-tool-config.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getAgentToolConfig: () => state.stored,
    setAgentToolConfig: async (
      _agentId: string,
      next: { group: "worker"; alsoAllow?: string[]; deny?: string[] },
    ) => {
      state.stored = {
        group: next.group,
        alsoAllow: next.alsoAllow ?? [],
        deny: next.deny ?? [],
      };
      state.set(next);
      return state.stored;
    },
    deleteAgentToolConfig: async () => {
      state.stored = null;
      state.remove();
    },
  };
});

// Doubles follow the code: the moved module imports the runtime modules
// directly, so a double on the seam it no longer uses would be inert.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      state.mutate();
      // The real transaction writes when the mutator returns anything but
      // SKIP_WRITE; the cases below read the verdict out of this list.
      const verdict = await mutator({ agents: { list: [state.entry] } });
      state.mutateResults.push(verdict);
      return verdict;
    },
  };
});

import { invalidateAgentProfileFactsCache } from "../../runtime/src/agents/agent-profiles/guess.js";
import { recordChosenAgentProfile } from "../../runtime/src/agents/agent-profiles/store.js";
import { invalidateAgentLocalResourcePrincipalCache } from "../../runtime/src/agents/policy/local-resource-principal.js";
import { SKIP_WRITE } from "../../runtime/src/config/mutate.js";
import { closePlayerOneDb } from "../../runtime/src/player-one-db/database.js";

import { registerAgentToolsRpc } from "../../runtime/src/agents/tools/rpc.js";

type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

describe("agent tools RPC policy authority", () => {
  let directory = "";
  let previousStateDir: string | undefined;
  let previousConfigPath: string | undefined;
  let previousAgentFiles: string | undefined;
  let handlers: Map<string, Handler>;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-rpc-"));
    previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
    previousConfigPath = process.env.PLAYER_ONE_CONFIG_PATH;
    previousAgentFiles = process.env.PLAYER_ONE_AGENT_FILES;
    process.env.PLAYER_ONE_STATE_DIR = directory;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");

    state.entry = {
      id: "scout",
      tools: {
        profile: "minimal",
        alsoAllow: ["context_search", "web_search", "web_fetch"],
      },
    };
    fs.mkdirSync(path.join(directory, "agents", "scout"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "agents", "scout", "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: state.entry }, null, 2)}\n`,
    );
    state.stored = null;
    state.set.mockClear();
    state.remove.mockClear();
    state.mutate.mockClear();
    state.mutateResults.length = 0;

    handlers = new Map();
    registerAgentToolsRpc({
      registerGatewayMethod: (name, handler) => handlers.set(name, handler),
      logger: { info: vi.fn(), warn: vi.fn() },
    });
  });

  afterEach(() => {
    closePlayerOneDb();
    invalidateAgentProfileFactsCache();
    invalidateAgentLocalResourcePrincipalCache();
    if (previousStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
    else process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
    if (previousConfigPath === undefined) delete process.env.PLAYER_ONE_CONFIG_PATH;
    else process.env.PLAYER_ONE_CONFIG_PATH = previousConfigPath;
    if (previousAgentFiles === undefined) delete process.env.PLAYER_ONE_AGENT_FILES;
    else process.env.PLAYER_ONE_AGENT_FILES = previousAgentFiles;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  async function call(method: string, params: Record<string, unknown>) {
    let response: { ok: boolean; payload?: unknown } | undefined;
    await handlers.get(method)?.({
      params,
      respond: (ok, payload) => {
        response = { ok, payload };
      },
    });
    if (!response) throw new Error(`${method} did not respond`);
    return response;
  }

  it("reports a retained minimal policy as agent-config, not Worker", async () => {
    const response = await call("agent.tools.get", { agentId: "scout" });

    expect(response).toEqual({
      ok: true,
      payload: expect.objectContaining({
        agentId: "scout",
        agentProfile: "worker",
        stored: false,
        policySource: "agent-config",
        group: null,
        alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load", "teammate"],
        resolved: {
          profile: "minimal",
          alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load", "teammate"],
        },
        current: state.entry.tools,
      }),
    });
  });

  it("reports a jailed agent with no stored override as the support group", async () => {
    // The jail used to be recognised by `onboarding_complete` in its lists; the
    // operator ruled that tool off the jail (2026-10-20), so the jail block
    // itself is the mark now. Without it this agent read as a Worker.
    const floor = ["read", "suggestion_record", "ui_show"];
    const jailed = {
      id: "shopbot",
      sandbox: { mode: "all" },
      tools: { allow: floor, sandbox: { tools: { allow: floor, deny: ["onboarding_complete"] } } },
    };
    fs.mkdirSync(path.join(directory, "agents", "shopbot"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "agents", "shopbot", "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: jailed }, null, 2)}\n`,
    );
    state.entry = jailed;

    const response = await call("agent.tools.get", { agentId: "shopbot" });

    expect(response).toEqual({
      ok: true,
      payload: expect.objectContaining({
        agentId: "shopbot",
        agentProfile: "public",
        stored: false,
        group: "support",
      }),
    });
  });

  it("exposes the agent's real profile from agent_profiles alongside the worker tool group", async () => {
    const workerEntry = {
      id: "ui-coder",
      tools: { profile: "coding" },
    };
    fs.mkdirSync(path.join(directory, "agents", "ui-coder"), { recursive: true });
    fs.writeFileSync(
      path.join(directory, "agents", "ui-coder", "agent.json"),
      `${JSON.stringify({ schemaVersion: 1, agent: workerEntry }, null, 2)}\n`,
    );
    await recordChosenAgentProfile({ agentId: "ui-coder", profile: "worker" });

    const workerRes = await call("agent.tools.get", { agentId: "ui-coder" });
    expect(workerRes).toEqual({
      ok: true,
      payload: expect.objectContaining({
        agentId: "ui-coder",
        agentProfile: "worker",
        group: "worker",
      }),
    });

    await recordChosenAgentProfile({ agentId: "ui-coder", profile: "coding" });
    const codingRes = await call("agent.tools.get", { agentId: "ui-coder" });
    expect(codingRes).toEqual({
      ok: true,
      payload: expect.objectContaining({
        agentId: "ui-coder",
        agentProfile: "coding",
        group: "worker",
      }),
    });
  });

  it("treats clear without an operator override as an idempotent no-op", async () => {
    const response = await call("agent.tools.set", { agentId: "scout", clear: true });

    expect(response).toEqual({
      ok: true,
      payload: expect.objectContaining({
        cleared: false,
        unchanged: true,
        resolved: {
          profile: "minimal",
          alsoAllow: ["context_search", "web_search", "web_fetch", "tools_load", "teammate"],
        },
      }),
    });
    expect(state.remove).not.toHaveBeenCalled();
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it("requires explicit confirmation before replacing an agent policy", async () => {
    const response = await call("agent.tools.set", { agentId: "scout", group: "worker" });

    expect(response).toEqual({
      ok: false,
      payload: expect.objectContaining({
        error: "agent_policy_replacement_requires_confirmation",
      }),
    });
    expect(state.set).not.toHaveBeenCalled();
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it("accepts an explicitly confirmed replacement", async () => {
    const response = await call("agent.tools.set", {
      agentId: "scout",
      group: "worker",
      replaceAgentPolicy: true,
    });

    expect(response.ok).toBe(true);
    expect(state.set).toHaveBeenCalledWith({ group: "worker", alsoAllow: [], deny: [], operatorDeny: [] });
    expect(state.mutate).toHaveBeenCalledOnce();
  });

  it("acknowledges a save the file already holds without writing the config", async () => {
    // Control first: the replacement is a real change, so the mutator asks
    // for a write and the entry's tools are replaced. The second, identical
    // save resolves to what the entry now holds, so the same fixture and the
    // same mutator return SKIP_WRITE -- proof of "did not write", not of
    // "could not write".
    const first = await call("agent.tools.set", {
      agentId: "scout",
      group: "worker",
      replaceAgentPolicy: true,
    });
    expect(first.ok).toBe(true);
    expect(state.mutateResults).toEqual([true]);
    const written = JSON.stringify(state.entry.tools);

    const second = await call("agent.tools.set", { agentId: "scout", group: "worker" });

    expect(second.ok).toBe(true);
    expect(state.mutate).toHaveBeenCalledTimes(2);
    expect(state.mutateResults[1]).toBe(SKIP_WRITE);
    expect(JSON.stringify(state.entry.tools)).toBe(written);
    // The answer to the caller is unchanged: the resolution it asked for.
    expect((second.payload as { resolved: unknown }).resolved).toEqual(
      (first.payload as { resolved: unknown }).resolved,
    );
  });
});
