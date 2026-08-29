import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  entry: {} as Record<string, any>,
  mutations: 0,
}));

vi.mock("easy/plugin-sdk/easy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("easy/plugin-sdk/easy-config")>();
  return {
    ...actual,
    mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) => {
      state.mutations += 1;
      return await mutator({ agents: { list: [state.entry] } });
    },
  };
});

import { resolveTools, sameResolvedConfig } from "easy/plugin-sdk/tool-policy";
import { getAgentToolConfig, loadToolConfigCache } from "easy/plugin-sdk/easy-tool-registry";
import { isRetainedAgentToolPolicy, resolveAgentTools } from "../../plugin/src/agent-provision.js";
import { registerAgentToolsRpc } from "../../plugin/src/tools/agent-tools-rpc.js";

/**
 * Chunk 07 stage two characterisation of the verify-10 finding (2026-08-29):
 * an agent that carries BOTH a stored operator override (plugin-state.json)
 * and a hand-authored `profile: "minimal"` policy in its registration file.
 * Today the two inputs are reconciled differently by each path, and this
 * suite pins that as it is; the decision on one owner is written in the
 * chunk LOG and stopped for the coordinator, because either answer changes
 * what an agent on mai sees (its RPC report or its boot rewrite).
 *
 *  - the boot sweep asks `isRetainedAgentToolPolicy` WITHOUT the store, so
 *    the file's minimal shape survives boot;
 *  - `agent.tools.get` reports the STORED group's resolution as soon as a
 *    stored entry exists (the file's shape is ignored);
 *  - any `agent.tools.set`, a no-op included, reconciles the file to the
 *    stored resolution;
 *  - `clear` deletes the store and reconciles from the role default, which
 *    does not restore the file's shape either.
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
  previousStateDir = process.env.OPENCLAW_STATE_DIR;
  previousConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  previousAgentFiles = process.env.OPENCLAW_AGENT_FILES;
  process.env.OPENCLAW_STATE_DIR = directory;
  process.env.OPENCLAW_CONFIG_PATH = path.join(directory, "openclaw.json");
  process.env.OPENCLAW_AGENT_FILES = "only";
  fs.writeFileSync(process.env.OPENCLAW_CONFIG_PATH, "{}\n");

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
      toolConfigVersion: 13,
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
  if (previousStateDir === undefined) delete process.env.OPENCLAW_STATE_DIR;
  else process.env.OPENCLAW_STATE_DIR = previousStateDir;
  if (previousConfigPath === undefined) delete process.env.OPENCLAW_CONFIG_PATH;
  else process.env.OPENCLAW_CONFIG_PATH = previousConfigPath;
  if (previousAgentFiles === undefined) delete process.env.OPENCLAW_AGENT_FILES;
  else process.env.OPENCLAW_AGENT_FILES = previousAgentFiles;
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
