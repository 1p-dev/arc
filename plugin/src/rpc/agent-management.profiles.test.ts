/**
 * `agents.profiles` through the plugin harness: the registered handler, a
 * real openclaw.json on disk, the real wire builder. Only the registry and the
 * modules the handler's siblings drag in are faked.
 *
 * This is the test that fails on the handler as it stood before the split:
 * that one bolted `toolsConfig` and `provisionSkills` onto every row with no
 * way to ask for less, so the roster assertion below could not hold.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const tmp = mkdtempSync(join(tmpdir(), "agents-profiles-"));
const configPath = join(tmp, "openclaw.json");

const AGENTS = ["alpha", "beta", "gamma"];

vi.mock("easy/plugin-sdk/easy-paths", () => ({
  getConfigPath: () => configPath,
  getWorkspacesDir: () => tmp,
}));

vi.mock("easy/plugin-sdk/easy-config", () => ({
  composeAgentsIntoConfig: (config: unknown) => config,
  registeredAgentIdsFromConfig: (config: { agents?: { list?: Array<{ id: string }> } } | null) =>
    (config?.agents?.list ?? []).map((a) => a.id),
  mutateConfigFile: vi.fn(),
  SKIP_WRITE: Symbol("skip-config-write"),
}));

// Siblings registered by the same module; not under test here.
vi.mock("../tools/agent-tools-rpc.js", () => ({ registerAgentToolsRpc: () => {} }));
vi.mock("easy/plugin-sdk/easy-domain-events", async (importOriginal) => ({
  // importOriginal plus overrides: the seam carries the whole bus, the
  // publishers and the store, and a factory naming only what this file stubs
  // would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("easy/plugin-sdk/easy-session-index", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexGet: vi.fn(),
  sessionIndexSetKind: vi.fn(),
  seedAuthoritativeSessionTitle: vi.fn(),
}));
vi.mock("easy/plugin-sdk/easy-agents", async (importOriginal) => ({
  // importOriginal plus overrides: the seam now carries the profile surface as
  // well as the persistence helpers, and a factory naming only what this file
  // stubs would blank the rest for every other importer in the graph.
  ...(await importOriginal<Record<string, unknown>>()),
  persistAgentProfile: vi.fn(),
  persistPreloadSkills: vi.fn(),
  getAllAgentProfiles: () =>
    [...AGENTS, "unregistered"].map((id) => ({
      agentId: id,
      name: id.toUpperCase(),
      domain: "general",
      role: "worker",
      capabilities: ["one", "two"],
      strengths: `${id} strengths`,
      antiPatterns: ["none"],
      preloadSkills: [`${id}-preload`],
    })),
  getAgentProfile: vi.fn(),
}));
vi.mock("easy/plugin-sdk/easy-session-files", () => ({
  parseAgentIdFromKey: vi.fn(),
}));
vi.mock("../forge-directive.js", () => ({ forgeActiveSessions: new Map() }));
vi.mock("../flow-editor-directive.js", () => ({ flowEditorSessions: new Map() }));
vi.mock("../forge/create-agent-from-spec.js", () => ({ createAgentFromSpec: vi.fn() }));

type Handler = (ctx: {
  params?: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

async function registerAndCapture(): Promise<Map<string, Handler>> {
  const { registerAgentManagementRpcs } = await import("./agent-management.js");
  const handlers = new Map<string, Handler>();
  const api = {
    registerGatewayMethod: (method: string, handler: Handler) => handlers.set(method, handler),
  };
  registerAgentManagementRpcs(api as never);
  return handlers;
}

async function call(handlers: Map<string, Handler>, method: string, params?: unknown) {
  const handler = handlers.get(method);
  if (!handler) throw new Error(`no handler registered for ${method}`);
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({ params, respond: (ok, data) => { result = { ok, data }; } });
  if (!result) throw new Error(`${method} never responded`);
  return result;
}

beforeAll(() => {
  writeFileSync(
    configPath,
    JSON.stringify({
      tools: { profile: "full", deny: ["sessions_spawn"] },
      agents: {
        list: AGENTS.map((id) => ({
          id,
          skills: [`${id}-skill-1`, `${id}-skill-2`],
          tools: { profile: "coding", alsoAllow: Array.from({ length: 40 }, (_, k) => `tool_${k}`) },
        })),
      },
    }),
  );
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("agents.profiles (through the plugin harness)", () => {
  it("returns the roster by default: registered agents only, roster keys only, no tools config", async () => {
    const handlers = await registerAndCapture();
    const res = await call(handlers, "agents.profiles", {});
    expect(res.ok).toBe(true);
    const profiles = res.data.profiles as Array<Record<string, unknown>>;
    expect(profiles.map((p) => p.agentId)).toEqual(AGENTS);
    expect(res.data).not.toHaveProperty("globalToolsConfig");
    for (const row of profiles) {
      expect(row).toEqual({
        agentId: row.agentId,
        name: String(row.agentId).toUpperCase(),
        domain: "general",
        role: "worker",
        strengths: `${row.agentId} strengths`,
      });
    }
  });

  it("treats a missing params object like the roster request", async () => {
    const handlers = await registerAndCapture();
    const res = await call(handlers, "agents.profiles", undefined);
    expect(res.ok).toBe(true);
    const profiles = res.data.profiles as Array<Record<string, unknown>>;
    expect(profiles).toHaveLength(AGENTS.length);
    expect(profiles[0]).not.toHaveProperty("toolsConfig");
  });

  it("detail: true ships the full card with provision skills, tools config and the global tools config", async () => {
    const handlers = await registerAndCapture();
    const res = await call(handlers, "agents.profiles", { detail: true });
    expect(res.ok).toBe(true);
    expect(res.data.globalToolsConfig).toEqual({
      profile: "full",
      allow: undefined,
      alsoAllow: undefined,
      deny: ["sessions_spawn"],
    });
    const profiles = res.data.profiles as Array<Record<string, unknown>>;
    expect(profiles.map((p) => p.agentId)).toEqual(AGENTS);
    for (const row of profiles) {
      expect(row.provisionSkills).toEqual([`${row.agentId}-skill-1`, `${row.agentId}-skill-2`]);
      expect(row.toolsConfig).toMatchObject({ profile: "coding" });
      expect((row.toolsConfig as { alsoAllow: string[] }).alsoAllow).toHaveLength(40);
      expect(row.capabilities).toEqual(["one", "two"]);
      expect(row.preloadSkills).toEqual([`${row.agentId}-preload`]);
    }
  });
});
