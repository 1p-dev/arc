/**
 * Tier: gateway unit (`vitest.gateway.config.ts`).
 *
 * Verifies owner-only visibility for stored `account-failover` transcript
 * entries and live `account_failover` lifecycle/session broadcasts across
 * transcript readers, WebSocket and node fan-out, sandboxed history reads,
 * and non-owner or sandboxed model-history replay.
 */
import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import {
  attemptHistoryHidesEntries,
  resolveAttemptHistoryForTurn,
  withoutNonSandboxedAccountFailoverEntries,
} from "../agents/pi-embedded-runner/run/attempt-prompt-isolation.js";
import { historyForSandboxedReader } from "../agents/tools/sessions-history-format.js";
import { createSessionsHistoryTool } from "../agents/tools/sessions-history-tool.js";
import { attachRecentMessages } from "../agents/tools/sessions-list-row.js";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import type { PlayerOneConfig } from "../config/config.js";
import { onAgentEvent } from "../infra/agent-events.js";
import {
  filterTranscriptMessageForNonOwner,
  isAccountFailoverSystemEntry,
  isNonSandboxedAccountFailoverEntry,
} from "../sessions/owner-failure-redaction.js";
import { limitMovesOf } from "./harness-pool/limit-move.js";
import { announcePickYield, resetTurnPicksForTests, turnPickOf } from "./harness-pool/picked-account.js";
import { announceYesElsewhere } from "./harness-pool/yes-elsewhere.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import { filterMessagesForClient, isCardOnlyBroadcastEvent } from "./owner-failure-visibility.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import type { GatewayWsClient } from "./server/ws-types.js";

const gatewayWrites = vi.hoisted(() => ({
  append: vi.fn<(params: { type?: string; sessionKey?: string }) => { ok: boolean }>(() => ({ ok: true })),
  appendInLane: vi.fn<(params: { type?: string; sessionKey?: string }) => Promise<{ ok: boolean }>>(async () => ({
    ok: true,
  })),
}));

vi.mock("./system-entry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./system-entry.js")>()),
  appendSystemEntry: gatewayWrites.append,
  appendSystemEntryInSessionLane: gatewayWrites.appendInLane,
}));

vi.mock("./session-lifecycle-state.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-lifecycle-state.js")>()),
  persistGatewaySessionLifecycleEvent: vi.fn(async () => undefined),
}));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: vi.fn(() => ({})),
}));

import {
  type ChatEventBroadcast,
  type NodeSendToSession,
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";

function sentFrameText(data: string | Buffer | undefined): string {
  return Buffer.isBuffer(data) ? data.toString("utf8") : (data ?? "");
}

function makeClient(
  role: string,
  scopes: string[],
  opts?: { connId?: string; internal?: Record<string, unknown> },
): {
  client: GatewayWsClient;
  socket: {
    send: ReturnType<typeof vi.fn<(data: string | Buffer) => void>>;
    close: ReturnType<typeof vi.fn<() => void>>;
  };
} {
  const socket = {
    bufferedAmount: 0,
    send: vi.fn<(data: string | Buffer) => void>(),
    close: vi.fn<() => void>(),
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

function makeNonSandboxedFailover(slot: "playerOneSystem" | "legacy" | "surfaced" = "playerOneSystem") {
  const meta = {
    type: "account-failover",
    severity: "info",
    rollupKey: "anthropic:work@example.com:account-failover",
    data: {
      fromProfileId: "anthropic:work@example.com",
      toProfileId: "anthropic:spare@example.com",
      fromLabel: "Work Account",
      toLabel: "Spare Account",
      poolId: "pool-work",
      runId: "run-failover-1",
    },
  };
  const base = {
    role: "user",
    content: "[system] Work Account hit its limit; moved this turn to Spare Account in the same pool.",
    idempotencyKey: "run-failover-1:account-failover:anthropic:work@example.com:anthropic:spare@example.com",
    provenance: { kind: "internal_system" },
  };
  if (slot === "legacy") {
    return { ...base, [LEGACY_TRANSCRIPT_KEYS.system]: meta };
  }
  if (slot === "surfaced") {
    return { ...base, __playerOne: { id: "entry-af-1", seq: 6, kind: "system", system: meta } };
  }
  return { ...base, playerOneSystem: meta };
}

function makeSandboxedStandInFailover() {
  return {
    role: "user",
    content:
      "[system] Your pinned Claude account (anthropic:acct-1a2b3c4d5e) is cooling down; moved this turn to another Claude account (anthropic:acct-5e4d3c2b1a).",
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "account-failover",
      severity: "info",
      rollupKey: "anthropic:acct-1a2b3c4d5e:account-failover",
      data: {
        fromProfileId: "anthropic:acct-1a2b3c4d5e",
        toProfileId: "anthropic:acct-5e4d3c2b1a",
        fromLabel: "anthropic:acct-1a2b3c4d5e",
        toLabel: "anthropic:acct-5e4d3c2b1a",
        poolId: "pool-work",
        operatorText: "Work Account is cooling down; moved this turn to Spare Account.",
        runId: "run-failover-2",
      },
    },
  };
}

describe("account-failover visibility across transcripts, broadcasts, and replay", () => {
  it("drops stored account-failover entries for non-owners across all metadata slots while preserving owner reads", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE]).client;
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE]).client;
    const platformCaller = makeClient("operator", [READ_SCOPE], {
      internal: { platformCaller: { kind: "software" } },
    }).client;
    const ordinary = { role: "user", content: "Hello" };

    for (const row of [
      makeNonSandboxedFailover("playerOneSystem"),
      makeNonSandboxedFailover("legacy"),
      makeNonSandboxedFailover("surfaced"),
      makeSandboxedStandInFailover(),
    ]) {
      expect(isAccountFailoverSystemEntry(row)).toBe(true);
      expect(filterTranscriptMessageForNonOwner(row)).toEqual({ drop: true });

      expect(filterMessagesForClient([ordinary, row], owner)).toHaveLength(2);
      for (const reader of [nonAdmin, platformCaller]) {
        expect(filterMessagesForClient([ordinary, row], reader)).toEqual([ordinary]);
      }
    }
    expect(isAccountFailoverSystemEntry(ordinary)).toBe(false);
  });

  it("withholds live session.message account-failover and agent lifecycle account_failover events from non-owners and nodes", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE], { connId: "owner-af" });
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE], { connId: "reader-af" });
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([owner.client, nonAdmin.client]),
    });

    const msgPayload = {
      sessionKey: "agent:main:main",
      message: makeNonSandboxedFailover(),
    };
    const lifecyclePayload = {
      runId: "run-af-live",
      stream: "lifecycle",
      sessionKey: "agent:main:main",
      data: {
        phase: "account_failover",
        fromProfileId: "anthropic:work@example.com",
        toProfileId: "anthropic:spare@example.com",
        fromLabel: "Work Account",
        toLabel: "Spare Account",
        poolId: "pool-work",
        text: "Work Account hit its limit; moved this turn to Spare Account.",
        operatorText: "Work Account hit its limit; moved this turn to Spare Account.",
      },
    };

    expect(isCardOnlyBroadcastEvent("session.message", msgPayload)).toBe(true);
    expect(isCardOnlyBroadcastEvent("agent", lifecyclePayload)).toBe(true);

    broadcaster.broadcastToConnIds("session.message", msgPayload, new Set(["owner-af", "reader-af"]));
    broadcaster.broadcast("agent", lifecyclePayload);

    expect(owner.socket.send).toHaveBeenCalledTimes(2);
    expect(sentFrameText(owner.socket.send.mock.calls[0]?.[0])).toContain("Work Account");
    expect(sentFrameText(owner.socket.send.mock.calls[1]?.[0])).toContain("account_failover");
    expect(nonAdmin.socket.send).not.toHaveBeenCalled();

    // Verify server-chat skips nodeSendToSession for lifecycle account_failover while persisting for the owner transcript.
    gatewayWrites.append.mockClear();
    gatewayWrites.appendInLane.mockClear();
    const broadcast = vi.fn<ChatEventBroadcast>();
    const nodeSendToSession = vi.fn<NodeSendToSession>();
    const chatRunState = createChatRunState();
    const handler = createAgentEventHandler({
      broadcast,
      broadcastToConnIds:
        vi.fn<
          (event: string, payload: unknown, connIds: ReadonlySet<string>, opts?: { dropIfSlow?: boolean }) => void
        >(),
      nodeSendToSession,
      agentRunSeq: new Map<string, number>(),
      chatRunState,
      resolveSessionKeyForRun: () => "agent:main:main",
      clearAgentRunContext: vi.fn<(runId: string) => void>(),
      toolEventRecipients: createToolEventRecipientRegistry(),
      sessionEventSubscribers: createSessionEventSubscriberRegistry(),
    });
    handler({
      runId: "run-af-live",
      seq: 1,
      stream: "lifecycle",
      ts: Date.now(),
      sessionKey: "agent:main:main",
      data: lifecyclePayload.data,
    });
    expect(broadcast).toHaveBeenCalledWith("agent", expect.objectContaining({ stream: "lifecycle" }));
    expect(nodeSendToSession).not.toHaveBeenCalled();
    expect(gatewayWrites.append).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "agent:main:main", type: "account-failover" }),
    );
  });

  it("drops non-sandboxed account-failover rows in historyForSandboxedReader while keeping sandboxed stand-in rows without operatorText, and drops all for non-owner readers", async () => {
    const ordinary = { role: "user", content: "Hello" };
    const nonSandboxed = makeNonSandboxedFailover();
    const standIn = makeSandboxedStandInFailover();

    expect(isNonSandboxedAccountFailoverEntry(nonSandboxed)).toBe(true);
    expect(isNonSandboxedAccountFailoverEntry(standIn)).toBe(false);

    const sandboxedOut = historyForSandboxedReader([ordinary, nonSandboxed, standIn], (text) => text);
    expect(sandboxedOut).toHaveLength(2);
    const sandboxedJson = JSON.stringify(sandboxedOut);
    expect(sandboxedJson).toContain("anthropic:acct-1a2b3c4d5e");
    expect(sandboxedJson).not.toContain("Work Account");
    expect(sandboxedJson).not.toContain("Spare Account");
    expect(sandboxedJson).not.toContain("work@example.com");
    expect(sandboxedJson).not.toContain("operatorText");
    expect(sandboxedJson).not.toContain("pool-work");

    const callGateway = vi.fn(async () => ({ messages: [ordinary, nonSandboxed, standIn], found: true }));
    const nonOwnerSandboxedHistory = createSessionsHistoryTool({
      agentSessionKey: "agent:main:main",
      sandboxed: true,
      senderIsOwner: false,
      callGateway: callGateway as never,
    });
    const nonOwnerHistJson = JSON.stringify(
      await nonOwnerSandboxedHistory.execute("af-h1", { sessionKey: "agent:main:main", format: "json" }),
    );
    expect(nonOwnerHistJson).toContain("Hello");
    expect(nonOwnerHistJson).not.toContain("acct-1a2b3c4d5e");
    expect(nonOwnerHistJson).not.toContain("Work Account");

    const nonOwnerListTarget = {
      row: { key: "agent:main:main", kind: "other" as const, channel: "webchat" },
      resolvedKey: "agent:main:main",
      publicChat: false,
    };
    await attachRecentMessages({
      targets: [nonOwnerListTarget],
      messageLimit: 5,
      callGateway: callGateway as never,
      sandboxed: true,
      nonOwnerReader: true,
    });
    const listJson = JSON.stringify(nonOwnerListTarget.row);
    expect(listJson).toContain("Hello");
    expect(listJson).not.toContain("acct-1a2b3c4d5e");
    expect(listJson).not.toContain("Work Account");
  });

  it("drops pre-existing non-sandboxed account-failover rows on sandboxed or non-owner model replay while keeping owner history and stand-in rows", () => {
    const ordinary = { role: "user", content: "Hello" };
    const nonSandboxed = makeNonSandboxedFailover();
    const standIn = makeSandboxedStandInFailover();
    const history = [ordinary, nonSandboxed, standIn];

    expect(resolveAttemptHistoryForTurn({ messages: history, sidekickEntriesHidden: false })).toBe(history);
    expect(attemptHistoryHidesEntries({ messages: history, sidekickEntriesHidden: false })).toBe(false);

    const hidden = resolveAttemptHistoryForTurn({ messages: history, sidekickEntriesHidden: true });
    expect(hidden).toEqual([ordinary, standIn]);
    expect(attemptHistoryHidesEntries({ messages: history, sidekickEntriesHidden: true })).toBe(true);

    const sandboxed = resolveAttemptHistoryForTurn({
      messages: history,
      sidekickEntriesHidden: false,
      sandboxed: true,
    });
    expect(sandboxed).toEqual([ordinary, standIn]);
    expect(attemptHistoryHidesEntries({ messages: history, sidekickEntriesHidden: false, sandboxed: true })).toBe(true);

    const standInOnly = [ordinary, standIn];
    expect(withoutNonSandboxedAccountFailoverEntries(standInOnly)).toBe(standInOnly);
    expect(attemptHistoryHidesEntries({ messages: standInOnly, sidekickEntriesHidden: false, sandboxed: true })).toBe(
      false,
    );
  });

  it("treats account-failover entries with blank operatorText and account fields as non-sandboxed across readers and replay", () => {
    const ordinary = { role: "user", content: "Hello" };
    const blankOperatorText = {
      role: "user",
      content: "[system] Work Account moved to Spare Account.",
      playerOneSystem: {
        type: "account-failover",
        severity: "info",
        data: {
          fromProfileId: "anthropic:work@example.com",
          toProfileId: "anthropic:spare@example.com",
          operatorText: "   ",
        },
      },
    };
    const standIn = makeSandboxedStandInFailover();

    expect(isNonSandboxedAccountFailoverEntry(blankOperatorText)).toBe(true);
    expect(isNonSandboxedAccountFailoverEntry(standIn)).toBe(false);

    const sandboxedOut = historyForSandboxedReader([ordinary, blankOperatorText, standIn], (text) => text);
    expect(sandboxedOut).toHaveLength(2);
    expect(JSON.stringify(sandboxedOut)).toContain("anthropic:acct-1a2b3c4d5e");
    expect(JSON.stringify(sandboxedOut)).not.toContain("Work Account");

    const replayOut = resolveAttemptHistoryForTurn({
      messages: [ordinary, blankOperatorText, standIn],
      sidekickEntriesHidden: false,
      sandboxed: true,
    });
    expect(replayOut).toEqual([ordinary, standIn]);
  });

  it("emits stand-in account-failover events with operatorText for machine and software sessions while keeping operator chats unchanged", () => {
    const picked = "anthropic:work-owner@example.com";
    const served = "anthropic:spare-owner@example.com";
    const store = {
      version: 1,
      profiles: {
        [picked]: { type: "api_key", provider: "anthropic", key: "test-a" }, // secret-scan-ok: inert fixture
        [served]: { type: "api_key", provider: "anthropic", key: "test-b" }, // secret-scan-ok: inert fixture
      },
    } as AuthProfileStore;
    const cfg = { agents: { defaults: { sandbox: { mode: "off" } } } } as PlayerOneConfig;

    const collect = (fn: () => void): Array<Record<string, unknown>> => {
      const events: Array<Record<string, unknown>> = [];
      const stop = onAgentEvent((event) => {
        if (event.data.phase === "account_failover") {
          events.push(event.data);
        }
      });
      try {
        fn();
      } finally {
        stop();
        resetTurnPicksForTests();
      }
      return events;
    };

    for (const sessionKey of [
      "agent:main:software:caller-1",
      "agent:main:hook:webhook-1",
      "agent:main:openai:req-1",
      "agent:main:openresponses:req-1",
    ]) {
      const pickEvents = collect(() => {
        announcePickYield({
          cfg,
          turn: turnPickOf(sessionKey, "run-pick-1", { profileId: picked, provider: "anthropic" }),
          sessionKey,
          store,
          picked,
          served,
          unavailable: true,
        });
      });
      expect(pickEvents, sessionKey).toHaveLength(1);
      const { operatorText: pickOpText, ...pickAgentSide } = pickEvents[0] ?? {};
      expect(JSON.stringify(pickAgentSide), sessionKey).not.toContain("work-owner@example.com");
      expect(JSON.stringify(pickAgentSide), sessionKey).not.toContain("spare-owner@example.com");
      expect(typeof pickOpText === "string" ? pickOpText : "", sessionKey).toContain("work-owner@example.com");

      const yesEvents = collect(() => {
        announceYesElsewhere({
          cfg,
          turn: turnPickOf(sessionKey, "run-yes-1", undefined),
          sessionKey,
          store,
          from: picked,
          served,
        });
      });
      expect(yesEvents, sessionKey).toHaveLength(1);
      const { operatorText: yesOpText, ...yesAgentSide } = yesEvents[0] ?? {};
      expect(JSON.stringify(yesAgentSide), sessionKey).not.toContain("work-owner@example.com");
      expect(JSON.stringify(yesAgentSide), sessionKey).not.toContain("spare-owner@example.com");
      expect(typeof yesOpText === "string" ? yesOpText : "", sessionKey).toContain("work-owner@example.com");

      const limitEvents = collect(() => {
        const moves = limitMovesOf({
          cfg,
          store,
          sessionKey,
          provider: "anthropic",
          modelId: "claude-sonnet-4-6",
          moveKey: `move-${sessionKey}`,
          startedOn: picked,
          listed: [picked, served],
        });
        moves.met(picked, { until: Date.now() + 60_000, reason: "rate_limit" });
        moves.served(served, turnPickOf(sessionKey, "run-limit-1", undefined));
      });
      expect(limitEvents, sessionKey).toHaveLength(1);
      const { operatorText: limitOpText, ...limitAgentSide } = limitEvents[0] ?? {};
      expect(JSON.stringify(limitAgentSide), sessionKey).not.toContain("work-owner@example.com");
      expect(JSON.stringify(limitAgentSide), sessionKey).not.toContain("spare-owner@example.com");
      expect(typeof limitOpText === "string" ? limitOpText : "", sessionKey).toContain("work-owner@example.com");
    }

    const ownerPickEvents = collect(() => {
      announcePickYield({
        cfg,
        turn: turnPickOf("agent:main:acp:claude-1", "run-pick-owner", { profileId: picked, provider: "anthropic" }),
        sessionKey: "agent:main:acp:claude-1",
        store,
        picked,
        served,
        unavailable: true,
      });
    });
    expect(ownerPickEvents).toHaveLength(1);
    expect(ownerPickEvents[0]).toMatchObject({ fromProfileId: picked, toProfileId: served });
    expect(ownerPickEvents[0]?.operatorText).toBeUndefined();
  });
});
