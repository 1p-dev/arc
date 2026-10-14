import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #658: after a tool rename the old name survives in per-agent policy lists on
 * every agent that had it, and the only removal was the Tools panel, one agent
 * at a time. These pin the operator pair that replaces that: a preview naming
 * every agent and list carrying the name, and an apply that takes it out
 * through the writers that already own each store.
 *
 * The fixture keeps both stores honest -- plugin-state's operator override and
 * 1p.json's resolved config -- because a purge that misses either is
 * undone by the next provisioning sweep.
 */

type StoredEntry = { group: string; alsoAllow: string[]; deny: string[] };

const state = vi.hoisted(() => ({
  stored: {} as Record<string, StoredEntry>,
  failSetFor: new Set<string>(),
  setCalls: [] as Array<{ agentId: string; next: unknown }>,
  mutateLabels: [] as Array<string | undefined>,
  info: [] as string[],
  warn: [] as string[],
}));

vi.mock("../../runtime/src/agents/tools/registry/agent-tool-config.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getAgentToolConfig: (agentId: string) => state.stored[agentId] ?? null,
    getAllAgentToolConfigs: () => ({ ...state.stored }),
    setAgentToolConfig: async (agentId: string, next: StoredEntry) => {
      if (state.failSetFor.has(agentId)) {
        throw new Error(`plugin-state is read-only for ${agentId}`);
      }
      state.setCalls.push({ agentId, next });
      state.stored[agentId] = {
        group: next.group,
        alsoAllow: [...(next.alsoAllow ?? [])],
        deny: [...(next.deny ?? [])],
      };
      return state.stored[agentId];
    },
    deleteAgentToolConfig: async (agentId: string) => {
      delete state.stored[agentId];
    },
  };
});

// The transaction is doubled at the file, not in memory: the scan reads
// 1p.json from disk, so an in-memory double would let the apply and the
// preview disagree about what was written.
vi.mock("../../runtime/src/config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const skip = actual.SKIP_WRITE;
  return {
    ...actual,
    mutateConfigFile: async (
      mutator: (config: Record<string, unknown>) => unknown,
      opts?: { label?: string },
    ) => {
      state.mutateLabels.push(opts?.label);
      const configPath = process.env.PLAYER_ONE_CONFIG_PATH as string;
      const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
      const verdict = await mutator(config);
      if (verdict !== skip) {
        fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
      }
      return verdict;
    },
  };
});

import { registerAgentToolsRpc } from "../../runtime/src/agents/tools/rpc.js";

type Handler = (ctx: {
  params: Record<string, unknown>;
  respond: (ok: boolean, payload?: unknown) => void;
}) => Promise<void> | void;

/** A name no group template and no tool registration carries. */
const STALE = "zz_stale_tool";

describe("agent.tools.staleName.* (#658)", () => {
  let directory = "";
  let configPath = "";
  const previousEnv: Record<string, string | undefined> = {};
  let handlers: Map<string, Handler>;

  function writeConfig(agents: Array<Record<string, unknown>>) {
    fs.writeFileSync(configPath, `${JSON.stringify({ agents: { list: agents } }, null, 2)}\n`);
  }

  function readAgent(agentId: string): Record<string, any> {
    const config = JSON.parse(fs.readFileSync(configPath, "utf-8"));
    return config.agents.list.find((a: any) => a.id === agentId);
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "agent-tools-stale-"));
    configPath = path.join(directory, "1p.json");
    for (const key of ["PLAYER_ONE_STATE_DIR", "PLAYER_ONE_CONFIG_PATH", "PLAYER_ONE_AGENT_FILES"]) {
      previousEnv[key] = process.env[key];
    }
    process.env.PLAYER_ONE_STATE_DIR = directory;
    process.env.PLAYER_ONE_CONFIG_PATH = configPath;
    delete process.env.PLAYER_ONE_AGENT_FILES;

    state.stored = {};
    state.failSetFor = new Set();
    state.setCalls = [];
    state.mutateLabels = [];
    state.info = [];
    state.warn = [];

    handlers = new Map();
    registerAgentToolsRpc({
      registerGatewayMethod: (name, handler) => handlers.set(name, handler),
      logger: {
        info: (msg: string) => state.info.push(msg),
        warn: (msg: string) => state.warn.push(msg),
      },
    });
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(directory, { recursive: true, force: true });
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

  // ── preview ────────────────────────────────────────────────────────

  it("names every agent and every list carrying the name, in both stores", async () => {
    writeConfig([
      { id: "alpha", tools: { profile: "coding", alsoAllow: ["web_search", STALE] } },
      { id: "beta", tools: { profile: "minimal", allow: ["read", STALE], deny: [STALE] } },
      { id: "gamma", tools: { profile: "coding", alsoAllow: ["web_search"] } },
    ]);
    state.stored.alpha = { group: "worker", alsoAllow: [STALE], deny: [] };
    state.stored.gamma = { group: "worker", alsoAllow: [], deny: [] };

    const response = await call("agent.tools.staleName.preview", { name: STALE });

    expect(response.ok).toBe(true);
    expect(response.payload.name).toBe(STALE);
    expect(response.payload.agentCount).toBe(2);
    expect(response.payload.occurrenceCount).toBe(4);
    expect(response.payload.agents.map((a: any) => a.agentId)).toEqual(["alpha", "beta"]);
    expect(response.payload.agents[0]).toMatchObject({
      agentId: "alpha",
      policySource: "operator-override",
      group: "worker",
      occurrences: [
        { store: "override", list: "alsoAllow" },
        { store: "config", list: "alsoAllow" },
      ],
      restoredByResolution: false,
    });
    expect(response.payload.agents[1]).toMatchObject({
      agentId: "beta",
      policySource: "agent-config",
      group: null,
      occurrences: [
        { store: "config", list: "allow" },
        { store: "config", list: "deny" },
      ],
    });
  });

  it("finds the name in the sandbox lists too", async () => {
    writeConfig([
      {
        id: "kiosk",
        sandbox: { enabled: true },
        tools: { allow: ["read"], sandbox: { tools: { allow: ["read", STALE], deny: [STALE] } } },
      },
    ]);

    const response = await call("agent.tools.staleName.preview", { name: STALE });

    expect(response.payload.agents[0].occurrences).toEqual([
      { store: "config", list: "sandbox.allow" },
      { store: "config", list: "sandbox.deny" },
    ]);
  });

  it("reports no agents for a name nothing carries", async () => {
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["web_search"] } }]);

    const response = await call("agent.tools.staleName.preview", { name: STALE });

    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({ agentCount: 0, occurrenceCount: 0, agents: [] });
  });

  it("calls a live tool registered, a renamed one an alias, and anything else unknown", async () => {
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["read", "host_site", STALE] } }]);

    expect((await call("agent.tools.staleName.preview", { name: "read" })).payload).toMatchObject({
      classification: "registered",
    });
    expect((await call("agent.tools.staleName.preview", { name: "host_site" })).payload).toMatchObject({
      classification: "alias",
      aliasOf: "hosting",
    });
    expect((await call("agent.tools.staleName.preview", { name: STALE })).payload).toMatchObject({
      classification: "unknown",
    });
    expect((await call("agent.tools.staleName.preview", { name: STALE })).payload.aliasOf).toBeUndefined();
  });

  it("reports an override that outlived its agent entry", async () => {
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["web_search"] } }]);
    state.stored.ghost = { group: "worker", alsoAllow: [STALE], deny: [] };

    const response = await call("agent.tools.staleName.preview", { name: STALE });

    expect(response.payload.agents).toHaveLength(1);
    expect(response.payload.agents[0]).toMatchObject({
      agentId: "ghost",
      occurrences: [{ store: "override", list: "alsoAllow" }],
    });
  });

  it("marks a name the shipped group template emits as one a removal cannot hold", async () => {
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["hosting", "web_search"] } }]);
    state.stored.alpha = { group: "worker", alsoAllow: [], deny: [] };

    const response = await call("agent.tools.staleName.preview", { name: "hosting" });

    expect(response.payload.agents[0]).toMatchObject({
      agentId: "alpha",
      restoredByResolution: true,
      restoredFrom: "group-template",
    });
    expect(response.payload.removableCount).toBe(0);
  });

  it("treats the retired host_site name as removable, because no template emits it any more", async () => {
    // The reported case. `TOOLS_ANY_ACTIVE` used to list `host_site` beside
    // `hosting` "so nothing regresses if an old build registers it", which put
    // a name matching no tool into every active agent's resolved policy on
    // every sweep. With that gone the entry is ordinary leftover state, and
    // this action can clear it for good.
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["hosting", "host_site"] } }]);
    state.stored.alpha = { group: "worker", alsoAllow: [], deny: [] };

    const response = await call("agent.tools.staleName.preview", { name: "host_site" });

    expect(response.payload.agents[0]).toMatchObject({
      agentId: "alpha",
      restoredByResolution: false,
    });
    expect(response.payload.removableCount).toBe(1);
  });

  it("refuses a request with no name", async () => {
    writeConfig([{ id: "alpha", tools: {} }]);
    expect(await call("agent.tools.staleName.preview", {})).toEqual({
      ok: false,
      payload: { error: "missing_tool_name" },
    });
    expect(await call("agent.tools.staleName.preview", { name: "   " })).toEqual({
      ok: false,
      payload: { error: "missing_tool_name" },
    });
  });

  // ── remove ─────────────────────────────────────────────────────────

  it("removes only that name and leaves every other entry byte-identical", async () => {
    writeConfig([
      { id: "alpha", tools: { profile: "minimal", alsoAllow: ["web_search", STALE, "read"] } },
      { id: "beta", tools: { profile: "minimal", alsoAllow: ["web_search"] } },
    ]);
    const untouchedBefore = JSON.stringify(readAgent("beta"));

    const response = await call("agent.tools.staleName.remove", { name: STALE });

    expect(response.ok).toBe(true);
    expect(response.payload.removed).toEqual([
      { agentId: "alpha", occurrences: [{ store: "config", list: "alsoAllow" }] },
    ]);
    expect(response.payload.skipped).toEqual([]);
    expect(response.payload.failed).toEqual([]);
    expect(readAgent("alpha").tools).toEqual({ profile: "minimal", alsoAllow: ["web_search", "read"] });
    expect(JSON.stringify(readAgent("beta"))).toBe(untouchedBefore);
  });

  it("purges the operator override too, so the next sweep cannot restore the name", async () => {
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["web_search", STALE] } }]);
    state.stored.alpha = { group: "worker", alsoAllow: [STALE, "web_search"], deny: [STALE] };

    const response = await call("agent.tools.staleName.remove", { name: STALE });

    expect(response.ok).toBe(true);
    expect(state.setCalls).toEqual([
      { agentId: "alpha", next: { group: "worker", alsoAllow: ["web_search"], deny: [] } },
    ]);
    expect(state.stored.alpha.alsoAllow).not.toContain(STALE);
    expect(JSON.stringify(readAgent("alpha").tools)).not.toContain(STALE);

    // The control: a second preview finds nothing left in either store.
    const after = await call("agent.tools.staleName.preview", { name: STALE });
    expect(after.payload.agentCount).toBe(0);
  });

  it("removes the name without re-resolving an agent whose policy has drifted", async () => {
    // An operator clearing one dead name across fourteen agents must not be
    // handed fourteen silent policy changes: the resolved config keeps every
    // entry it had, including the ones its group template no longer emits.
    writeConfig([{ id: "alpha", tools: { profile: "minimal", alsoAllow: ["a_legacy_grant", STALE] } }]);
    state.stored.alpha = { group: "worker", alsoAllow: [STALE], deny: [] };

    await call("agent.tools.staleName.remove", { name: STALE });

    expect(readAgent("alpha").tools).toEqual({ profile: "minimal", alsoAllow: ["a_legacy_grant"] });
    expect(state.mutateLabels).toEqual(["agent-tools-stale-name-remove"]);
  });

  it("keeps going when one agent cannot be written, and reports it", async () => {
    writeConfig([
      { id: "alpha", tools: { profile: "minimal", alsoAllow: [STALE, "read"] } },
      { id: "broken", tools: { profile: "minimal", alsoAllow: [STALE, "read"] } },
      { id: "gamma", tools: { profile: "minimal", alsoAllow: [STALE, "read"] } },
    ]);
    state.stored.broken = { group: "worker", alsoAllow: [STALE], deny: [] };
    state.failSetFor.add("broken");

    const response = await call("agent.tools.staleName.remove", { name: STALE });

    expect(response.ok).toBe(true);
    expect(response.payload.removed.map((r: any) => r.agentId)).toEqual(["alpha", "gamma"]);
    expect(response.payload.failed).toEqual([
      { agentId: "broken", message: "plugin-state is read-only for broken" },
    ]);
    expect(readAgent("alpha").tools.alsoAllow).toEqual(["read"]);
    expect(readAgent("gamma").tools.alsoAllow).toEqual(["read"]);
    // The failure is the control: that agent's config is untouched.
    expect(readAgent("broken").tools.alsoAllow).toEqual([STALE, "read"]);
    expect(state.warn.some((line) => line.includes("broken") && line.includes("read-only"))).toBe(true);
  });

  it("writes one audit line per agent naming the store and list", async () => {
    writeConfig([
      { id: "alpha", tools: { profile: "minimal", alsoAllow: [STALE] } },
      { id: "beta", tools: { profile: "minimal", allow: ["read", STALE] } },
    ]);

    await call("agent.tools.staleName.remove", { name: STALE });

    const audit = state.info.filter((line) => line.startsWith("agent.tools.staleName.remove:"));
    expect(audit).toHaveLength(2);
    expect(audit[0]).toContain("alpha");
    expect(audit[0]).toContain(`removed "${STALE}" from config.alsoAllow`);
    expect(audit[1]).toContain("beta");
    expect(audit[1]).toContain(`removed "${STALE}" from config.allow`);
  });

  it("skips a name the resolution would restore rather than writing a change the sweep reverts", async () => {
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["hosting", "web_search"] } }]);
    state.stored.alpha = { group: "worker", alsoAllow: [], deny: [] };
    const before = JSON.stringify(readAgent("alpha"));

    const response = await call("agent.tools.staleName.remove", { name: "hosting" });

    expect(response.payload.removed).toEqual([]);
    expect(response.payload.skipped).toEqual([
      { agentId: "alpha", reason: "group-template", group: "worker" },
    ]);
    expect(JSON.stringify(readAgent("alpha"))).toBe(before);
    expect(state.setCalls).toEqual([]);
    // Control: the same fixture, the same agent, IS written for a name the
    // template does not emit -- so "nothing was written" is a decision here,
    // not an inability to write.
    writeConfig([{ id: "alpha", tools: { profile: "coding", alsoAllow: ["hosting", STALE] } }]);
    await call("agent.tools.staleName.remove", { name: STALE });
    expect(readAgent("alpha").tools.alsoAllow).toEqual(["hosting"]);
  });

  it("never touches the Engram system agent", async () => {
    writeConfig([{ id: "engram", tools: { profile: "minimal", alsoAllow: [STALE] } }]);
    const before = JSON.stringify(readAgent("engram"));

    const response = await call("agent.tools.staleName.remove", { name: STALE });

    expect(response.payload.skipped).toEqual([{ agentId: "engram", reason: "protected_system_agent" }]);
    expect(response.payload.removed).toEqual([]);
    expect(JSON.stringify(readAgent("engram"))).toBe(before);
  });

  it("removes from only the agents the caller named", async () => {
    writeConfig([
      { id: "alpha", tools: { profile: "minimal", alsoAllow: [STALE] } },
      { id: "beta", tools: { profile: "minimal", alsoAllow: [STALE] } },
    ]);

    const response = await call("agent.tools.staleName.remove", { name: STALE, agentIds: ["beta"] });

    expect(response.payload.matched).toBe(1);
    expect(response.payload.removed.map((r: any) => r.agentId)).toEqual(["beta"]);
    expect(readAgent("alpha").tools.alsoAllow).toEqual([STALE]);
    expect(readAgent("beta").tools.alsoAllow).toBeUndefined();
  });

  it("refuses a remove with no name and an empty agent list", async () => {
    writeConfig([{ id: "alpha", tools: { alsoAllow: [STALE] } }]);
    expect(await call("agent.tools.staleName.remove", {})).toEqual({
      ok: false,
      payload: { error: "missing_tool_name" },
    });
    expect(await call("agent.tools.staleName.remove", { name: STALE, agentIds: [] })).toEqual({
      ok: false,
      payload: { error: "empty_agent_ids" },
    });
    expect(readAgent("alpha").tools.alsoAllow).toEqual([STALE]);
  });
});
