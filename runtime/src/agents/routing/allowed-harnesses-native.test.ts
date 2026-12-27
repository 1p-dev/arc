import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { resolveCronModelSelection } from "../../cron/isolated-agent/model-selection.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import { openHarnessAgentChat } from "../agent-harness/open-chat.js";
import { resolveSessionStartTarget } from "../agent-harness/session-target-decision.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import { createTeammateTool } from "../tools/teammate-tool.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool, writeAgentPool } from "./pools-store.js";
import { autoProvidersInRoutingOrder, flushRouterCaches, resolveRoute } from "./router.js";
import { closeRoutingStore, openRoutingStoreHandle, setRoutingDbPathForTests, writeRoutingTable } from "./store.js";

// This copy does not carry the sign-in add-on a plan account of this provider needs: answer as an install with it.
vi.mock("../../canon/provider-extension-installed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../canon/provider-extension-installed.js")>()),
  isProviderExtensionInstalled: () => true,
  providerExtensionInstalledState: () => "installed" as const,
}));

const fixture = vi.hoisted(() => ({
  store: {
    version: 1,
    profiles: {
      "anthropic:work": {
        type: "oauth",
        provider: "anthropic",
        access: "tok-a",
        refresh: "ref-a",
        expires: Date.now() + 3_600_000,
      },
    },
  } as unknown as AuthProfileStore,
}));

vi.mock("../auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => fixture.store,
  loadAuthProfileStore: () => fixture.store,
}));

vi.mock("../auth-profiles/extension-ready.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/extension-ready.js")>()),
  isCredentialExtensionInstalled: () => true,
  isProviderExtensionAvailableForRouter: () => true,
}));

vi.mock("../auth-profiles/routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth-profiles/routability.js")>()),
  servedKindsOfStoredProfile: () => ["chat"],
}));

let scratch = "";
let savedHome: string | undefined;
let savedStateDir: string | undefined;

function writeRawAllowedHarnesses(poolId: string, rawJson: string | null): void {
  const handle = openRoutingStoreHandle();
  if (!handle) {
    throw new Error("routing store unavailable");
  }
  handle.db.prepare("UPDATE account_pools SET allowed_harnesses_json = ? WHERE id = ?").run(rawJson, poolId);
  handle.bump();
  flushRouterCaches();
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "allowed-harnesses-native-"));
  savedHome = process.env.PLAYER_ONE_HOME;
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_HOME = path.join(scratch, "home");
  process.env.PLAYER_ONE_STATE_DIR = path.join(scratch, "state");
  fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });
  setPlayerOneDbPathForTests(path.join(scratch, "state", "1p.db"));
  setRoutingDbPathForTests(path.join(scratch, "state", "routing.db"));
  flushRouterCaches();
  writeRoutingTable({
    default: { models: ["anthropic/claude-sonnet-4-6"] },
    rules: [],
  });
  writeAccountPool({
    id: DEFAULT_ACCOUNT_POOL_ID,
    name: "Default Pool",
    isDefault: true,
    accountOrder: ["anthropic:work"],
    strategy: { kind: "inherit" },
  });
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
  flushRouterCaches();
  if (savedHome === undefined) {
    delete process.env.PLAYER_ONE_HOME;
  } else {
    process.env.PLAYER_ONE_HOME = savedHome;
  }
  if (savedStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  }
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe("pool allowedHarnesses enforced on native Arc routing", () => {
  it("refuses native Arc resolveRoute when pool restricts allowedHarnesses to claude, while allowing harness:claude scope", () => {
    writeAccountPool({
      id: "claude-only",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    const nativeRoute = resolveRoute({
      cfg: {},
      context: { poolId: "claude-only", sessionPoolAssignedBy: "operator" },
    });
    expect(nativeRoute.source).toBe("none");
    if (nativeRoute.source === "none") {
      expect(nativeRoute.poolRefused).toBe(true);
      expect(nativeRoute.reason).toContain(
        'Account pool "Claude Only" does not allow Arc (it allows Claude Code). ' +
          "Update the pool's Allowed harnesses setting or choose another pool.",
      );
    }

    const claudeRoute = resolveRoute({
      cfg: {},
      context: { poolId: "claude-only", sessionPoolAssignedBy: "operator", scope: "harness:claude" },
    });
    expect(claudeRoute.source).not.toBe("none");
    expect(claudeRoute.primary?.provider).toBe("anthropic");
  });

  it("fails closed on empty, unknown, or unreadable allowedHarnesses JSON for native Arc (never treated as all)", () => {
    writeAccountPool({
      id: "broken-pool",
      name: "Broken Pool",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
    });

    for (const raw of ["[]", '["unknown-harness"]', "{bad-json"]) {
      writeRawAllowedHarnesses("broken-pool", raw);
      const route = resolveRoute({
        cfg: {},
        context: { poolId: "broken-pool", sessionPoolAssignedBy: "operator" },
      });
      expect(route.source).toBe("none");
      if (route.source === "none") {
        expect(route.poolRefused).toBe(true);
        expect(route.reason).toMatch(/invalid allowed harnesses/i);
      }
    }
  });

  it("returns empty auto providers when the active pool disallows Arc or has invalid allowedHarnesses", () => {
    writeAccountPool({
      id: "claude-only",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    const order = autoProvidersInRoutingOrder(
      {},
      { resolvedPool: { poolId: "claude-only", source: "session_explicit" } },
    );
    expect(order.providers).toEqual([]);
    expect(order.routable({ provider: "anthropic", model: "claude-sonnet-4-6" })).toBe(false);

    writeRawAllowedHarnesses("claude-only", "[]");
    const brokenOrder = autoProvidersInRoutingOrder(
      {},
      { resolvedPool: { poolId: "claude-only", source: "session_explicit" } },
    );
    expect(brokenOrder.providers).toEqual([]);
    expect(brokenOrder.routable({ provider: "anthropic", model: "claude-sonnet-4-6" })).toBe(false);
  });
});

describe("pool allowedHarnesses enforced on ordinary start, existing native chat, teammate native start, and cron", () => {
  it("refuses ordinary agent start in resolveSessionStartTarget when pool disallows Arc or is empty/invalid", async () => {
    writeAccountPool({
      id: "claude-only",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    writeAgentPool("scout", "claude-only");

    const restricted = await resolveSessionStartTarget({
      agentId: "scout",
      cfg: {},
      store: fixture.store,
    });
    expect(restricted).toMatchObject({
      kind: "refused",
      code: "pool_harness_not_allowed",
    });

    writeRawAllowedHarnesses("claude-only", "[]");
    const empty = await resolveSessionStartTarget({
      agentId: "scout",
      cfg: {},
      store: fixture.store,
    });
    expect(empty).toMatchObject({
      kind: "refused",
      code: "pool_allowed_harnesses_invalid",
    });
  });

  it("refuses resuming an existing native chat or non-person first message in openHarnessAgentChat when pool disallows Arc", async () => {
    writeAccountPool({
      id: "claude-only",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    const project = createProject({
      name: "Claude Project",
      defaultPoolId: "claude-only",
      allowedPools: ["claude-only"],
    });
    const key = "agent:scout:main";
    setSessionProjectId(key, project.id);
    const existingEntry: SessionEntry = {
      sessionId: "sess-existing-native",
      updatedAt: Date.now(),
    };

    const resumeRes = await openHarnessAgentChat(
      {
        cfg: {} as PlayerOneConfig,
        sessionKey: key,
        readEntry: () => existingEntry,
        byPerson: true,
      },
      { initialize: vi.fn(async () => {}), store: fixture.store },
    );
    expect(resumeRes).toMatchObject({
      kind: "refused",
      message: expect.stringMatching(/does not allow Arc/i),
    });

    writeRawAllowedHarnesses("claude-only", "{corrupt");
    const nonPersonRes = await openHarnessAgentChat(
      {
        cfg: {} as PlayerOneConfig,
        sessionKey: key,
        readEntry: () => undefined,
        byPerson: false,
      },
      { initialize: vi.fn(async () => {}), store: fixture.store },
    );
    expect(nonPersonRes).toMatchObject({
      kind: "refused",
      message: expect.stringMatching(/invalid allowed harnesses/i),
    });
  });

  it("refuses teammate native start when the project pool disallows Arc or has empty allowedHarnesses", async () => {
    writeAccountPool({
      id: "claude-only",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    const project = createProject({
      name: "Claude Project",
      defaultPoolId: "claude-only",
      allowedPools: ["claude-only"],
    });
    const tool = createTeammateTool({
      agentSessionKey: "agent:lead:main",
      config: {
        agents: {
          list: [{ id: "lead" }, { id: "scout" }],
        },
        tools: {
          agentToAgent: { enabled: true },
        },
      } as PlayerOneConfig,
    });
    const res = await tool.execute("call-1", {
      action: "start",
      agentId: "scout",
      project: project.id,
      title: "Check status",
      message: "Check status",
    });
    const payload = res.details as { status?: string; error?: string };
    expect(payload.status).toBe("error");
    expect(payload.error).toMatch(/does not allow Arc/i);

    writeRawAllowedHarnesses("claude-only", "[]");
    const emptyRes = await tool.execute("call-2", {
      action: "start",
      agentId: "scout",
      project: project.id,
      title: "Check status",
      message: "Check status",
    });
    const emptyPayload = emptyRes.details as { status?: string; error?: string };
    expect(emptyPayload.status).toBe("error");
    expect(emptyPayload.error).toMatch(/invalid allowed harnesses/i);
  });

  it("refuses both routed and pinned cron jobs when the settled pool disallows Arc or has invalid allowedHarnesses", async () => {
    writeAccountPool({
      id: "claude-only",
      name: "Claude Only",
      isDefault: false,
      accountOrder: ["anthropic:work"],
      strategy: { kind: "inherit" },
      allowedHarnesses: ["claude"],
    });
    const project = createProject({
      name: "Claude Project",
      defaultPoolId: "claude-only",
      allowedPools: ["claude-only"],
    });

    const routedCron = await resolveCronModelSelection({
      cfg: {},
      cfgWithAgentDefaults: {},
      sessionEntry: {},
      routingContext: { agentId: "scout", projectId: project.id, scope: "cron" },
      payload: { kind: "agentTurn", message: "ping" },
      isGmailHook: false,
    });
    expect(routedCron.ok).toBe(false);
    if (!routedCron.ok) {
      expect(routedCron.error).toMatch(/does not allow Arc/i);
    }

    const pinnedCron = await resolveCronModelSelection({
      cfg: {},
      cfgWithAgentDefaults: {},
      sessionEntry: {},
      routingContext: { agentId: "scout", projectId: project.id, scope: "cron" },
      payload: { kind: "agentTurn", message: "ping", model: "anthropic/claude-sonnet-4-6" },
      isGmailHook: false,
    });
    expect(pinnedCron.ok).toBe(false);
    if (!pinnedCron.ok) {
      expect(pinnedCron.error).toMatch(/does not allow Arc/i);
    }

    writeRawAllowedHarnesses("claude-only", "[]");
    const sessionPinnedCron = await resolveCronModelSelection({
      cfg: {},
      cfgWithAgentDefaults: {},
      sessionEntry: {
        providerOverride: "anthropic",
        modelOverride: "claude-sonnet-4-6",
      },
      routingContext: { agentId: "scout", projectId: project.id, scope: "cron" },
      payload: { kind: "agentTurn", message: "ping" },
      isGmailHook: false,
    });
    expect(sessionPinnedCron.ok).toBe(false);
    if (!sessionPinnedCron.ok) {
      expect(sessionPinnedCron.error).toMatch(/invalid allowed harnesses/i);
    }
  });
});
