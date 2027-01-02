import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { onArcChanged } from "../../arc-live/events.js";
import { GATEWAY_CLIENT_IDS } from "../../gateway/protocol/client-info.js";
import { operatorHandlers } from "../../gateway/server-methods/operator.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  clearNotificationChannelsForTests,
  createWebUiNotificationChannel,
  registerNotificationChannel,
} from "../../notifications/index.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../../player-one-db/orchestration-store.js";
import { getOrchestrationDb } from "../../player-one-db/orchestration-store.js";
import { createProject, setSessionProjectId } from "../../projects/store.js";
import {
  askOperator,
  cancelOperatorRequestByDedupeKey,
  clearOperatorChannelAdapters,
  getOperatorRequest,
  markOperatorNoticesRead,
  setOperatorConfigReader,
  setOperatorOutboundSender,
  stopOperatorDeadlineTimer,
} from "./registry.js";

const mockVaultService = {
  requestAccess: vi.fn(),
  checkItemAccess: vi.fn(),
  authorizeCapability: vi.fn(),
  requestCapabilityAccess: vi.fn(),
};

vi.mock("../../vault/runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../vault/runtime.js")>()),
  getVaultService: async () => mockVaultService,
}));

const { createOcVaultTool } = await import("../../agents/tools/oc-vault-tool.js");
const { checkVaultExecProcessInspection } = await import("../../vault/exec-use.js");

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_PATH = path.resolve(HERE, "../../../test/fixtures/operator-inbox-vault-requests.json");
const FIXTURE = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as Record<string, Record<string, unknown>>;

const FIXED_TIME = "2026-12-22T08:42:00.000Z";
const CHAT_KEY = "agent:worker-a:aa:chat-1";

const OPERATOR_CLIENT = {
  connect: {
    role: "operator",
    scopes: ["operator.admin", "operator.write"],
    client: {
      id: GATEWAY_CLIENT_IDS.CONTROL_UI,
      mode: "webchat",
      version: "1.0.0",
      platform: "web",
    },
  },
} as GatewayClient;

async function callInboxList(params: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
  let result: { ok: boolean; payload: Record<string, unknown> } = { ok: false, payload: {} };
  await operatorHandlers["operator.inboxList"]({
    req: { type: "req", id: "req-vault-inbox", method: "operator.inboxList", params },
    params,
    client: OPERATOR_CLIENT,
    isWebchatConnect: () => false,
    respond: (ok, payload) => {
      result = { ok, payload: (payload ?? {}) as Record<string, unknown> };
    },
    context: {} as never,
  });
  expect(result.ok).toBe(true);
  return (result.payload.requests as Array<Record<string, unknown>>) ?? [];
}

function normaliseRow(row: Record<string, unknown>, opts: { id: string; projectId: string }): Record<string, unknown> {
  const clone = JSON.parse(JSON.stringify(row)) as Record<string, unknown>;
  clone.id = opts.id;
  clone.token = "<token>";
  if (typeof clone.createdAt === "string") {
    clone.createdAt = FIXED_TIME;
  }
  if (typeof clone.updatedAt === "string") {
    clone.updatedAt = FIXED_TIME;
  }
  if (typeof clone.cancelledAt === "string") {
    clone.cancelledAt = FIXED_TIME;
  }
  if (typeof clone.projectId === "string") {
    clone.projectId = "proj-billing";
  }
  if (typeof clone.recipientContactId === "string") {
    clone.recipientContactId = "contact-owner";
  }
  if (Array.isArray(clone.tags)) {
    clone.tags = clone.tags.map((tag) => (tag === `project:${opts.projectId}` ? "project:proj-billing" : tag));
  }
  if (typeof clone.context === "string") {
    clone.context = clone.context.replaceAll(opts.projectId, "proj-billing");
  }
  return clone;
}

describe("Vault requests in operator.inboxList", () => {
  const previousListenUrl = process.env.PLAYER_ONE_GATEWAY_LISTEN_URL;

  beforeEach(() => {
    process.env.PLAYER_ONE_GATEWAY_LISTEN_URL = "https://arc.example.test";
    closeOrchestrationDb();
    closePlayerOneDb();
    setOrchestrationDbPathForTests(":memory:");
    setPlayerOneDbPathForTests(":memory:");
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    registerNotificationChannel(
      createWebUiNotificationChannel({ emitAlert: () => undefined, hasConnectedBrowser: () => false }),
    );
    setOperatorConfigReader(() => ({ channels: {}, routing: {} }));
    setOperatorOutboundSender(async () => ({ ok: true }));
    vi.clearAllMocks();
  });

  afterEach(() => {
    stopOperatorDeadlineTimer();
    clearOperatorChannelAdapters();
    clearNotificationChannelsForTests();
    closeOrchestrationDb();
    closePlayerOneDb();
    if (previousListenUrl === undefined) {
      delete process.env.PLAYER_ONE_GATEWAY_LISTEN_URL;
    } else {
      process.env.PLAYER_ONE_GATEWAY_LISTEN_URL = previousListenUrl;
    }
  });

  it("writes real access and capability requests, reads them back via operator.inboxList matching the shared fixture, and never exposes dedupeKey", async () => {
    const project = createProject({ name: "Billing" });
    setSessionProjectId(CHAT_KEY, project.id);

    // 1. Write a real Vault access request through oc-vault-tool.ts.
    mockVaultService.checkItemAccess.mockResolvedValue({
      allowed: false,
      item: { id: "item-1", title: "Stripe key" },
    });
    mockVaultService.requestAccess.mockResolvedValue({
      status: "pending",
      request: {
        id: "vreq-access-1",
        target: { principalType: "agent", principalId: "worker-a", projectId: project.id },
        effect: "allow",
        actions: ["discover", "use"],
        reason: "call the billing API",
      },
    });
    const vaultTool = createOcVaultTool(
      {
        agentId: "worker-a",
        sessionKey: CHAT_KEY,
        projectId: project.id,
        config: { agents: { list: [{ id: "worker-a" }] } },
      } as never,
      { notifyOperator: askOperator, resolveProjectId: () => project.id },
    );
    expect(vaultTool).not.toBeNull();
    await vaultTool!.execute("call-1", {
      action: "access_request",
      ref: { source: "vault", provider: "player-one", id: "item-1" },
      access: "use",
      reason: "call the billing API",
    });

    // 2. Write a real Vault capability request through exec-use.ts (notifyCapabilityRequest).
    mockVaultService.authorizeCapability.mockResolvedValue(false);
    mockVaultService.requestCapabilityAccess.mockResolvedValue({
      status: "pending",
      request: {
        id: "vreq-cap-1",
        capabilityId: "capability:process-inspection",
        requester: { principalType: "agent", principalId: "worker-a", projectId: project.id },
        target: { principalType: "agent", principalId: "worker-a", projectId: project.id },
        reason: "Reads another process's /proc entry",
        status: "pending",
        createdAt: 1,
        expiresAt: 2,
      },
    });
    await checkVaultExecProcessInspection(
      {
        agentId: "worker-a",
        sessionKey: CHAT_KEY,
        workspaceDir: "/workspace/worker-a",
        reason: "Reads another process's /proc entry",
      },
      { getService: async () => mockVaultService as never, notifyOperator: askOperator },
    );

    // 3. Write an ordinary entry (with a non-vault dedupeKey) to verify no vaultRequest and no dedupeKey.
    await askOperator({
      question: "Should we deploy now?",
      source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
      urgency: "normal",
      expectReply: true,
      dedupeKey: "ordinary:deploy-1",
    });

    const waiting = await callInboxList({ projectId: project.id, view: "waiting" });
    expect(waiting).toHaveLength(3);

    // No reply ever exposes the stored dedupeKey.
    for (const row of waiting) {
      expect(row).not.toHaveProperty("dedupeKey");
    }

    const ordinaryRow = waiting.find((row) => row.question === "Should we deploy now?");
    expect(ordinaryRow).toBeDefined();
    expect(ordinaryRow).not.toHaveProperty("vaultRequest");

    const accessRow = waiting.find(
      (row) => (row.vaultRequest as { kind?: string; id?: string } | undefined)?.kind === "access",
    );
    const capRow = waiting.find(
      (row) => (row.vaultRequest as { kind?: string; id?: string } | undefined)?.kind === "capability",
    );
    expect(accessRow).toBeDefined();
    expect(capRow).toBeDefined();

    expect(normaliseRow(accessRow!, { id: "op-vault-access-1", projectId: project.id })).toEqual(FIXTURE.accessPending);
    expect(normaliseRow(capRow!, { id: "op-vault-cap-1", projectId: project.id })).toEqual(FIXTURE.capabilityPending);

    // 4. Approve the access request and deny the capability request, then read History back via operator.inboxList.
    await cancelOperatorRequestByDedupeKey({
      dedupeKey: "vault-access:vreq-access-1",
      reason: "access_request_approve",
    });
    await cancelOperatorRequestByDedupeKey({
      dedupeKey: "vault-capability:vreq-cap-1",
      reason: "capability_request_deny",
    });

    const history = await callInboxList({ projectId: project.id, view: "history" });
    for (const row of history) {
      expect(row).not.toHaveProperty("dedupeKey");
    }

    const accessHist = history.find(
      (row) => (row.vaultRequest as { kind?: string; id?: string } | undefined)?.kind === "access",
    );
    const capHist = history.find(
      (row) => (row.vaultRequest as { kind?: string; id?: string } | undefined)?.kind === "capability",
    );
    expect(accessHist).toBeDefined();
    expect(capHist).toBeDefined();

    expect(normaliseRow(accessHist!, { id: "op-vault-access-1", projectId: project.id })).toEqual(
      FIXTURE.accessApprovedHistory,
    );
    expect(normaliseRow(capHist!, { id: "op-vault-cap-1", projectId: project.id })).toEqual(
      FIXTURE.capabilityDeniedHistory,
    );
  });

  it("persists read and mark-unread state for new and legacy Vault requests and emits inbox change events", async () => {
    const events: unknown[] = [];
    const off = onArcChanged((event) => events.push(event));
    try {
      const fresh = await askOperator({
        question: "Approve Vault key?",
        source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
        expectReply: false,
        action: { kind: "open_path", path: "/manage/vault?request=vreq-read-1", label: "Review in Vault" },
        dedupeKey: "vault-access:vreq-read-1",
      });
      expect(getOperatorRequest(fresh.requestId)?.unread).toBe(true);

      events.length = 0;
      expect(markOperatorNoticesRead([fresh.requestId])).toEqual({ marked: 1 });
      const afterRead = getOperatorRequest(fresh.requestId);
      expect(afterRead?.unread).toBeUndefined();
      expect(afterRead?.readAt).toBeTruthy();
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));

      // Mark unread flips it back to unread and announces.
      events.length = 0;
      expect(markOperatorNoticesRead([fresh.requestId], { unread: true })).toEqual({ marked: 1, skipped: [] });
      expect(getOperatorRequest(fresh.requestId)?.unread).toBe(true);
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));

      // Legacy pending Vault row with noticeUnread = NULL is stamped readAt and marked read on click.
      const legacy = await askOperator({
        question: "Approve legacy Vault key?",
        source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
        expectReply: false,
        action: { kind: "open_path", path: "/manage/vault?request=vreq-legacy-1", label: "Review in Vault" },
        dedupeKey: "vault-capability:vreq-legacy-1",
      });
      const db = getOrchestrationDb();
      db.prepare("UPDATE operator_requests SET noticeUnread = NULL, readAt = NULL WHERE id = ?").run(legacy.requestId);
      events.length = 0;
      expect(markOperatorNoticesRead([legacy.requestId])).toEqual({ marked: 1 });
      const afterLegacy = getOperatorRequest(legacy.requestId);
      expect(afterLegacy?.unread).toBeUndefined();
      expect(afterLegacy?.readAt).toBeTruthy();
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));

      // Settled non-Vault info row also emits arc.changed so other open browsers update without a reload.
      const info = await askOperator({
        question: "Daily summary ready",
        source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
        expectReply: false,
      });
      db.prepare(
        "UPDATE operator_requests SET status = 'cancelled', cancelReason = 'notify_only', noticeUnread = 1, readAt = NULL WHERE id = ?",
      ).run(info.requestId);
      events.length = 0;
      expect(markOperatorNoticesRead([info.requestId])).toEqual({ marked: 1 });
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));

      // Non-Vault row with updatedMark = 1 and NULL noticeUnread keeps noticeUnread NULL and readAt NULL, and announces.
      const updated = await askOperator({
        question: "Updated task entry",
        source: { kind: "agent", agentId: "worker-a", sessionKey: CHAT_KEY },
        expectReply: true,
      });
      db.prepare("UPDATE operator_requests SET noticeUnread = NULL, readAt = NULL, updatedMark = 1 WHERE id = ?").run(
        updated.requestId,
      );
      events.length = 0;
      expect(markOperatorNoticesRead([updated.requestId])).toEqual({ marked: 1 });
      const updatedRow = db
        .prepare("SELECT noticeUnread, readAt, updatedMark FROM operator_requests WHERE id = ?")
        .get(updated.requestId) as {
        noticeUnread: number | null;
        readAt: string | null;
        updatedMark: number | null;
      };
      expect(updatedRow).toEqual({ noticeUnread: null, readAt: null, updatedMark: 0 });
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));

      // Non-Vault mark-unread also emits arc.changed so other open browsers stay in sync.
      events.length = 0;
      expect(markOperatorNoticesRead([updated.requestId], { unread: true })).toEqual({ marked: 1, skipped: [] });
      expect(events).toContainEqual(expect.objectContaining({ what: "inbox", reason: "question" }));
    } finally {
      off();
    }
  });
});
