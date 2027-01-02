/**
 * Tier: gateway unit (`vitest.gateway.config.ts`).
 *
 * Verifies owner-only visibility for account, connection, sign-in, plan-usage,
 * and agent confirmation system entries across transcript readers, live
 * broadcasts, sandboxed history reads, model context preparation, and
 * Player One plan usage notices.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it, vi } from "vitest";
import {
  maybeNotifyPlayerOnePlanUsage,
  type PlayerOnePlanUsageNoticeDeps,
} from "../agents/providers/player-one-plan-usage-notice.js";
import {
  finalizeSystemMessagesForModel,
  isPlanUsageNoticeMessage,
  prepareSystemMessagesForModel,
} from "../agents/system-message-context.js";
import { historyForSandboxedReader } from "../agents/tools/sessions-history-format.js";
import { createSessionsHistoryTool } from "../agents/tools/sessions-history-tool.js";
import { attachRecentMessages } from "../agents/tools/sessions-list-row.js";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import {
  filterTranscriptMessageForNonOwner,
  filterTranscriptMessageForOutsideReader,
  filterTranscriptMessagesForNonOwner,
  isNonOwnerHiddenSystemEntry,
  isOutsideTurnHiddenSystemEntry,
} from "../sessions/owner-failure-redaction.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import {
  filterMessagesForClient,
  isCardOnlyBroadcastEvent,
  redactBroadcastEventForNonOwner,
} from "./owner-failure-visibility.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";

function makeClient(
  role: string,
  scopes: string[],
  opts?: { connId?: string; internal?: Record<string, unknown> },
): { client: GatewayWsClient; socket: { send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> } } {
  const socket = {
    bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(),
  };
  const client = {
    connId: opts?.connId ?? `conn-${role}-${scopes.join("-")}`,
    connect: {
      role,
      scopes,
      client: { id: "gateway-client", mode: "ui", version: "1.0.0", platform: "linux" },
    },
    socket,
    ...(opts?.internal ? { internal: opts.internal } : {}),
  } as unknown as GatewayWsClient;
  return { client, socket };
}

function makeAccountNoticeEntries() {
  const usageNotice = {
    role: "user",
    content: "[system] Player One AI: 85% of this plan's weekly allowance is used.",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "usage-notice",
      severity: "warn",
      data: { provider: "player-one-provider", planId: "trial", usedPercent: 85, window: "weekly" },
    },
  };
  const providerWaitNotice = {
    role: "user",
    content: "[system] ChatGPT is overloaded. Arc will try again in about a minute.",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "usage-notice",
      severity: "info",
      data: { runId: "run-wait-1" },
    },
  };
  const providerSignIn = {
    role: "user",
    content: "[system] The github-copilot sign-in is done: signed in as octocat, connected as github-copilot:octocat.",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "provider-sign-in",
      severity: "info",
      rollupKey: "provider-sign-in:boot.1.id",
      data: {
        signInId: "boot.1.id",
        provider: "github-copilot",
        status: "done",
        login: "octocat",
        profileId: "github-copilot:octocat",
      },
    },
  };
  const terminalConnectionStatus = {
    role: "user",
    content: "[system] Claude (Work) can no longer sign in: refresh token rejected.",
    idempotencyKey: "provider-terminal:anthropic:work@example.com:abcdef1234567890",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "connection-status",
      severity: "error",
      rollupKey: "provider-auth:anthropic:work@example.com",
      data: {
        source: "provider-auth",
        status: "expired",
        provider: "Claude (Work)",
        providerId: "anthropic",
        profileId: "anthropic:work@example.com",
      },
    },
  };
  const oauthConnectionStatus = {
    role: "user",
    content: "[system] Google Workspace connected as owner@example.com",
    provenance: { kind: "internal_system" },
    __playerOne: {
      id: "entry-conn-2",
      seq: 9,
      kind: "system",
      system: {
        type: "connection-status",
        severity: "info",
        rollupKey: "connection:google-workspace",
        data: {
          adapter: "google-workspace",
          provider: "Google Workspace",
          status: "connected",
          accountEmail: "owner@example.com",
        },
      },
    },
  };
  const nonSandboxedAgentConfirmed = {
    role: "user",
    content: "[system] The agent confirmed that this would stop your agents using Work (providers). Reason: requested",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "agent-confirmed",
      severity: "info",
      data: {
        kind: "harness:agent-use",
        tool: "providers",
        summary: "that this would stop your agents using Work",
        profileId: "anthropic:work@example.com",
        allowed: false,
        reason: "requested",
      },
    },
  };
  const sandboxedAgentConfirmed = {
    role: "user",
    content:
      "[system] The agent confirmed that this would stop your agents using anthropic:acct-1a2b3c4d5e (providers). Reason: requested",
    provenance: { kind: "internal_system" },
    [LEGACY_TRANSCRIPT_KEYS.system]: {
      type: "agent-confirmed",
      severity: "info",
      data: {
        kind: "harness:agent-use",
        tool: "providers",
        summary: "that this would stop your agents using anthropic:acct-1a2b3c4d5e",
        operatorSummary: "that this would stop your agents using anthropic:work@example.com",
        profileId: "anthropic:acct-1a2b3c4d5e",
        reason: "requested",
      },
    },
  };

  return {
    usageNotice,
    providerWaitNotice,
    providerSignIn,
    terminalConnectionStatus,
    oauthConnectionStatus,
    nonSandboxedAgentConfirmed,
    sandboxedAgentConfirmed,
  };
}

describe("owner-only visibility for account and connection notices", () => {
  it("withholds usage-notice, provider-sign-in, connection-status, and agent-confirmed from non-owner transcript reads while preserving owner reads", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE]).client;
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE]).client;
    const platformCaller = makeClient("operator", [READ_SCOPE], {
      internal: { platformCaller: { kind: "software" } },
    }).client;
    const ordinary = { role: "user", content: "Hello" };
    const entries = makeAccountNoticeEntries();
    const all = [
      ordinary,
      entries.usageNotice,
      entries.providerWaitNotice,
      entries.providerSignIn,
      entries.terminalConnectionStatus,
      entries.oauthConnectionStatus,
      entries.nonSandboxedAgentConfirmed,
      entries.sandboxedAgentConfirmed,
    ];

    for (const entry of Object.values(entries)) {
      expect(isNonOwnerHiddenSystemEntry(entry)).toBe(true);
      expect(filterTranscriptMessageForNonOwner(entry)).toEqual({ drop: true });
    }
    expect(isNonOwnerHiddenSystemEntry(ordinary)).toBe(false);

    expect(filterMessagesForClient(all, owner)).toHaveLength(all.length);
    for (const reader of [nonAdmin, platformCaller]) {
      const visible = filterMessagesForClient(all, reader);
      expect(visible).toEqual([ordinary]);
    }
  });

  it("withholds live session.message and lifecycle provider_wait broadcasts from non-owners and nodes while keeping owner broadcasts", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE], { connId: "owner-acct" });
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE], { connId: "reader-acct" });
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([owner.client, nonAdmin.client]),
    });
    const entries = makeAccountNoticeEntries();

    for (const entry of Object.values(entries)) {
      const payload = { sessionKey: "agent:main:main", message: entry };
      expect(isCardOnlyBroadcastEvent("session.message", payload)).toBe(true);
      broadcaster.broadcastToConnIds("session.message", payload, new Set(["owner-acct", "reader-acct"]));
    }

    const providerWaitPayload = {
      runId: "run-wait-1",
      stream: "lifecycle",
      sessionKey: "agent:main:main",
      data: { phase: "provider_wait", text: "ChatGPT is overloaded. Arc will try again shortly." },
    };
    expect(isCardOnlyBroadcastEvent("agent", providerWaitPayload)).toBe(true);
    broadcaster.broadcast("agent", providerWaitPayload);

    expect(owner.socket.send).toHaveBeenCalledTimes(Object.values(entries).length + 1);
    expect(nonAdmin.socket.send).not.toHaveBeenCalled();

    // Ordinary messages still reach both recipients.
    const ordinaryPayload = { sessionKey: "agent:main:main", message: { role: "user", content: "Hi" } };
    expect(isCardOnlyBroadcastEvent("session.message", ordinaryPayload)).toBe(false);
    expect(redactBroadcastEventForNonOwner("session.message", ordinaryPayload).changed).toBe(false);
    broadcaster.broadcastToConnIds("session.message", ordinaryPayload, new Set(["owner-acct", "reader-acct"]));
    expect(nonAdmin.socket.send).toHaveBeenCalledTimes(1);
  });

  it("drops account-bearing notices in historyForSandboxedReader while preserving stand-in sandboxed agent-confirmed rows with operatorSummary stripped", async () => {
    const ordinary = { role: "user", content: "Hello" };
    const entries = makeAccountNoticeEntries();
    const all = [
      ordinary,
      entries.usageNotice,
      entries.providerWaitNotice,
      entries.providerSignIn,
      entries.terminalConnectionStatus,
      entries.oauthConnectionStatus,
      entries.nonSandboxedAgentConfirmed,
      entries.sandboxedAgentConfirmed,
    ];

    const sandboxedOut = historyForSandboxedReader(all, (text) => text);
    expect(sandboxedOut).toHaveLength(2);
    expect(sandboxedOut[0]).toEqual(ordinary);
    const serialized = JSON.stringify(sandboxedOut);
    expect(serialized).toContain("anthropic:acct-1a2b3c4d5e");
    expect(serialized).not.toContain("work@example.com");
    expect(serialized).not.toContain("owner@example.com");
    expect(serialized).not.toContain("octocat");
    expect(serialized).not.toContain("85%");
    expect(serialized).not.toContain("operatorSummary");
    expect(serialized).not.toContain("ChatGPT is overloaded");

    // Non-owner sandboxed caller runs non-owner filtering first, dropping even stand-in agent-confirmed rows.
    const callGateway = vi.fn(async () => ({ messages: all, found: true }));
    const nonOwnerSandboxedHistory = createSessionsHistoryTool({
      agentSessionKey: "agent:main:main",
      sandboxed: true,
      senderIsOwner: false,
      callGateway: callGateway as never,
    });
    const histOut = JSON.stringify(
      await nonOwnerSandboxedHistory.execute("h-2", { sessionKey: "agent:main:main", format: "json" }),
    );
    expect(histOut).toContain("Hello");
    expect(histOut).not.toContain("acct-1a2b3c4d5e");
    expect(histOut).not.toContain("work@example.com");
    expect(histOut).not.toContain("octocat");
    expect(histOut).not.toContain("85%");

    const nonOwnerListTarget = {
      row: { key: "agent:main:main", kind: "other" as const, channel: "webchat" },
      resolvedKey: "agent:main:main",
      publicChat: false,
    };
    await attachRecentMessages({
      targets: [nonOwnerListTarget],
      messageLimit: 10,
      callGateway: callGateway as never,
      sandboxed: true,
      nonOwnerReader: true,
    });
    const listOut = JSON.stringify(nonOwnerListTarget.row);
    expect(listOut).toContain("Hello");
    expect(listOut).not.toContain("acct-1a2b3c4d5e");
    expect(listOut).not.toContain("work@example.com");
    expect(listOut).not.toContain("85%");
  });

  it("marks new Player One plan usage notices cardOnly and excludes both new and legacy plan usage notices from model context", async () => {
    const now = Date.UTC(2026, 11, 20, 12, 0, 0);
    const resetAt = now + 24 * 3_600_000;
    const deliver = vi.fn<PlayerOnePlanUsageNoticeDeps["deliver"]>(async () => "appended" as const);
    await maybeNotifyPlayerOnePlanUsage(
      { sessionKey: "agent:visitor:public:1", profileId: "player-one-provider:plan-trial" },
      {
        now: () => now,
        snapshots: () => [
          {
            provider: "player-one-provider",
            displayName: "Player One",
            profileId: "player-one-provider:plan-trial",
            windows: [{ label: "weekly", usedPercent: 86, resetAt }],
          },
        ],
        plan: () => ({ warnAtPercent: 80, told: [] }),
        record: () => true,
        deliver,
      },
    );

    expect(deliver).toHaveBeenCalledTimes(1);
    const delivered = deliver.mock.calls[0]?.[0] as { data?: Record<string, unknown> };
    expect(delivered.data).toMatchObject({ planId: "trial", usedPercent: 86, cardOnly: true });

    const ordinary = { role: "user", content: "Hello", timestamp: 1 } as AgentMessage;
    const legacyPlanUsage = {
      role: "user",
      content: "[system] Player One AI: 86% of this plan's weekly allowance is used.",
      timestamp: 2,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "usage-notice",
        severity: "warn",
        forwardToModel: true,
        data: { provider: "player-one-provider", planId: "trial", usedPercent: 86, window: "weekly" },
      },
    } as unknown as AgentMessage;
    const newPlanUsage = {
      ...legacyPlanUsage,
      playerOneSystem: {
        ...(legacyPlanUsage as unknown as { playerOneSystem: Record<string, unknown> }).playerOneSystem,
        data: { provider: "player-one-provider", planId: "trial", usedPercent: 86, window: "weekly", cardOnly: true },
      },
    } as unknown as AgentMessage;

    expect(isPlanUsageNoticeMessage(legacyPlanUsage)).toBe(true);
    expect(isPlanUsageNoticeMessage(ordinary)).toBe(false);

    const prepared = prepareSystemMessagesForModel([ordinary, legacyPlanUsage, newPlanUsage]);
    const finalized = finalizeSystemMessagesForModel(prepared);
    expect(finalized).toHaveLength(1);
    expect(JSON.stringify(finalized)).not.toContain("86%");
    expect(JSON.stringify(finalized)).toContain("Hello");
  });

  it("leaves paired read-only Gateway WS reads unchanged by default, and drops model-fallback and account-pools notices for outside tool readers", () => {
    const ordinary = { role: "user", content: "Hello" };
    const modelFallback = {
      role: "user",
      content: "[system] Model fallback triggered.",
      playerOneSystem: { type: "model-fallback", severity: "warn" },
    };
    const accountPools = {
      role: "user",
      content: "[system] Pool account moved.",
      playerOneSystem: { type: "system-notice", severity: "info", data: { source: "account-pools", event: "moved" } },
    };
    const legacyAccountPools = {
      role: "user",
      content: "[system] Legacy pool notice.",
      openclawSystem: { type: "system-notice", severity: "info", data: { source: "account-pools" } },
    };
    const surfacedAccountPools = {
      role: "user",
      content: "[system] Surfaced pool notice.",
      __playerOne: { system: { type: "system-notice", data: { source: "account-pools" } } },
    };
    const checkpointNotice = {
      role: "user",
      content: "[system] Checkpoint saved.",
      playerOneSystem: { type: "system-notice", severity: "info", data: { source: "session-checkpoint" } },
    };
    const all = [ordinary, modelFallback, accountPools, legacyAccountPools, surfacedAccountPools, checkpointNotice];

    // Owner and paired read-only Gateway WS readers stay unchanged when omitOutsideTurnNotices is not set.
    const readOnlyDevice = makeClient("operator", [READ_SCOPE]).client;
    expect(filterMessagesForClient(all, readOnlyDevice)).toHaveLength(all.length);
    expect(filterTranscriptMessagesForNonOwner(all)).toBe(all);

    // Outside-turn tool readers drop model-fallback and account-pools notices across all three metadata shapes, keeping other system-notice rows.
    for (const row of [modelFallback, accountPools, legacyAccountPools, surfacedAccountPools]) {
      expect(isOutsideTurnHiddenSystemEntry(row)).toBe(true);
      expect(filterTranscriptMessageForOutsideReader(row)).toEqual({ drop: true });
    }
    expect(isOutsideTurnHiddenSystemEntry(checkpointNotice)).toBe(false);
    expect(filterTranscriptMessageForOutsideReader(checkpointNotice)).toMatchObject({ drop: false });
    expect(filterTranscriptMessagesForNonOwner(all, { omitOutsideTurnNotices: true })).toEqual([
      ordinary,
      checkpointNotice,
    ]);
  });
});
