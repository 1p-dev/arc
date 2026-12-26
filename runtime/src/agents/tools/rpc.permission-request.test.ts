/**
 * An approved permission request's tool change (private-repo/1p/plans/exec-approvals/
 * agent-permission-modes.md, section 9) goes through the same store and the
 * same resolution as the Tools tab's save, and is refused whole where the
 * agent cannot take it.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  entry: {} as Record<string, unknown>,
  stored: null as { group: string; alsoAllow: string[]; deny: string[]; operatorDeny?: string[] } | null,
  set: vi.fn(),
}));

vi.mock("./registry/agent-tool-config.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAgentToolConfig: () => state.stored,
  setAgentToolConfig: async (
    _agentId: string,
    next: { group: string; alsoAllow?: string[]; deny?: string[]; operatorDeny?: string[] },
  ) => {
    state.stored = {
      group: next.group,
      alsoAllow: next.alsoAllow ?? [],
      deny: next.deny ?? [],
      ...(next.operatorDeny && next.operatorDeny.length > 0 ? { operatorDeny: next.operatorDeny } : {}),
    };
    state.set(next);
    return state.stored;
  },
}));

vi.mock("../../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  mutateConfigFile: async (mutator: (config: Record<string, unknown>) => unknown) =>
    await mutator({ agents: { list: [state.entry] } }),
}));

const { applyAgentToolRequest } = await import("./rpc.js");

const logger = { info: vi.fn(), warn: vi.fn() };

describe("applying an approved tool request", () => {
  let directory = "";
  const saved = {
    PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
    PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
    PLAYER_ONE_AGENT_FILES: process.env.PLAYER_ONE_AGENT_FILES,
  };

  function writeAgent(entry: Record<string, unknown>) {
    state.entry = entry;
    const dir = path.join(directory, "agents", String(entry.id));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "agent.json"), `${JSON.stringify({ schemaVersion: 1, agent: entry }, null, 2)}\n`);
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "permission-request-tools-"));
    process.env.PLAYER_ONE_STATE_DIR = directory;
    process.env.PLAYER_ONE_CONFIG_PATH = path.join(directory, "1p.json");
    process.env.PLAYER_ONE_AGENT_FILES = "only";
    fs.writeFileSync(process.env.PLAYER_ONE_CONFIG_PATH, "{}\n");
    state.stored = null;
    state.set.mockClear();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it("widens the stored override and keeps what was there", async () => {
    writeAgent({ id: "helper", tools: { profile: "coding" } });
    state.stored = { group: "worker", alsoAllow: ["browser"], deny: ["web_fetch", "exec"] };

    await applyAgentToolRequest("helper", { allow: ["web_fetch"], deny: ["oc_cron"] }, logger);

    expect(state.set).toHaveBeenCalledWith({
      group: "worker",
      alsoAllow: ["browser", "web_fetch"],
      deny: ["exec", "oc_cron"],
      operatorDeny: [],
    });
  });

  it("starts from the agent's group when there is no override yet", async () => {
    writeAgent({ id: "helper", tools: { profile: "coding" } });

    await applyAgentToolRequest("helper", { allow: ["web_fetch"], deny: [] }, logger);

    expect(state.set).toHaveBeenCalledWith({ group: "worker", alsoAllow: ["web_fetch"], deny: [], operatorDeny: [] });
  });

  it("applies a request that names the former coder group to worker, and refuses a name that was never one", async () => {
    // A request made before the roll is approved after it.
    writeAgent({ id: "helper", tools: { profile: "coding" } });

    await applyAgentToolRequest("helper", { group: "coder", allow: ["web_fetch"], deny: [] }, logger);
    expect(state.set).toHaveBeenCalledWith({ group: "worker", alsoAllow: ["web_fetch"], deny: [], operatorDeny: [] });

    state.set.mockClear();
    await expect(applyAgentToolRequest("helper", { group: "wizards", allow: [], deny: [] }, logger)).rejects.toThrow(
      'no tool group "wizards"',
    );
    expect(state.set).not.toHaveBeenCalled();
  });

  it("refuses a sandboxed agent, an unknown one and Engram, writing nothing", async () => {
    writeAgent({ id: "website", sandbox: { mode: "all" }, tools: { allow: ["read"] } });

    await expect(applyAgentToolRequest("website", { allow: ["exec"], deny: [] }, logger)).rejects.toThrow("sandboxed");
    await expect(applyAgentToolRequest("nobody", { allow: ["exec"], deny: [] }, logger)).rejects.toThrow("no agent");
    await expect(applyAgentToolRequest("engram", { allow: ["exec"], deny: [] }, logger)).rejects.toThrow("Engram");
    expect(state.set).not.toHaveBeenCalled();
  });

  it("refuses an agent with a hand-written restricted policy, which the Tools tab owns", async () => {
    writeAgent({ id: "scout", tools: { profile: "minimal", alsoAllow: ["web_search"] } });

    await expect(applyAgentToolRequest("scout", { allow: ["exec"], deny: [] }, logger)).rejects.toThrow("Tools tab");
    expect(state.set).not.toHaveBeenCalled();
  });
});
