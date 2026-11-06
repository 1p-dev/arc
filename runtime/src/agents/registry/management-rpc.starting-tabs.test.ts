import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
/**
 * A chat started from a page shows what it was started for as a tab beside
 * the chat (private-repo/1p/plans/panels/ ruling 27): `forge.session.activate` opens the
 * gallery and `flowEditor.session.activate` the flow, after making the chat's
 * catalogue row, and only while the chat has no messages, so a closed tab
 * stays closed.
 */

const tmp = mkdtempSync(join(tmpdir(), "agents-starting-tabs-"));
const configPath = join(tmp, "1p.json");
const AGENTS: string[] = [];
const index = vi.hoisted(() => ({ get: vi.fn(), ensureRow: vi.fn() }));
const panelsOpen = vi.hoisted(() => vi.fn(async () => ({ ok: true })));
const panelsTabs = vi.hoisted(() => ({ tabs: [] as Array<{ kind: string; source: { path?: string } }> }));

// EVERY double follows the code. The module moved into the runtime and now
// imports these modules directly, so a double left on the seam it no longer
// uses is inert: the stub is never the thing the handler calls.
vi.mock("../../canon/paths.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolvePlayerOneConfigPath: () => configPath,
  resolvePlayerOneWorkspacesDir: () => tmp,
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
  sessionIndexGet: index.get,
  sessionIndexSetKind: vi.fn(),
  sessionIndexEnsureRow: index.ensureRow,
}));
vi.mock("../../panels/service.js", () => ({
  getPanelsService: () => ({ open: panelsOpen, get: () => ({ exists: true, state: { tabs: panelsTabs.tabs } }) }),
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

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  index.get.mockReset();
  index.ensureRow.mockReset();
  panelsOpen.mockClear();
  panelsTabs.tabs = [];
});

describe("the tab a chat started from a page opens with", () => {
  it("is the Forge gallery for a new forge chat, opened as the person's, after its row is made", async () => {
    index.get.mockReturnValue(null);
    const handlers = await registerAndCapture();
    const res = await call(handlers, "forge.session.activate", { sessionKey: "agent:main:forge-1" });
    expect(res.ok).toBe(true);
    expect(index.ensureRow).toHaveBeenCalledWith("agent:main:forge-1");
    expect(panelsOpen).toHaveBeenCalledWith({
      sessionKey: "agent:main:forge-1",
      kind: "forge",
      title: "Agent templates",
      source: {},
      opener: { actor: "operator" },
    });
    expect(index.ensureRow.mock.invocationCallOrder[0]).toBeLessThan(panelsOpen.mock.invocationCallOrder[0]);
  });

  it("is not reopened for a forge chat that already has messages", async () => {
    index.get.mockReturnValue({ messageCount: 4, title: "My agent" });
    const handlers = await registerAndCapture();
    await call(handlers, "forge.session.activate", { sessionKey: "agent:main:forge-2" });
    expect(panelsOpen).not.toHaveBeenCalled();
  });

  it("is the flow for a new flow-editor chat", async () => {
    index.get.mockReturnValue(null);
    const handlers = await registerAndCapture();
    const res = await call(handlers, "flowEditor.session.activate", {
      sessionKey: "agent:main:flow-1",
      workspaceId: "ws-1",
      flowPath: "flows/invoice/FLOW.md",
      flowName: "Invoice",
    });
    expect(res.ok).toBe(true);
    expect(panelsOpen).toHaveBeenCalledWith({
      sessionKey: "agent:main:flow-1",
      kind: "flow",
      title: "Invoice",
      source: { workspaceId: "ws-1", path: "flows/invoice/FLOW.md" },
      opener: { actor: "operator" },
    });
  });

  it("is not opened again when the chat already shows it, so the tab in front stays in front", async () => {
    index.get.mockReturnValue(null);
    panelsTabs.tabs = [{ kind: "forge", source: {} }];
    const handlers = await registerAndCapture();
    await call(handlers, "forge.session.activate", { sessionKey: "agent:main:forge-4" });
    expect(panelsOpen).not.toHaveBeenCalled();
  });

  it("does not hold up the chat when the tab is refused", async () => {
    index.get.mockReturnValue(null);
    panelsOpen.mockResolvedValueOnce({ ok: false, code: "not_found", message: "gone" } as never);
    const handlers = await registerAndCapture();
    const res = await call(handlers, "forge.session.activate", { sessionKey: "agent:main:forge-3" });
    expect(res.ok).toBe(true);
  });
});
