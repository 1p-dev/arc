import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { enableHeldFlowTriggers } from "../../backup/restore-golive.js";
import { serializeGoogleWorkspaceOAuthBundle } from "../../connections/google-workspace-oauth.js";
import { createConnectionService } from "../../connections/service.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../../player-one-db/orchestration-store.js";
import { buildVaultApprovalEntryData, registerVaultApprovalEmitters } from "../../vault/approval-entries.js";
import {
  registerVaultFlowConnectionLookup,
  type FlowConnectionAccessLevel,
} from "../../vault/flow-connection-grant.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  reloadVaultKeyProviderFromEnvironment,
  setVaultRuntimeOptionsForTests,
} from "../../vault/runtime.js";
import { VaultAccessDeniedError, VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import { registerVaultUnlockedHook } from "../../vault/unlock-hooks.js";
import type { FlowTriggerSubscription } from "../store/trigger-registry.js";
import { FLOWDOWN_VAULT_BINDINGS_ENV, flowRuntimePrincipalId } from "./artifact-runner.js";
import {
  assertFlowTriggerConnectionsApproved,
  dropboxScopesAccessLevel,
  googleScopesAccessLevel,
  lookupFlowConnectionFacts,
  microsoftScopesAccessLevel,
  requestFlowConnectionApprovals,
} from "./flow-connection-facts.js";

const PROJECT_ID = "project-ops";
const WORKSPACE_ID = "ws-ops";

const operatorCtx: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "operator-ui",
  projectId: PROJECT_ID,
  consumer: "vault-ui",
  purpose: "operator approval",
  operator: true,
};

const workerCtx: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: PROJECT_ID,
  sessionKey: "agent:worker-a:chat-1",
  consumer: "oc_vault",
  purpose: "request flow connection access",
  mainAgent: false,
  sandboxed: false,
  passthrough: false,
};

function insertAcceptedBuild(
  db: DatabaseSync,
  params: {
    id: string;
    flowName: string;
    itemId: string;
    adapter?: string;
    capability?: string;
    bindingAccess?: string;
    retiredAt?: string | null;
    executionProjectId?: string;
    bindings?: Array<{
      name: string;
      adapter: string;
      itemId: string;
      capability?: string;
      bindingAccess?: string;
    }>;
  },
): void {
  const createdAt = "2026-12-24T00:00:00.000Z";
  const bindingList = (
    params.bindings ?? [
      {
        name: "account",
        adapter: params.adapter ?? "google-workspace",
        itemId: params.itemId,
        capability: params.capability ?? "calendar",
        bindingAccess: params.bindingAccess,
      },
    ]
  ).map((entry) => ({
    name: entry.name,
    connectionRef: {
      source: "connection",
      provider: "player-one",
      adapter: entry.adapter,
      id: entry.itemId,
    },
    capability: entry.capability ?? "calendar",
    ...(entry.bindingAccess ? { access: entry.bindingAccess } : {}),
  }));
  const artifact = {
    command: "node",
    args: ["artifact.mjs"],
    env: {
      [FLOWDOWN_VAULT_BINDINGS_ENV]: JSON.stringify(bindingList),
    },
  };
  db.prepare(
    `INSERT INTO flow_builds (
      id, workspaceId, flowName, flowPath, executionProjectId, shape, runtimeVersion, sourceHash,
      artifact, compileReport, acceptance, specHashes, status, createdAt,
      acceptedAt, acceptedRevision, artifactAvailable, cleanedAt, supersededAt,
      supersededBy, retiredAt, entryPointInputSchema, makerOrigin
    ) VALUES (?, ?, ?, ?, ?, 'state-machine', NULL, NULL, ?, NULL, NULL, '{}', 'built', ?, ?, 1, 1, NULL, NULL, NULL, ?, NULL, 'operator')`,
  ).run(
    params.id,
    WORKSPACE_ID,
    params.flowName,
    `/flows/${params.flowName}/FLOW.md`,
    params.executionProjectId ?? PROJECT_ID,
    JSON.stringify(artifact),
    createdAt,
    createdAt,
    params.retiredAt ?? null,
  );
}

describe("flow connected-account approvals", () => {
  let root: string;
  let store: VaultStore;
  let vault: VaultService;
  let unregisterLookup: (() => void) | undefined;

  const createGoogleAccount = async (params: { title: string; scopes: string[] }): Promise<string> => {
    const item = await vault.createItem(operatorCtx, {
      initialAccess: "none",
      metadata: {
        kind: "oauth-bundle",
        title: params.title,
        tags: ["google-workspace"],
        aliases: [],
        provenance: { sourceType: "google-workspace-oauth", provider: "google-workspace" },
      },
      material: serializeGoogleWorkspaceOAuthBundle({
        clientId: "client-id",
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token", // secret-scan-ok: fixture
        scopes: params.scopes,
      }),
    });
    await vault.grantItem(operatorCtx, {
      itemId: item.id,
      principalType: "integration",
      principalId: "google-workspace",
      projectId: PROJECT_ID,
      actions: ["use"],
    });
    return item.id;
  };

  const makeConnections = () =>
    createConnectionService({
      callbackUrl: "https://tenant.example.test/connections/google-workspace/callback",
      deliver: vi.fn(),
      store: {} as Parameters<typeof createConnectionService>[0]["store"],
      fetch: vi.fn(
        async () =>
          new Response(JSON.stringify({ access_token: "short-lived-token", expires_in: 3600 }), { status: 200 }), // secret-scan-ok: fixture
      ) as unknown as typeof fetch,
      service: vault,
    });

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "flow-connection-approval-"));
    closeOrchestrationDb();
    setOrchestrationDbPathForTests(path.join(root, "orchestration.db"));
    getOrchestrationDb();

    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    vault = new VaultService({ store });
    await vault.initialize();
    unregisterLookup = registerVaultFlowConnectionLookup((principal) =>
      lookupFlowConnectionFacts(principal, { getVaultService: async () => vault }),
    );
  });

  afterEach(() => {
    unregisterLookup?.();
    store.close();
    setOrchestrationDbPathForTests(null);
    closeOrchestrationDb();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("derives account access strictly from the connected account, never from a read-only flow binding", async () => {
    const writableAccount = await createGoogleAccount({
      title: "Google Workspace (ops@example.com)",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const readOnlyAccount = await createGoogleAccount({
      title: "Google Workspace Read Only (ro@example.com)",
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    });

    const db = getOrchestrationDb();
    // Flow declares a read-only binding, but the underlying account can write.
    insertAcceptedBuild(db, {
      id: "build_ro_binding_on_rw_account",
      flowName: "weekly-digest",
      itemId: writableAccount,
      bindingAccess: "readonly",
    });
    insertAcceptedBuild(db, {
      id: "build_ro_account",
      flowName: "calendar-reader",
      itemId: readOnlyAccount,
      bindingAccess: "readonly",
    });

    const rwFacts = await lookupFlowConnectionFacts(
      { workspaceId: WORKSPACE_ID, flowName: "weekly-digest" },
      { getVaultService: async () => vault },
    );
    expect(rwFacts?.accountAccessByItemId?.[writableAccount]).toBe("readwrite");

    const roFacts = await lookupFlowConnectionFacts(
      { workspaceId: WORKSPACE_ID, flowName: "calendar-reader" },
      { getVaultService: async () => vault },
    );
    expect(roFacts?.accountAccessByItemId?.[readOnlyAccount]).toBe("readonly");

    // Raised approval request and operator list carry `readwrite`, never `readonly`.
    const requested = await vault.requestAccess(workerCtx, {
      itemId: writableAccount,
      target: {
        principalType: "agent",
        principalId: flowRuntimePrincipalId(WORKSPACE_ID, "weekly-digest"),
        projectId: PROJECT_ID,
      },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Read weekly calendar events",
    });
    expect(requested.status).toBe("pending");
    if (requested.status !== "pending") {
      throw new Error("expected pending request");
    }

    const list = await vault.listAccessRequests(operatorCtx, { status: "pending" });
    const row = list.find((entry) => entry.id === requested.request.id);
    expect(row?.flowConnection).toEqual({
      flow: "weekly-digest",
      access: "readwrite" satisfies FlowConnectionAccessLevel,
    });

    const entryData = buildVaultApprovalEntryData({
      event: "requested",
      request: requested.request,
      itemName: "Google Workspace (ops@example.com)",
      itemKind: "oauth-bundle",
      flowConnectionAccess: row?.flowConnection?.access,
    });
    expect(entryData.flowConnection).toEqual({ flow: "weekly-digest", access: "readwrite" });
  });

  it("blocks switching a flow trigger on until approved, sends the card to Inbox, and allows once an operator approves", async () => {
    const accountId = await createGoogleAccount({
      title: "Google Workspace (ops@example.com)",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    insertAcceptedBuild(getOrchestrationDb(), {
      id: "build_switch_on",
      flowName: "morning-sync",
      itemId: accountId,
    });

    // An agent cannot grant a flow directly — only an operator can approve.
    await expect(
      vault.grantItem(workerCtx, {
        itemId: accountId,
        principalType: "agent",
        principalId: flowRuntimePrincipalId(WORKSPACE_ID, "morning-sync"),
        projectId: PROJECT_ID,
        actions: ["discover", "use"],
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    const inboxAsks: Array<{ dedupeKey?: string; question: string }> = [];
    const notifyOperator = vi.fn(async (input: { dedupeKey?: string; question: string }) => {
      inboxAsks.push({ dedupeKey: input.dedupeKey, question: input.question });
      return { requestId: `inbox-${inboxAsks.length}`, deduplicated: false };
    }) as unknown as Parameters<typeof assertFlowTriggerConnectionsApproved>[0]["notifyOperator"];

    // Switching on before approval refuses and sends one Inbox card.
    await expect(
      assertFlowTriggerConnectionsApproved({
        workspaceId: WORKSPACE_ID,
        flowName: "morning-sync",
        state: "active",
        requesterAgentId: "worker-a",
        getVaultService: async () => vault,
        notifyOperator,
      }),
    ).rejects.toThrow(/flow_connection_approval_required/);
    expect(inboxAsks).toHaveLength(1);
    expect(inboxAsks[0]?.dedupeKey).toMatch(/^vault-access:/);

    const requestId = inboxAsks[0].dedupeKey!.slice("vault-access:".length);
    await vault.decideAccessRequest(operatorCtx, requestId, { decision: "approve" });

    // After operator approval, switching on passes and ConnectionService allows the flow.
    await expect(
      assertFlowTriggerConnectionsApproved({
        workspaceId: WORKSPACE_ID,
        flowName: "morning-sync",
        state: "active",
        requesterAgentId: "worker-a",
        getVaultService: async () => vault,
        notifyOperator,
      }),
    ).resolves.toBeUndefined();

    const connections = makeConnections();
    await expect(
      connections.runtime.prepareUse({
        connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: accountId },
        capability: "calendar",
        access: "readonly",
        caller: {
          agentId: flowRuntimePrincipalId(WORKSPACE_ID, "morning-sync"),
          projectId: PROJECT_ID,
          sessionKey: "flow-run:run-1",
        },
      }),
    ).resolves.toMatchObject({ status: "ready" });
  });

  it("scopes one yes to one flow and one account so copies and other accounts must ask again", async () => {
    const account1 = await createGoogleAccount({
      title: "Google Workspace 1",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const account2 = await createGoogleAccount({
      title: "Google Workspace 2",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });

    const db = getOrchestrationDb();
    insertAcceptedBuild(db, { id: "build_a", flowName: "daily-brief", itemId: account1 });
    insertAcceptedBuild(db, { id: "build_copy", flowName: "daily-brief-copy", itemId: account1 });

    const principalA = flowRuntimePrincipalId(WORKSPACE_ID, "daily-brief");
    const principalCopy = flowRuntimePrincipalId(WORKSPACE_ID, "daily-brief-copy");

    const requested = await requestFlowConnectionApprovals({
      workspaceId: WORKSPACE_ID,
      flowName: "daily-brief",
      projectId: PROJECT_ID,
      definitions: [
        {
          name: "account",
          connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: account1 },
          capability: "calendar",
        },
      ],
      requesterAgentId: "worker-a",
      getVaultService: async () => vault,
      notifyOperator: (async () => ({ requestId: "inbox-1", deduplicated: false })) as unknown as Parameters<
        typeof requestFlowConnectionApprovals
      >[0]["notifyOperator"],
    });
    expect(requested.pending).toHaveLength(1);
    await vault.decideAccessRequest(operatorCtx, requested.pending[0].requestId, { decision: "approve" });

    const connections = makeConnections();
    const ref1 = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: account1,
    };
    const ref2 = {
      source: "connection" as const,
      provider: "player-one" as const,
      adapter: "google-workspace",
      id: account2,
    };

    // Approved flow works on account1.
    await expect(
      connections.runtime.prepareUse({
        connectionRef: ref1,
        capability: "calendar",
        caller: { agentId: principalA, projectId: PROJECT_ID, sessionKey: "flow-run:a1" },
      }),
    ).resolves.toMatchObject({ status: "ready" });

    // Same flow does NOT get account2.
    await expect(
      connections.runtime.prepareUse({
        connectionRef: ref2,
        capability: "calendar",
        caller: { agentId: principalA, projectId: PROJECT_ID, sessionKey: "flow-run:a2" },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);

    // Copy/rename under a new name does NOT inherit account1's approval.
    await expect(
      connections.runtime.prepareUse({
        connectionRef: ref1,
        capability: "calendar",
        caller: { agentId: principalCopy, projectId: PROJECT_ID, sessionKey: "flow-run:copy1" },
      }),
    ).rejects.toBeInstanceOf(VaultAccessDeniedError);
  });

  it("classifies Google, Microsoft, and Dropbox account scopes fail-closed so writable or unknown scopes never show View only", () => {
    // Google Workspace: only strictly .readonly scopes yield readonly.
    expect(
      googleScopesAccessLevel([
        "openid",
        "https://www.googleapis.com/auth/userinfo.email",
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://www.googleapis.com/auth/gmail.readonly",
      ]),
    ).toBe("readonly");
    expect(
      googleScopesAccessLevel([
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://www.googleapis.com/auth/gmail.send",
      ]),
    ).toBe("readwrite");
    expect(googleScopesAccessLevel(["https://mail.google.com/"])).toBe("readwrite");
    expect(
      googleScopesAccessLevel([
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://www.googleapis.com/auth/drive.file",
      ]),
    ).toBe("readwrite");
    expect(
      googleScopesAccessLevel([
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://www.googleapis.com/auth/admin.directory.user",
      ]),
    ).toBe("readwrite");
    expect(
      googleScopesAccessLevel([
        "https://www.googleapis.com/auth/calendar.readonly",
        "https://example.invalid/custom-scope",
      ]),
    ).toBe("unknown");

    // Microsoft 365 & OneDrive: IMAP/write/create/manage/unknown scopes never yield readonly.
    expect(microsoftScopesAccessLevel(["openid", "offline_access", "User.Read", "Mail.Read"])).toBe("readonly");
    expect(microsoftScopesAccessLevel(["User.Read", "https://outlook.office.com/IMAP.AccessAsUser.All"])).toBe(
      "readwrite",
    );
    expect(microsoftScopesAccessLevel(["User.Read", "Calendars.Create"])).toBe("readwrite");
    expect(microsoftScopesAccessLevel(["User.Read", "Files.ReadWrite.All"])).toBe("readwrite");
    expect(microsoftScopesAccessLevel(["User.Read", "Custom.OpaqueScope"])).toBe("unknown");

    // Dropbox: write scopes yield readwrite; strictly .read scopes yield readonly.
    expect(dropboxScopesAccessLevel(["account_info.read", "files.metadata.read", "files.content.read"])).toBe(
      "readonly",
    );
    expect(dropboxScopesAccessLevel(["account_info.read", "files.content.read", "files.content.write"])).toBe(
      "readwrite",
    );
    expect(dropboxScopesAccessLevel(["account_info.read", "custom_scope"])).toBe("unknown");
  });

  it("caches flow connection access across polls without integration_use audit writes, deduplicates across requesters, and fails closed on Vault error", async () => {
    const accountId = await createGoogleAccount({
      title: "Google Workspace Ops",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    insertAcceptedBuild(getOrchestrationDb(), { id: "build_dedupe", flowName: "ops-sync", itemId: accountId });
    const flowPrincipal = flowRuntimePrincipalId(WORKSPACE_ID, "ops-sync");

    const inboxQuestions: string[] = [];
    const notify = vi.fn(async (input: { question: string; dedupeKey?: string }) => {
      inboxQuestions.push(input.question);
      return { requestId: `inbox-${inboxQuestions.length}`, deduplicated: false };
    }) as unknown as Parameters<typeof requestFlowConnectionApprovals>[0]["notifyOperator"];

    // Request without explicit requesterAgentId attributes to the flow principal (not "main"),
    // uses the human account title (not UUID), and puts no quotes around the flow name.
    const first = await requestFlowConnectionApprovals({
      workspaceId: WORKSPACE_ID,
      flowName: "ops-sync",
      projectId: PROJECT_ID,
      definitions: [
        {
          name: "account",
          connectionRef: { source: "connection", provider: "player-one", adapter: "google-workspace", id: accountId },
          capability: "calendar",
        },
      ],
      getVaultService: async () => vault,
      notifyOperator: notify,
    });
    expect(first.pending).toHaveLength(1);
    expect(inboxQuestions[0]).toContain("Google Workspace Ops");
    expect(inboxQuestions[0]).not.toContain(accountId);
    expect(inboxQuestions[0]).not.toContain('"ops-sync"');

    // A second request from a different agent for the same flow+account deduplicates to the same pending request.
    const second = await vault.requestAccess(workerCtx, {
      itemId: accountId,
      target: { principalType: "agent", principalId: flowPrincipal, projectId: PROJECT_ID },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Second request",
    });
    expect(second.status).toBe("pending");
    if (second.status === "pending") {
      expect(second.request.id).toBe(first.pending[0].requestId);
    }

    // Repeated operator list polls use cached access level and write zero integration_use audit rows.
    const poll1 = await vault.listAccessRequests(operatorCtx, { status: "pending" });
    const poll2 = await vault.listAccessRequests(operatorCtx, { status: "pending" });
    expect(poll1.find((r) => r.id === first.pending[0].requestId)?.flowConnection).toEqual({
      flow: "ops-sync",
      access: "readwrite",
    });
    expect(poll2.find((r) => r.id === first.pending[0].requestId)?.flowConnection).toEqual({
      flow: "ops-sync",
      access: "readwrite",
    });
    const integrationAudits = store
      .listAudit(100)
      .filter((entry) => entry.itemId === accountId && entry.action === "integration_use");
    expect(integrationAudits).toEqual([]);

    // Trigger activation check fails closed if Vault throws.
    await expect(
      assertFlowTriggerConnectionsApproved({
        workspaceId: WORKSPACE_ID,
        flowName: "ops-sync",
        state: "active",
        getVaultService: async () => {
          throw new Error("vault locked");
        },
      }),
    ).rejects.toThrow(/flow_connection_approval_unavailable/);
  });

  it("does not cache unknown access from a retired flow over another live flow sharing the same account, and preserves access on post-restart deny", async () => {
    const accountId = await createGoogleAccount({
      title: "Google Workspace Shared Account",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    const db = getOrchestrationDb();
    insertAcceptedBuild(db, { id: "build_flow_a", flowName: "flow-retired", itemId: accountId });
    insertAcceptedBuild(db, { id: "build_flow_b", flowName: "flow-live", itemId: accountId });

    const reqA = await vault.requestAccess(workerCtx, {
      itemId: accountId,
      target: {
        principalType: "agent",
        principalId: flowRuntimePrincipalId(WORKSPACE_ID, "flow-retired"),
        projectId: PROJECT_ID,
      },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Flow A",
    });
    const reqB = await vault.requestAccess(workerCtx, {
      itemId: accountId,
      target: {
        principalType: "agent",
        principalId: flowRuntimePrincipalId(WORKSPACE_ID, "flow-live"),
        projectId: PROJECT_ID,
      },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Flow B",
    });
    expect(reqA.status).toBe("pending");
    expect(reqB.status).toBe("pending");
    if (reqA.status !== "pending" || reqB.status !== "pending") {
      throw new Error("expected pending requests");
    }

    // Retire flow A so its lookup returns null, then spin up a fresh VaultService
    // (simulating a gateway restart with an empty in-memory cache).
    db.prepare("UPDATE flow_builds SET retiredAt = ? WHERE id = ?").run("2026-12-24T01:00:00.000Z", "build_flow_a");
    const restartedVault = new VaultService({ store });
    await restartedVault.initialize();
    unregisterLookup?.();
    unregisterLookup = registerVaultFlowConnectionLookup((principal) =>
      lookupFlowConnectionFacts(principal, { getVaultService: async () => restartedVault }),
    );

    // Listing both pending requests must report "unknown" for the retired flow
    // without affecting the live flow's "readwrite" access level.
    const listed = await restartedVault.listAccessRequests(operatorCtx, { status: "pending" });
    expect(listed.find((r) => r.id === reqA.request.id)?.flowConnection).toEqual({
      flow: "flow-retired",
      access: "unknown",
    });
    expect(listed.find((r) => r.id === reqB.request.id)?.flowConnection).toEqual({
      flow: "flow-live",
      access: "readwrite",
    });

    // Simulate a second restart (cold cache) and deny directly without polling
    // listAccessRequests first: the resolved notice still carries "readwrite".
    const restartedForDeny = new VaultService({ store });
    await restartedForDeny.initialize();
    unregisterLookup?.();
    unregisterLookup = registerVaultFlowConnectionLookup((principal) =>
      lookupFlowConnectionFacts(principal, { getVaultService: async () => restartedForDeny }),
    );
    const emitted: Array<{ flowConnection?: { flow: string; access: FlowConnectionAccessLevel } }> = [];
    const unregisterEmitters = registerVaultApprovalEmitters({
      appendPassive: async () => undefined,
      deliverTurn: async (params) => {
        emitted.push(params.input.data as { flowConnection?: { flow: string; access: FlowConnectionAccessLevel } });
      },
    });
    try {
      await restartedForDeny.decideAccessRequest(operatorCtx, reqB.request.id, { decision: "deny" });
      await vi.waitFor(() => expect(emitted).toHaveLength(1));
      expect(emitted[0]?.flowConnection).toEqual({ flow: "flow-live", access: "readwrite" });
    } finally {
      unregisterEmitters();
    }
  });

  it("awaits registered unlock hooks before getVaultService resolves to concurrent callers", async () => {
    const hookEvents: string[] = [];
    let releaseHook!: () => void;
    const hookGate = new Promise<void>((resolve) => {
      releaseHook = resolve;
    });
    const unregisterHook = registerVaultUnlockedHook(async () => {
      hookEvents.push("hook:start");
      // Re-entering getVaultService inside the hook must resolve without deadlocking.
      const scoped = await getVaultService();
      expect(scoped).toBeDefined();
      await hookGate;
      hookEvents.push("hook:done");
    });

    setVaultRuntimeOptionsForTests({
      dbPath: path.join(root, "unlock-race.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
        protection: "memory",
      }),
    });
    try {
      const caller1 = getVaultService().then(() => {
        hookEvents.push("caller1:resolved");
      });
      const caller2 = getVaultService().then(() => {
        hookEvents.push("caller2:resolved");
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(hookEvents).toEqual(["hook:start"]);
      releaseHook();
      await Promise.all([caller1, caller2]);
      expect(hookEvents[0]).toBe("hook:start");
      expect(hookEvents[1]).toBe("hook:done");
      expect(hookEvents.slice(2).toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))).toEqual([
        "caller1:resolved",
        "caller2:resolved",
      ]);
    } finally {
      unregisterHook();
      closeVaultRuntimeForTests();
    }
  });

  it("normalizes whitespace-padded flow principal IDs before checking non-operator grant rules", async () => {
    const ownerItem = await vault.createItem(workerCtx, {
      metadata: {
        kind: "api-key",
        title: "Owner-managed API key",
        tags: [],
        aliases: [],
      },
      material: Buffer.from("owner-managed-value"),
    });
    const accountId = await createGoogleAccount({
      title: "Google Workspace Padded",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    await vault.grantItem(operatorCtx, {
      itemId: accountId,
      principalType: "agent",
      principalId: "worker-a",
      projectId: PROJECT_ID,
      actions: ["discover", "use", "share"],
    });

    const paddedPrincipal = `  ${flowRuntimePrincipalId(WORKSPACE_ID, "padded-flow")}  `;
    await expect(
      vault.grantItem(workerCtx, {
        itemId: ownerItem.id,
        principalType: "agent",
        principalId: paddedPrincipal,
        projectId: PROJECT_ID,
        actions: ["discover", "use"],
      }),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "principal_operator_required",
    });

    await expect(
      vault.grantItem(workerCtx, {
        itemId: accountId,
        principalType: "agent",
        principalId: paddedPrincipal,
        projectId: PROJECT_ID,
        actions: ["discover", "use"],
      }),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "principal_operator_required",
    });

    expect(
      store
        .listGrants(ownerItem.id)
        .filter((grant) => grant.principalId === flowRuntimePrincipalId(WORKSPACE_ID, "padded-flow")),
    ).toEqual([]);
    expect(
      store
        .listGrants(accountId)
        .filter((grant) => grant.principalId === flowRuntimePrincipalId(WORKSPACE_ID, "padded-flow")),
    ).toEqual([]);
  });

  it("requires verified connected-account provenance, matches declared adapters, and classifies access from item provenance", async () => {
    const llmOAuthItem = await vault.createItem(operatorCtx, {
      initialAccess: "none",
      metadata: {
        kind: "oauth-bundle",
        title: "Provider OAuth credential",
        tags: ["openai-codex"],
        aliases: [],
        provenance: { sourceType: "auth-profile", provider: "openai-codex" },
      },
      material: Buffer.from(JSON.stringify({ access: "token" })),
    });
    const writableAccount = await createGoogleAccount({
      title: "Google Workspace Verified",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });

    const db = getOrchestrationDb();
    insertAcceptedBuild(db, {
      id: "build_non_conn_oauth",
      flowName: "non-conn-flow",
      itemId: llmOAuthItem.id,
      adapter: "google-workspace",
    });
    insertAcceptedBuild(db, {
      id: "build_duplicate_mismatch",
      flowName: "dup-adapter-flow",
      itemId: writableAccount,
      bindings: [
        { name: "primary", adapter: "google-workspace", itemId: writableAccount },
        { name: "shadow", adapter: "unknown-adapter", itemId: writableAccount },
      ],
    });

    // Non-connected-account oauth-bundle is rejected.
    await expect(
      vault.requestAccess(workerCtx, {
        itemId: llmOAuthItem.id,
        target: {
          principalType: "agent",
          principalId: flowRuntimePrincipalId(WORKSPACE_ID, "non-conn-flow"),
          projectId: PROJECT_ID,
        },
        effect: "allow",
        actions: ["discover", "use"],
      }),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "flow_connection_item_not_connected",
    });

    // Even when a build adds a second binding with a mismatched adapter string,
    // lookup classifies access strictly from the item's own provenance ("readwrite"),
    // and requestAccess rejects the adapter mismatch.
    const dupFacts = await lookupFlowConnectionFacts(
      { workspaceId: WORKSPACE_ID, flowName: "dup-adapter-flow" },
      { getVaultService: async () => vault },
    );
    expect(dupFacts?.accountAccessByItemId?.[writableAccount]).toBe("readwrite");
    expect(dupFacts?.connectionAdaptersByItemId?.[writableAccount]).toEqual(["google-workspace", "unknown-adapter"]);

    await expect(
      vault.requestAccess(workerCtx, {
        itemId: writableAccount,
        target: {
          principalType: "agent",
          principalId: flowRuntimePrincipalId(WORKSPACE_ID, "dup-adapter-flow"),
          projectId: PROJECT_ID,
        },
        effect: "allow",
        actions: ["discover", "use"],
      }),
    ).rejects.toMatchObject({
      name: "VaultAccessDeniedError",
      reason: "flow_connection_item_mismatch",
    });
  });

  it("carries itemProjectId on listed requests and cross-project approval entries", async () => {
    const accountId = await createGoogleAccount({
      title: "Project Ops Account",
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    });
    const otherProjectId = "project-other";
    insertAcceptedBuild(getOrchestrationDb(), {
      id: "build_cross_proj",
      flowName: "cross-proj-flow",
      itemId: accountId,
      executionProjectId: otherProjectId,
    });

    const otherProjectWorker: VaultAuthorizationContext = {
      ...workerCtx,
      projectId: otherProjectId,
    };
    const requested = await vault.requestAccess(otherProjectWorker, {
      itemId: accountId,
      target: {
        principalType: "agent",
        principalId: flowRuntimePrincipalId(WORKSPACE_ID, "cross-proj-flow"),
        projectId: otherProjectId,
      },
      effect: "allow",
      actions: ["discover", "use"],
      reason: "Cross-project flow read",
    });
    expect(requested.status).toBe("pending");
    if (requested.status !== "pending") {
      throw new Error("expected pending request");
    }

    const listed = await vault.listAccessRequests(operatorCtx, { status: "pending" });
    const row = listed.find((entry) => entry.id === requested.request.id);
    expect(row?.itemProjectId).toBe(PROJECT_ID);
    expect(row?.target.projectId).toBe(otherProjectId);

    const crossEntry = buildVaultApprovalEntryData({
      event: "requested",
      request: requested.request,
      itemName: "Project Ops Account",
      itemKind: "oauth-bundle",
      itemProjectId: PROJECT_ID,
      flowConnectionAccess: row?.flowConnection?.access,
    });
    expect(crossEntry.itemProjectId).toBe(PROJECT_ID);

    const sameEntry = buildVaultApprovalEntryData({
      event: "requested",
      request: {
        ...requested.request,
        target: { ...requested.request.target, projectId: PROJECT_ID },
      },
      itemName: "Project Ops Account",
      itemKind: "oauth-bundle",
      itemProjectId: PROJECT_ID,
      flowConnectionAccess: "readonly",
    });
    expect(sameEntry.itemProjectId).toBeUndefined();
  });

  it("checks connected-account approvals for every distinct flow in enableHeldFlowTriggers before enabling any", async () => {
    const subscriptions: FlowTriggerSubscription[] = [
      {
        id: "sub-flow-a",
        subscriptionId: "sub-flow-a",
        flowName: "flow-a",
        flowPath: "/flows/flow-a/FLOW.md",
        workspaceId: WORKSPACE_ID,
        type: "schedule",
        state: "disabled",
        declaration: { type: "schedule", cron: "0 * * * *" },
        registeredAt: 1,
        fireCount: 0,
        nextFireAt: null,
      },
      {
        id: "sub-flow-b",
        subscriptionId: "sub-flow-b",
        flowName: "flow-b",
        flowPath: "/flows/flow-b/FLOW.md",
        workspaceId: WORKSPACE_ID,
        type: "schedule",
        state: "disabled",
        declaration: { type: "schedule", cron: "0 * * * *" },
        registeredAt: 1,
        fireCount: 0,
        nextFireAt: null,
      },
    ];
    const checked: string[] = [];
    const enabledStates: string[] = [];

    await expect(
      enableHeldFlowTriggers(`${WORKSPACE_ID}/flow-a`, ["sub-flow-a", "sub-flow-b"], {
        getAllFlowTriggerSubscriptions: async () => subscriptions,
        assertFlowTriggerConnectionsApproved: async (params) => {
          checked.push(`${params.workspaceId}:${params.flowName}`);
          if (params.flowName === "flow-b") {
            throw new Error("flow_connection_approval_required");
          }
        },
        setFlowTriggerState: (params) => {
          enabledStates.push(params.subscription.id);
          return { ...params.subscription, state: params.state };
        },
      }),
    ).rejects.toThrow(/flow_connection_approval_required/);

    expect(checked).toEqual([`${WORKSPACE_ID}:flow-a`, `${WORKSPACE_ID}:flow-b`]);
    expect(enabledStates).toEqual([]);

    checked.length = 0;
    const enabledBoth = await enableHeldFlowTriggers(`${WORKSPACE_ID}/flow-a`, ["sub-flow-a", "sub-flow-b"], {
      getAllFlowTriggerSubscriptions: async () => subscriptions,
      assertFlowTriggerConnectionsApproved: async (params) => {
        checked.push(`${params.workspaceId}:${params.flowName}`);
      },
      setFlowTriggerState: (params) => {
        enabledStates.push(params.subscription.id);
        return { ...params.subscription, state: params.state };
      },
    });
    expect(checked).toEqual([`${WORKSPACE_ID}:flow-a`, `${WORKSPACE_ID}:flow-b`]);
    expect(enabledBoth).toEqual(["sub-flow-a", "sub-flow-b"]);
    expect(enabledStates).toEqual(["sub-flow-a", "sub-flow-b"]);
  });

  it("refuses approval requests and operator notifications from sandboxed or passthrough callers", async () => {
    const accountId = await createGoogleAccount({
      title: "Google Workspace Restricted",
      scopes: ["https://www.googleapis.com/auth/calendar"],
    });
    insertAcceptedBuild(getOrchestrationDb(), {
      id: "build_restricted_caller",
      flowName: "restricted-flow",
      itemId: accountId,
    });

    const notify = vi.fn(async () => ({ requestId: "inbox-nope", deduplicated: false })) as unknown as Parameters<
      typeof requestFlowConnectionApprovals
    >[0]["notifyOperator"];
    const defs = [
      {
        name: "account",
        connectionRef: {
          source: "connection" as const,
          provider: "player-one" as const,
          adapter: "google-workspace",
          id: accountId,
        },
        capability: "calendar",
      },
    ];

    const sandboxedResult = await requestFlowConnectionApprovals({
      workspaceId: WORKSPACE_ID,
      flowName: "restricted-flow",
      projectId: PROJECT_ID,
      definitions: defs,
      requesterAgentId: "worker-a",
      sandboxed: true,
      getVaultService: async () => vault,
      notifyOperator: notify,
    });
    expect(sandboxedResult.pending).toEqual([]);
    expect(sandboxedResult.errors).toHaveLength(1);

    const passthroughResult = await requestFlowConnectionApprovals({
      workspaceId: WORKSPACE_ID,
      flowName: "restricted-flow",
      projectId: PROJECT_ID,
      definitions: defs,
      requesterAgentId: "passthrough",
      getVaultService: async () => vault,
      notifyOperator: notify,
    });
    expect(passthroughResult.pending).toEqual([]);
    expect(passthroughResult.errors).toHaveLength(1);

    await expect(
      assertFlowTriggerConnectionsApproved({
        workspaceId: WORKSPACE_ID,
        flowName: "restricted-flow",
        state: "active",
        requesterAgentId: "worker-a",
        sandboxed: true,
        getVaultService: async () => vault,
        notifyOperator: notify,
      }),
    ).rejects.toThrow(/flow_connection_approval_required/);

    expect(notify).not.toHaveBeenCalled();
    expect(store.listAccessRequests({ itemId: accountId })).toEqual([]);
  });

  it("evicts flow connection access cache on item replacement and initialize, and re-initializes service on Vault re-unlock", async () => {
    const accountId = await createGoogleAccount({
      title: "Google Workspace Rotating",
      scopes: ["https://www.googleapis.com/auth/calendar.readonly"],
    });
    insertAcceptedBuild(getOrchestrationDb(), {
      id: "build_rotate_cache",
      flowName: "rotate-flow",
      itemId: accountId,
    });
    const requested = await vault.requestAccess(workerCtx, {
      itemId: accountId,
      target: {
        principalType: "agent",
        principalId: flowRuntimePrincipalId(WORKSPACE_ID, "rotate-flow"),
        projectId: PROJECT_ID,
      },
      effect: "allow",
      actions: ["discover", "use"],
    });
    expect(requested.status).toBe("pending");
    if (requested.status !== "pending") {
      throw new Error("expected pending request");
    }

    const beforeRotate = await vault.listAccessRequests(operatorCtx, { status: "pending" });
    expect(beforeRotate.find((r) => r.id === requested.request.id)?.flowConnection?.access).toBe("readonly");

    // Rotate the item's bundle to writable scopes; the cache for the old version must not stick.
    const current = await vault.getManagedItem(operatorCtx, accountId);
    await vault.replaceItem(operatorCtx, accountId, {
      metadata: current.metadata,
      material: serializeGoogleWorkspaceOAuthBundle({
        clientId: "client-id",
        clientSecret: "client-secret", // secret-scan-ok: fixture
        refreshToken: "refresh-token-2", // secret-scan-ok: fixture
        scopes: ["https://www.googleapis.com/auth/calendar"],
      }),
    });
    const afterRotate = await vault.listAccessRequests(operatorCtx, { status: "pending" });
    expect(afterRotate.find((r) => r.id === requested.request.id)?.flowConnection?.access).toBe("readwrite");

    // Re-initializing VaultService clears cached access levels so the next list re-inspects.
    const inspectSpy = vi.spyOn(vault, "inspectConnectedAccountMaterial");
    await vault.listAccessRequests(operatorCtx, { status: "pending" });
    expect(inspectSpy).not.toHaveBeenCalled();
    await vault.initialize();
    await vault.listAccessRequests(operatorCtx, { status: "pending" });
    expect(inspectSpy).toHaveBeenCalledTimes(1);
    inspectSpy.mockRestore();

    // Re-unlocking when runtimeState.service already exists must re-initialize before running unlock hooks.
    const savedEnv = {
      keyFile: process.env.PLAYER_ONE_VAULT_KEY_FILE,
      key: process.env.PLAYER_ONE_VAULT_KEY,
      keyId: process.env.PLAYER_ONE_VAULT_KEY_ID,
      allowEnv: process.env.PLAYER_ONE_VAULT_ALLOW_ENV_KEY,
    };
    const rawKey = Buffer.alloc(32, 11);
    const events: string[] = [];
    let unregisterHook: (() => void) | undefined;
    try {
      delete process.env.PLAYER_ONE_VAULT_KEY_FILE;
      process.env.PLAYER_ONE_VAULT_ALLOW_ENV_KEY = "1";
      process.env.PLAYER_ONE_VAULT_KEY_ID = "reunlock-key";
      process.env.PLAYER_ONE_VAULT_KEY = rawKey.toString("base64url"); // secret-scan-ok: fixture

      setVaultRuntimeOptionsForTests({
        dbPath: path.join(root, "reunlock.db"),
        keyProvider: new StaticVaultKeyProvider({
          activeKeyId: "reunlock-key",
          keys: { "reunlock-key": rawKey },
          protection: "environment",
          name: "environment-key-ring",
        }),
      });
      const existingService = await getVaultService();
      const origInit = Reflect.get(VaultService.prototype, "initialize") as (this: VaultService) => Promise<void>;
      vi.spyOn(existingService, "initialize").mockImplementation(async () => {
        events.push("service:initialize");
        await origInit.call(existingService);
      });
      unregisterHook = registerVaultUnlockedHook(() => {
        events.push("hook:ran");
      });

      const status = await reloadVaultKeyProviderFromEnvironment();
      expect(status.state).toBe("unlocked");
      expect(events).toEqual(["service:initialize", "hook:ran"]);
    } finally {
      unregisterHook?.();
      closeVaultRuntimeForTests();
      if (savedEnv.keyFile === undefined) {
        delete process.env.PLAYER_ONE_VAULT_KEY_FILE;
      } else {
        process.env.PLAYER_ONE_VAULT_KEY_FILE = savedEnv.keyFile;
      }
      if (savedEnv.key === undefined) {
        delete process.env.PLAYER_ONE_VAULT_KEY;
      } else {
        process.env.PLAYER_ONE_VAULT_KEY = savedEnv.key;
      }
      if (savedEnv.keyId === undefined) {
        delete process.env.PLAYER_ONE_VAULT_KEY_ID;
      } else {
        process.env.PLAYER_ONE_VAULT_KEY_ID = savedEnv.keyId;
      }
      if (savedEnv.allowEnv === undefined) {
        delete process.env.PLAYER_ONE_VAULT_ALLOW_ENV_KEY;
      } else {
        process.env.PLAYER_ONE_VAULT_ALLOW_ENV_KEY = savedEnv.allowEnv;
      }
    }
  });
});
