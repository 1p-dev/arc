import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  closeProvidersStore,
  setProvidersDbPathForTests,
  setProviderEnabled,
  upsertProvider,
} from "../../agents/providers/store.js";
import { buildPoolInUseRefusal } from "../../agents/routing/pool-users.js";
import {
  DEFAULT_ACCOUNT_POOL_ID,
  DEFAULT_ACCOUNT_POOL_NAME,
  readAccountPool,
  readAgentPool,
  writeAccountPool,
  writeAgentPool,
} from "../../agents/routing/pools-store.js";
import { closeRoutingStore, openRoutingStoreHandle, writeHarnessPoolValue } from "../../agents/routing/store.js";
import { PLATFORM_REFUSAL_CODES } from "../../agents/tools/tool-refusal.js";
import {
  closeSessionsDb,
  dbReadEntry,
  dbSetTitle,
  dbUpsertEntry,
  setSessionsDbPathForTests,
} from "../../config/sessions/sessions-db.js";
import { ensureAgentCard } from "../../flowdown/runtime/agent-card.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { createProject, getProject, setSessionProjectId } from "../../projects/store.js";
import { putTrashItem } from "../../trash/store.js";
import { CHAT_TRASH_TYPE } from "../../trash/types.js";
import { createApiKey, resolveLiveApiKeyById, revokeApiKey } from "../api-keys-store.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import { ErrorCodes } from "../protocol/index.js";
import { poolsHandlers } from "./pools.js";
import type { GatewayClient } from "./types.js";

const mockMembers = vi.hoisted(() => ({
  current: [] as Array<{ id: string; provider?: string; routerCopy?: boolean }>,
}));

const BASE_MOCK_PROFILES = {
  "anthropic:shared": {
    type: "api_key" as const,
    provider: "anthropic",
    key: "sk-shared", // secret-scan-ok -- inert test fixture
    metadata: { displayName: "Shared Claude" },
  },
  "anthropic:exclusive": {
    type: "api_key" as const,
    provider: "anthropic",
    key: "sk-exclusive", // secret-scan-ok -- inert test fixture
    metadata: { displayName: "Client X Claude" },
  },
  "openai:exclusive": {
    type: "api_key" as const,
    provider: "openai",
    key: "sk-oai", // secret-scan-ok -- inert test fixture
    metadata: { displayName: "Client X OpenAI" },
  },
};

const mockAuthStore = vi.hoisted(() => ({
  current: {
    version: 1,
    profiles: {},
  } as AuthProfileStore,
  throwError: null as Error | null,
  loadError: undefined as { path: string; code: string; message: string } | undefined,
}));

vi.mock("../../agents/auth-profiles/pool-members.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/pool-members.js")>()),
  listPoolMemberCandidates: () => mockMembers.current,
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  ensureAuthProfileStore: () => {
    if (mockAuthStore.throwError) {
      throw mockAuthStore.throwError;
    }
    return mockAuthStore.current;
  },
  getAuthStoreLoadError: () => mockAuthStore.loadError,
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => ({}),
}));

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: [ADMIN_SCOPE],
    client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
  },
} as unknown as GatewayClient;

type InvokeResult = {
  ok: boolean;
  payload?: Record<string, unknown>;
  error?: { code?: string; message?: string; details?: Record<string, unknown> };
};

async function invokeDelete(
  params: Record<string, unknown>,
  client: GatewayClient | null = OPERATOR_CLIENT,
): Promise<InvokeResult> {
  let result: InvokeResult = { ok: false };
  await poolsHandlers["pools.delete"]?.({
    params,
    respond: (ok, payload, error) => {
      result = {
        ok,
        payload: payload as Record<string, unknown> | undefined,
        error: error as InvokeResult["error"],
      };
    },
    client,
    context: {} as never,
    req: { id: "1", method: "pools.delete", params } as never,
    isWebchatConnect: () => false,
  });
  return result;
}

describe("pools.delete refuses while anything uses the pool", () => {
  let stateDir: string;
  let prevStateDir: string | undefined;

  beforeEach(() => {
    prevStateDir = process.env.PLAYER_ONE_STATE_DIR;
    stateDir = mkdtempSync(join(tmpdir(), "pools-delete-refusal-"));
    process.env.PLAYER_ONE_STATE_DIR = stateDir;
    closeRoutingStore();
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(join(stateDir, "orchestration.db"));
    setPlayerOneDbPathForTests(join(stateDir, "1p.db"));
    setSessionsDbPathForTests(join(stateDir, "sessions.db"));
    setProvidersDbPathForTests(join(stateDir, "providers.db"));
    ensureAgentCard({ agentId: "coder", name: "Ada Coder" });
    ensureAgentCard({ agentId: "reviewer", name: "Hawk Reviewer" });
    mockAuthStore.throwError = null;
    mockAuthStore.loadError = undefined;
    mockAuthStore.current.profiles = { ...BASE_MOCK_PROFILES };
    mockMembers.current = [
      { id: "anthropic:shared", provider: "anthropic" },
      { id: "anthropic:exclusive", provider: "anthropic" },
      { id: "openai:exclusive", provider: "openai" },
    ];
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: DEFAULT_ACCOUNT_POOL_NAME,
      isDefault: true,
      accountOrder: ["anthropic:shared"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:shared"],
      strategy: { kind: "inherit" },
    });
  });

  afterEach(() => {
    closeRoutingStore();
    closeProvidersStore();
    setProvidersDbPathForTests(null);
    closeSessionsDb();
    setSessionsDbPathForTests(null);
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(null);
    closePlayerOneDb();
    setPlayerOneDbPathForTests(null);
    if (prevStateDir === undefined) {
      delete process.env.PLAYER_ONE_STATE_DIR;
    } else {
      process.env.PLAYER_ONE_STATE_DIR = prevStateDir;
    }
    rmSync(stateDir, { recursive: true, force: true });
  });

  it("classifies pool_in_use in PLATFORM_REFUSAL_CODES", () => {
    expect(PLATFORM_REFUSAL_CODES.has("pool_in_use")).toBe(true);
  });

  it("still refuses deleting Default Pool", async () => {
    const res = await invokeDelete({ id: DEFAULT_ACCOUNT_POOL_ID });
    expect(res.ok).toBe(false);
    expect(res.error?.message).toMatch(/cannot be deleted/i);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)).toBeDefined();
  });

  it("deletes an unused pool and an empty pool cleanly", async () => {
    const delShared = await invokeDelete({ id: "client-x" });
    expect(delShared.ok).toBe(true);
    expect(readAccountPool("client-x")).toBeUndefined();

    writeAccountPool({
      id: "empty-pool",
      name: "Empty Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    const delEmpty = await invokeDelete({ id: "empty-pool" });
    expect(delEmpty.ok).toBe(true);
    expect(readAccountPool("empty-pool")).toBeUndefined();
  });

  it("refuses legacy moveOrphansTo with invalid_params and leaves pool and Default unchanged", async () => {
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:exclusive"],
      strategy: { kind: "inherit" },
    });

    const res = await invokeDelete({ id: "client-x", moveOrphansTo: DEFAULT_ACCOUNT_POOL_ID });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe("invalid_params");
    expect(res.error?.message).toBe("Pool delete no longer moves accounts; move them to another pool first.");
    expect(res.payload).toMatchObject({
      ok: false,
      code: "invalid_params",
      message: "Pool delete no longer moves accounts; move them to another pool first.",
    });
    expect(readAccountPool("client-x")?.accountOrder).toEqual(["anthropic:exclusive"]);
    expect(readAccountPool(DEFAULT_ACCOUNT_POOL_ID)?.accountOrder).toEqual(["anthropic:shared"]);
  });

  it("refuses when a project names the pool in allowedPools (even alongside Default) and changes nothing", async () => {
    const project = createProject({
      name: "Acme Launch",
      defaultPoolId: DEFAULT_ACCOUNT_POOL_ID,
      allowedPools: [DEFAULT_ACCOUNT_POOL_ID, "client-x"],
    });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    const expected = {
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "project", id: project.id, name: "Acme Launch" }],
      message: "Client X is still used by Acme Launch. Move them to another pool first.",
    };
    expect(res.payload).toEqual(expected);
    expect(res.error).toEqual({
      code: "pool_in_use",
      message: expected.message,
      details: {
        poolId: "client-x",
        poolName: "Client X",
        users: expected.users,
      },
    });
    expect(readAccountPool("client-x")).toBeDefined();
    expect(getProject(project.id)?.defaultPoolId).toBe(DEFAULT_ACCOUNT_POOL_ID);
    expect(getProject(project.id)?.allowedPools).toEqual([DEFAULT_ACCOUNT_POOL_ID, "client-x"]);
  });

  it("refuses when a project names the pool as defaultPoolId and changes nothing", async () => {
    const project = createProject({
      name: "Billing App",
      defaultPoolId: "client-x",
    });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toMatchObject({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "project", id: project.id, name: "Billing App" }],
      message: "Client X is still used by Billing App. Move them to another pool first.",
    });
    expect(getProject(project.id)?.defaultPoolId).toBe("client-x");
    expect(readAccountPool("client-x")).toBeDefined();
  });

  it("refuses when an agent is assigned to the pool, reads its name from its contact card, and leaves agent_pools unchanged", async () => {
    writeAgentPool("coder", "client-x");

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "agent", id: "coder", name: "Ada Coder" }],
      message: "Client X is still used by Ada Coder. Move them to another pool first.",
    });
    expect(readAgentPool("coder")).toBe("client-x");
    expect(readAccountPool("client-x")).toBeDefined();
  });

  it("refuses when a non-ended session settles on the pool, ignores finished helpers that inherited it, and leaves sessions unchanged", async () => {
    const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const liveKey = "agent:main:webchat:live-1";
    const endedKey = "agent:main:subagent:ended-1";
    const liveEntry = {
      sessionId: "sess-live-1",
      updatedAt: 1_000,
      poolId: "client-x",
      poolAssignedBy: "operator" as const,
    };
    dbUpsertEntry(storePath, liveKey, liveEntry);
    dbSetTitle({ storePath, sessionKey: liveKey, title: "Release Planning", source: "user" });
    dbUpsertEntry(storePath, endedKey, {
      sessionId: "sess-ended-1",
      updatedAt: 2_000,
      endedAt: 2_000,
      status: "done",
      poolId: "client-x",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
    });
    dbSetTitle({ storePath, sessionKey: endedKey, title: "Finished Subagent", source: "user" });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "session", id: liveKey, name: "Release Planning" }],
      message: "Client X is still used by Release Planning. Move them to another pool first.",
    });
    expect(dbReadEntry(storePath, liveKey)).toMatchObject({
      sessionId: "sess-live-1",
      poolId: "client-x",
      poolAssignedBy: "operator",
      title: "Release Planning",
    });
    expect(readAccountPool("client-x")).toBeDefined();
  });

  it("refuses when a live API key is bound to the pool, while ignoring revoked keys", async () => {
    const liveKey = createApiKey({ name: "CI Billing Key", poolId: "client-x" });
    const revoked = createApiKey({ name: "Old Revoked Key", poolId: "client-x" });
    revokeApiKey(revoked.record.id);

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "apiKey", id: liveKey.record.id, name: "CI Billing Key" }],
      message: "Client X is still used by CI Billing Key. Move them to another pool first.",
    });
    expect(resolveLiveApiKeyById(liveKey.record.id)?.poolId).toBe("client-x");
    expect(readAccountPool("client-x")).toBeDefined();
  });

  it("refuses when deleting would orphan an account in no other pool, using only account sentences", async () => {
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:shared", "anthropic:exclusive"],
      strategy: { kind: "inherit" },
    });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "account", id: "anthropic:exclusive", name: "Claude (Client X Claude)" }],
      message: "Claude (Client X Claude) is only in this pool: add it to another pool or disconnect it first.",
    });
    expect(readAccountPool("client-x")?.accountOrder).toEqual(["anthropic:shared", "anthropic:exclusive"]);
  });

  it("handles mixed users and exclusive accounts, orders users strictly, caps non-account names at 5 and account sentences at 3", async () => {
    mockAuthStore.current.profiles = {
      ...mockAuthStore.current.profiles,
      "google:exclusive": {
        type: "api_key" as const,
        provider: "google",
        key: "sk-goog", // secret-scan-ok -- inert test fixture
        metadata: { displayName: "Client X Google" },
      },
      "xai:exclusive": {
        type: "api_key" as const,
        provider: "xai",
        key: "sk-xai", // secret-scan-ok -- inert test fixture
        metadata: { displayName: "Client X xAI" },
      },
      "groq:exclusive": {
        type: "api_key" as const,
        provider: "groq",
        key: "sk-groq", // secret-scan-ok -- inert test fixture
        metadata: { displayName: "Client X Groq" },
      },
    };
    mockMembers.current = [
      { id: "anthropic:shared", provider: "anthropic" },
      { id: "anthropic:exclusive", provider: "anthropic" },
      { id: "openai:exclusive", provider: "openai" },
      { id: "google:exclusive", provider: "google" },
      { id: "xai:exclusive", provider: "xai" },
      { id: "groq:exclusive", provider: "groq" },
    ];
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:exclusive", "openai:exclusive", "google:exclusive", "xai:exclusive", "groq:exclusive"],
      strategy: { kind: "inherit" },
    });
    const projectA = createProject({ name: "Alpha Project", allowedPools: ["default", "client-x"] });
    const projectB = createProject({ name: "Beta Project", defaultPoolId: "client-x" });
    writeAgentPool("coder", "client-x");
    writeAgentPool("reviewer", "client-x");
    const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const sessionKey = "agent:main:webchat:cap-1";
    dbUpsertEntry(storePath, sessionKey, {
      sessionId: "sess-cap-1",
      updatedAt: 1_000,
      poolId: "client-x",
      poolAssignedBy: "operator",
    });
    dbSetTitle({ storePath, sessionKey, title: "Launch War Room", source: "user" });
    setSessionProjectId(sessionKey, projectA.id);
    const key = createApiKey({ name: "Prod Proxy Key", poolId: "client-x" });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    const users = (res.payload?.users ?? []) as Array<{ kind: string; id: string; name: string }>;
    expect(users).toEqual([
      { kind: "project", id: projectA.id, name: "Alpha Project" },
      { kind: "project", id: projectB.id, name: "Beta Project" },
      { kind: "agent", id: "coder", name: "Ada Coder" },
      { kind: "agent", id: "reviewer", name: "Hawk Reviewer" },
      { kind: "session", id: sessionKey, name: "Launch War Room" },
      { kind: "apiKey", id: key.record.id, name: "Prod Proxy Key" },
      { kind: "account", id: "anthropic:exclusive", name: "Claude (Client X Claude)" },
      { kind: "account", id: "openai:exclusive", name: "OpenAI (Client X OpenAI)" },
      { kind: "account", id: "google:exclusive", name: "Google (Client X Google)" },
      { kind: "account", id: "xai:exclusive", name: "xAI (Client X xAI)" },
      { kind: "account", id: "groq:exclusive", name: "Groq (Client X Groq)" },
    ]);
    expect(res.payload?.message).toBe(
      "Client X is still used by Alpha Project, Beta Project, Ada Coder, Hawk Reviewer, Launch War Room and 1 more. Move them to another pool first. " +
        "Claude (Client X Claude) is only in this pool: add it to another pool or disconnect it first. " +
        "OpenAI (Client X OpenAI) is only in this pool: add it to another pool or disconnect it first. " +
        "Google (Client X Google) is only in this pool: add it to another pool or disconnect it first. " +
        "and 2 more accounts are only in this pool.",
    );
    // Nothing changed on refusal.
    expect(readAccountPool("client-x")?.accountOrder).toEqual([
      "anthropic:exclusive",
      "openai:exclusive",
      "google:exclusive",
      "xai:exclusive",
      "groq:exclusive",
    ]);
    expect(getProject(projectA.id)?.allowedPools).toEqual(["default", "client-x"]);
    expect(getProject(projectB.id)?.defaultPoolId).toBe("client-x");
    expect(readAgentPool("coder")).toBe("client-x");
    expect(readAgentPool("reviewer")).toBe("client-x");
    expect(dbReadEntry(storePath, sessionKey)?.poolId).toBe("client-x");
  });

  it.each(["done", "failed", "killed", "timeout"] as const)(
    "refuses and names an idle chat the operator picked the pool for, its last turn %s",
    async (status) => {
      const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
      const sessionKey = "agent:main:webchat:idle-1";
      dbUpsertEntry(storePath, sessionKey, {
        sessionId: "sess-idle-1",
        updatedAt: 2_000,
        endedAt: 2_000,
        status,
        poolId: "client-x",
        poolAssignedBy: "operator",
      });
      dbSetTitle({ storePath, sessionKey, title: "Quarter Plan", source: "user" });

      const res = await invokeDelete({ id: "client-x" });
      expect(res.ok).toBe(false);
      expect(res.payload).toMatchObject({
        code: "pool_in_use",
        users: [{ kind: "session", id: sessionKey, name: "Quarter Plan" }],
        message: "Client X is still used by Quarter Plan. Move them to another pool first.",
      });
      expect(readAccountPool("client-x")).toBeDefined();

      // Moved to another pool, the chat no longer holds this one.
      dbUpsertEntry(storePath, sessionKey, {
        sessionId: "sess-idle-1",
        updatedAt: 3_000,
        endedAt: 2_000,
        status,
        poolId: DEFAULT_ACCOUNT_POOL_ID,
        poolAssignedBy: "operator",
      });
      expect((await invokeDelete({ id: "client-x" })).ok).toBe(true);
    },
  );

  it("does not count a chat in the Trash, and counts a newer chat on the same key", async () => {
    const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const sessionKey = "agent:main:webchat:trashed-1";
    const row = { updatedAt: 2_000, endedAt: 2_000, status: "done" as const, poolId: "client-x" };
    dbUpsertEntry(storePath, sessionKey, { ...row, sessionId: "sess-newer", poolAssignedBy: "operator" });
    putTrashItem({
      entityType: CHAT_TRASH_TYPE,
      entityKey: sessionKey,
      parentKey: null,
      parentRelation: null,
      projectId: "default",
      title: "Old Notes",
      deletedAt: "2026-07-01T12:00:00.000Z",
      snapshot: {
        version: 1,
        capturedAt: "2026-07-01T12:00:00.000Z",
        sessionKey,
        agentId: "main",
        currentSessionId: "sess-trashed",
        parent: null,
        generationIds: ["sess-trashed"],
        generations: [],
        lineageStatus: "complete",
        missing: [],
        probeErrors: [],
        issues: [],
      },
    });
    expect((await invokeDelete({ id: "client-x" })).payload?.users).toMatchObject([
      { kind: "session", id: sessionKey },
    ]);

    dbUpsertEntry(storePath, sessionKey, { ...row, sessionId: "sess-trashed", poolAssignedBy: "operator" });
    expect((await invokeDelete({ id: "client-x" })).ok).toBe(true);
  });

  it("keeps waiting cooldown sessions as active users and ignores sessions whose non-operator pool is fenced out by project", async () => {
    const project = createProject({ name: "Default Only", allowedPools: [DEFAULT_ACCOUNT_POOL_ID] });
    const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const waitingKey = "agent:main:subagent:waiting-1";
    const fencedOutKey = "agent:main:webchat:fenced-out";
    dbUpsertEntry(storePath, waitingKey, {
      sessionId: "sess-wait-1",
      updatedAt: 1_000,
      endedAt: 1_000,
      status: "waiting",
      poolId: "client-x",
      poolAssignedBy: "operator",
    });
    dbSetTitle({ storePath, sessionKey: waitingKey, title: "Cooldown Worker", source: "user" });
    dbUpsertEntry(storePath, fencedOutKey, {
      sessionId: "sess-fenced-1",
      updatedAt: 1_000,
      poolId: "client-x",
      poolAssignedBy: "agent",
    });
    dbSetTitle({ storePath, sessionKey: fencedOutKey, title: "Ignored Agent Pool", source: "user" });
    setSessionProjectId(fencedOutKey, project.id);

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload?.users).toEqual([{ kind: "session", id: waitingKey, name: "Cooldown Worker" }]);
  });

  it("redacts session users and titles for software callers while keeping visible kinds intact", async () => {
    const softwareClient = {
      connect: {
        role: "operator",
        scopes: [ADMIN_SCOPE],
        client: { id: GATEWAY_CLIENT_IDS.GATEWAY_CLIENT, displayName: "platform-caller" },
      },
      internal: {
        platformCaller: {
          actorId: "app-1",
          expiresAt: Date.now() + 60_000,
          check: () => true,
        },
      },
    } as unknown as GatewayClient;

    // Software callers remain refused by the owner-only gate on pools.delete.
    const rpcRes = await invokeDelete({ id: "client-x" }, softwareClient);
    expect(rpcRes.ok).toBe(false);
    expect(rpcRes.error?.details).toEqual({ code: "owner_only" });

    // The refusal builder redacts sessions (which software callers cannot list) from both users and message.
    const redacted = buildPoolInUseRefusal({
      poolId: "client-x",
      poolName: "Client X",
      users: [
        { kind: "project", id: "p1", name: "Acme Launch" },
        { kind: "agent", id: "coder", name: "Ada Coder" },
        { kind: "session", id: "agent:main:webchat:secret", name: "Private HR Chat" },
        { kind: "session", id: "agent:main:webchat:secret-2", name: "Board Notes" },
        { kind: "apiKey", id: "ak_1", name: "CI Key" },
        { kind: "account", id: "anthropic:exclusive", name: "Anthropic (Client X Claude)" },
      ],
      redactForSoftwareCaller: true,
    });
    expect(redacted).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [
        { kind: "project", id: "p1", name: "Acme Launch" },
        { kind: "agent", id: "coder", name: "Ada Coder" },
        { kind: "apiKey", id: "ak_1", name: "CI Key" },
        { kind: "account", id: "anthropic:exclusive", name: "Anthropic (Client X Claude)" },
      ],
      message:
        "Client X is still used by Acme Launch, Ada Coder, CI Key, 2 sessions. Move them to another pool first. " +
        "Anthropic (Client X Claude) is only in this pool: add it to another pool or disconnect it first.",
    });
    expect(redacted.message).not.toContain("Private HR Chat");
    expect(redacted.message).not.toContain("Board Notes");
    expect(redacted.message).not.toContain("agent:main:webchat:secret");

    // Session-only pool redacted for a software caller summarizes session count only.
    const sessionsOnly = buildPoolInUseRefusal({
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "session", id: "agent:main:webchat:secret", name: "Private HR Chat" }],
      redactForSoftwareCaller: true,
    });
    expect(sessionsOnly).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [],
      message: "Client X is still used by 1 session. Move them to another pool first.",
    });
  });

  it("refuses deleting a pool that holds an expired token account even when omitted from current candidates", async () => {
    mockAuthStore.current.profiles = {
      ...BASE_MOCK_PROFILES,
      "anthropic:expired": {
        type: "token",
        provider: "anthropic",
        token: "tok-expired", // secret-scan-ok -- inert test fixture
        expires: Date.now() - 60_000,
        metadata: { displayName: "Expired Claude" },
      },
    };
    // Explicitly omit anthropic:expired from listPoolMemberCandidates (simulating checkOnboardStatus dropping expired tokens).
    mockMembers.current = [{ id: "anthropic:shared", provider: "anthropic" }];
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:expired"],
      strategy: { kind: "inherit" },
    });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "account", id: "anthropic:expired", name: "Claude (Expired Claude)" }],
      message: "Claude (Expired Claude) is only in this pool: add it to another pool or disconnect it first.",
    });
    expect(readAccountPool("client-x")?.accountOrder).toEqual(["anthropic:expired"]);
  });

  it("refuses deleting a pool that holds a switched-off store-only :config provider", async () => {
    upsertProvider(
      {
        id: "ollama",
        type: "openai-compatible",
        baseUrl: "http://127.0.0.1:11434/v1",
        enabled: true,
        discovery: false,
      },
      "operator",
    );
    setProviderEnabled("ollama", false, "operator");
    mockMembers.current = [{ id: "anthropic:shared", provider: "anthropic" }];
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["ollama:config"],
      strategy: { kind: "inherit" },
    });

    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.payload).toMatchObject({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "account", id: "ollama:config" }],
    });
    expect(readAccountPool("client-x")?.accountOrder).toEqual(["ollama:config"]);
  });

  it("fails closed when the auth store or providers store is unreadable", async () => {
    mockMembers.current = [];
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:exclusive"],
      strategy: { kind: "inherit" },
    });

    const expectedMessage = "Arc couldn't check what uses Client X, so it wasn't deleted. Try again in a moment.";

    // 1. Auth store load error recorded on corrupt file.
    mockAuthStore.loadError = { path: "/tmp/auth-profiles.json", code: "PARSE_ERROR", message: "corrupt json" };
    const corruptAuth = await invokeDelete({ id: "client-x" });
    expect(corruptAuth.ok).toBe(false);
    expect(corruptAuth.error?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(corruptAuth.error?.message).toBe(expectedMessage);
    expect(readAccountPool("client-x")).toBeDefined();

    // 2. Auth store loader throws directly.
    mockAuthStore.loadError = undefined;
    mockAuthStore.throwError = new Error("EACCES: permission denied");
    const thrownAuth = await invokeDelete({ id: "client-x" });
    expect(thrownAuth.ok).toBe(false);
    expect(thrownAuth.error?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(thrownAuth.error?.message).toBe(expectedMessage);
    expect(readAccountPool("client-x")).toBeDefined();

    // 3. Unreadable providers.db fails closed for :config accounts.
    mockAuthStore.throwError = null;
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["ollama:config"],
      strategy: { kind: "inherit" },
    });
    const badDbPath = join(stateDir, "corrupt-providers.db");
    writeFileSync(badDbPath, "not a sqlite database");
    setProvidersDbPathForTests(badDbPath);
    const badProviders = await invokeDelete({ id: "client-x" });
    expect(badProviders.ok).toBe(false);
    expect(badProviders.error?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(badProviders.error?.message).toBe(expectedMessage);
    expect(readAccountPool("client-x")).toBeDefined();
  });

  it("keeps the pool when a harness's settings are not valid JSON", async () => {
    openRoutingStoreHandle()
      ?.db.prepare("INSERT INTO routing_settings (key, value_json) VALUES (?, ?)")
      .run("harnessPool:claude", "example-account");
    const res = await invokeDelete({ id: "client-x" });
    expect(res.ok).toBe(false);
    expect(res.error?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(res.error?.message).toBe(
      "Arc couldn't read Claude Code's saved account pool setting, so Client X wasn't deleted.",
    );
    expect(readAccountPool("client-x")).toBeDefined();
  });

  it("refuses when a harness binding (harnessPool:<h>.poolId) names the pool, orders it after agents, and keeps harness visible to software callers", async () => {
    writeHarnessPoolValue("claude", { poolId: "client-x", accounts: [] });

    const harnessOnly = await invokeDelete({ id: "client-x" });
    expect(harnessOnly.ok).toBe(false);
    expect(harnessOnly.payload).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "harness", id: "claude", name: "Claude Code" }],
      message: "Client X is still used by Claude Code. Move them to another pool first.",
    });
    expect(readAccountPool("client-x")).toBeDefined();

    // Verify exact ordering: projects, agents, harnesses, sessions, API keys, accounts.
    const project = createProject({ name: "Harness Project", defaultPoolId: "client-x" });
    writeAgentPool("coder", "client-x");
    const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const sessionKey = "agent:main:webchat:harness-order";
    dbUpsertEntry(storePath, sessionKey, {
      sessionId: "sess-h-1",
      updatedAt: 1_000,
      poolId: "client-x",
      poolAssignedBy: "operator",
    });
    dbSetTitle({ storePath, sessionKey, title: "Harness Session", source: "user" });
    const key = createApiKey({ name: "Harness Key", poolId: "client-x" });
    writeAccountPool({
      id: "client-x",
      name: "Client X",
      isDefault: false,
      accountOrder: ["anthropic:exclusive"],
      strategy: { kind: "inherit" },
    });

    const mixed = await invokeDelete({ id: "client-x" });
    expect(mixed.ok).toBe(false);
    expect(mixed.payload?.users).toEqual([
      { kind: "project", id: project.id, name: "Harness Project" },
      { kind: "agent", id: "coder", name: "Ada Coder" },
      { kind: "harness", id: "claude", name: "Claude Code" },
      { kind: "session", id: sessionKey, name: "Harness Session" },
      { kind: "apiKey", id: key.record.id, name: "Harness Key" },
      { kind: "account", id: "anthropic:exclusive", name: "Claude (Client X Claude)" },
    ]);

    // Software callers can see harness users alongside projects, agents, API keys, and accounts.
    const redacted = buildPoolInUseRefusal({
      poolId: "client-x",
      poolName: "Client X",
      users: [
        { kind: "harness", id: "claude", name: "Claude Code" },
        { kind: "session", id: sessionKey, name: "Harness Session" },
      ],
      redactForSoftwareCaller: true,
    });
    expect(redacted).toEqual({
      ok: false,
      code: "pool_in_use",
      poolId: "client-x",
      poolName: "Client X",
      users: [{ kind: "harness", id: "claude", name: "Claude Code" }],
      message: "Client X is still used by Claude Code, 1 session. Move them to another pool first.",
    });
  });

  it("lists only the project for a chat with no own poolId, lists chats carrying own poolId (case/whitespace), ignores endedAt-only sessions, and fails closed when sessions.db is unreadable", async () => {
    const project = createProject({ name: "Inherited Work", defaultPoolId: "client-x" });
    const storePath = join(stateDir, "agents", "main", "sessions", "sessions.json");
    const inheritedKey = "agent:main:webchat:no-own-pool";
    dbUpsertEntry(storePath, inheritedKey, {
      sessionId: "sess-inherited",
      updatedAt: 1_000,
    });
    dbSetTitle({ storePath, sessionKey: inheritedKey, title: "Plain Project Chat", source: "user" });
    setSessionProjectId(inheritedKey, project.id);

    // Chat with no own poolId: only the project is listed, and delete still refuses.
    const projectOnly = await invokeDelete({ id: "client-x" });
    expect(projectOnly.ok).toBe(false);
    expect(projectOnly.payload?.users).toEqual([{ kind: "project", id: project.id, name: "Inherited Work" }]);

    // Chat carrying its own poolId (with mixed case/whitespace) is listed alongside the project.
    const ownPoolKey = "agent:main:webchat:own-pool";
    dbUpsertEntry(storePath, ownPoolKey, {
      sessionId: "sess-own",
      updatedAt: 1_000,
      poolId: " Client-X ",
      poolAssignedBy: "operator",
    });
    dbSetTitle({ storePath, sessionKey: ownPoolKey, title: "Pinned Session", source: "user" });
    const withOwnSession = await invokeDelete({ id: "client-x" });
    expect(withOwnSession.ok).toBe(false);
    expect(withOwnSession.payload?.users).toEqual([
      { kind: "project", id: project.id, name: "Inherited Work" },
      { kind: "session", id: ownPoolKey, name: "Pinned Session" },
    ]);

    // Ended session with endedAt set and NO status field does not block deletion.
    writeAccountPool({
      id: "ended-only-pool",
      name: "Ended Only Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    const endedNoStatusKey = "agent:main:subagent:ended-no-status";
    dbUpsertEntry(storePath, endedNoStatusKey, {
      sessionId: "sess-ended-no-status",
      updatedAt: 2_000,
      endedAt: 2_000,
      poolId: "ended-only-pool",
      poolAssignedBy: "inherited",
      poolInheritedFromOperator: true,
    });
    const deletedAfterEnded = await invokeDelete({ id: "ended-only-pool" });
    expect(deletedAfterEnded.ok).toBe(true);
    expect(readAccountPool("ended-only-pool")).toBeUndefined();

    // Unreadable sessions.db fails closed on an otherwise unused pool (never falls through to delete).
    writeAccountPool({
      id: "unreadable-sessions-pool",
      name: "Unreadable Sessions Pool",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    const badSessionsPath = join(stateDir, "corrupt-sessions.db");
    writeFileSync(badSessionsPath, "not a sqlite database");
    setSessionsDbPathForTests(badSessionsPath);
    const failedClosed = await invokeDelete({ id: "unreadable-sessions-pool" });
    expect(failedClosed.ok).toBe(false);
    expect(failedClosed.error?.code).toBe(ErrorCodes.UNAVAILABLE);
    expect(failedClosed.error?.message).toBe(
      "Arc couldn't check what uses Unreadable Sessions Pool, so it wasn't deleted. Try again in a moment.",
    );
    expect(readAccountPool("unreadable-sessions-pool")).toBeDefined();
  });
});
