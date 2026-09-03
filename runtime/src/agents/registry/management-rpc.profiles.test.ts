import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
/**
 * `agents.profiles` through the plugin harness: the registered handler, a
 * real openclaw.json on disk, the real wire builder. Only the registry and the
 * modules the handler's siblings drag in are faked.
 *
 * This is the test that fails on the handler as it stood before the split:
 * that one bolted `toolsConfig` and `provisionSkills` onto every row with no
 * way to ask for less, so the roster assertion below could not hold.
 */
import { textFromUnknown } from "../../shared/unknown-text.js";

const tmp = mkdtempSync(join(tmpdir(), "agents-profiles-"));
const configPath = join(tmp, "openclaw.json");

const AGENTS = ["alpha", "beta", "gamma"];

// EVERY double follows the code. The module moved into the runtime and now
// imports these modules directly, so a double left on the seam it no longer
// uses is inert: the stub is never the thing the handler calls.
vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveEasyConfigPath: () => configPath,
  resolveEasyWorkspacesDir: () => tmp,
}));

vi.mock("../../config/mutate.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  composeAgentsIntoConfig: (config: unknown) => config,
  mutateConfigFile: vi.fn(),
}));

// `registeredAgentIdsFromConfig` was a seam-local helper; the moved module
// keeps its own copy over `listAgentIds`, so the double goes there.
vi.mock("../agent-scope.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listAgentIds: (config: { agents?: { list?: Array<{ id: string }> } } | null) =>
    (config?.agents?.list ?? []).map((a) => a.id),
}));

// Siblings registered by the same module; not under test here.
vi.mock("../tools/rpc.js", () => ({ registerAgentToolsRpc: () => {} }));
vi.mock("../../infra/domain-events/publishers.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  emitSessionIndexUpdated: vi.fn(),
}));
vi.mock("../../chat-catalog/session-index.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sessionIndexGet: vi.fn(),
  sessionIndexSetKind: vi.fn(),
}));
vi.mock("../../sessions/session-title-authority.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  seedAuthoritativeSessionTitle: vi.fn(),
}));
vi.mock("./profiles.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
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
vi.mock("../agent-registry.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  writeAgentProfile: vi.fn(),
  clearAgentProfileCache: vi.fn(),
}));
vi.mock("./preload-skills.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  persistPreloadSkills: vi.fn(),
}));
vi.mock("../../sessions/session-files.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  parseAgentIdFromKey: vi.fn(),
}));
vi.mock("../session-directives/forge.js", () => ({ forgeActiveSessions: new Map() }));
vi.mock("../session-directives/flow-editor.js", () => ({ flowEditorSessions: new Map() }));

type Handler = (ctx: {
  params?: unknown;
  respond: (ok: boolean, data: Record<string, unknown>) => void;
}) => Promise<void> | void;

async function registerAndCapture(): Promise<Map<string, Handler>> {
  const { buildAgentManagementHandlers } = await import("./management-rpc.js");
  const overrides = {
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    // Injected so this suite never runs the real creation pipeline.
    createAgentFromSpec: vi.fn(),
  };
  return new Map(Object.entries(buildAgentManagementHandlers(overrides as never))) as Map<string, Handler>;
}

async function call(handlers: Map<string, Handler>, method: string, params?: unknown) {
  const handler = handlers.get(method);
  if (!handler) {
    throw new Error(`no handler registered for ${method}`);
  }
  let result: { ok: boolean; data: Record<string, unknown> } | undefined;
  await handler({
    params,
    respond: (ok, data) => {
      result = { ok, data };
    },
  });
  if (!result) {
    throw new Error(`${method} never responded`);
  }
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
        strengths: `${textFromUnknown(row.agentId)} strengths`,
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
      expect(row.provisionSkills).toEqual([
        `${textFromUnknown(row.agentId)}-skill-1`,
        `${textFromUnknown(row.agentId)}-skill-2`,
      ]);
      expect(row.toolsConfig).toMatchObject({ profile: "coding" });
      expect((row.toolsConfig as { alsoAllow: string[] }).alsoAllow).toHaveLength(40);
      expect(row.capabilities).toEqual(["one", "two"]);
      expect(row.preloadSkills).toEqual([`${textFromUnknown(row.agentId)}-preload`]);
    }
  });
});
