/**
 * Tier: gateway unit (`vitest.gateway.config.ts`).
 *
 * Verifies non-owner and sandboxed handling of persisted `gateway-restart`
 * entries with `data.resumeFailed === true` across transcript readers, live
 * broadcasts, write-time text formatting, and model-history replay.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { describe, expect, it, vi } from "vitest";
import type { CacheCallAgent } from "../agents/compaction-cache-call.js";
import {
  attemptHistoryHidesEntries,
  resolveAttemptHistoryForTurn,
  withoutFailedRestartResumeDetails,
} from "../agents/pi-embedded-runner/run/attempt-prompt-isolation.js";
import { runAttemptCompactionCacheCall } from "../agents/pi-embedded-runner/run/compaction-cache-call-seam.js";
import { __testing as compactionSafeguardTesting } from "../agents/pi-extensions/compaction-safeguard.js";
import { historyForSandboxedReader } from "../agents/tools/sessions-history-format.js";
import { createSessionsHistoryTool } from "../agents/tools/sessions-history-tool.js";
import { attachRecentMessages } from "../agents/tools/sessions-list-row.js";
import { CONTACT_FAILURE_TEXT } from "../canon/contact-failure.js";
import { LEGACY_TRANSCRIPT_KEYS } from "../canon/legacy-names.js";
import {
  clearAgentRunContext,
  emitAgentEvent,
  registerAgentRunContext,
  resetAgentRunContextForTest,
} from "../infra/agent-events.js";
import {
  filterTranscriptMessageForNonOwner,
  isFailedRestartResumeMessage,
  redactFailedRestartResumeMessageForNonOwner,
  RESTART_RESUME_FAILED_NEUTRAL_TEXT,
} from "../sessions/owner-failure-redaction.js";
import { formatSystemEntryText } from "../sessions/system-entry.js";
import { buildRestartResumeFailedEntry } from "./gateway-restart-resume-failed.js";
import { ADMIN_SCOPE, READ_SCOPE, WRITE_SCOPE } from "./method-scopes.js";
import {
  clearOwnerFailureRunId,
  filterMessagesForClient,
  markOwnerFailureAgentErrorPayload,
  markOwnerFailureRunId,
  redactAgentWaitErrorForClient,
  redactBroadcastEventForNonOwner,
  redactDedupeEntryForClient,
} from "./owner-failure-visibility.js";
import { ErrorCodes, errorShape } from "./protocol/index.js";
import { createGatewayBroadcaster } from "./server-broadcast.js";
import {
  createAgentEventHandler,
  createChatRunState,
  createSessionEventSubscriberRegistry,
  createToolEventRecipientRegistry,
} from "./server-chat.js";
import {
  clearAgentRunTerminalCache,
  ensureAgentRunTracking,
  readAgentRunTerminalOutcome,
} from "./server-methods/agent-job.js";
import type { GatewayWsClient } from "./server/ws-types.js";

const RAW_PROVIDER_ERROR =
  "OpenAI API key rejected for openai-codex:work-owner@example.com (account quota exhausted in Pool Alpha)";
const NEUTRAL_CONTENT = formatSystemEntryText(RESTART_RESUME_FAILED_NEUTRAL_TEXT);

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

function makeRestartResumeFailedEntry(opts?: {
  rawError?: string;
  slot?: "playerOneSystem" | "legacy" | "surfaced";
  arrayContent?: boolean;
}) {
  const rawError = opts?.rawError ?? RAW_PROVIDER_ERROR;
  const text = formatSystemEntryText(
    `The gateway restarted while this conversation was mid-response, and the automatic resume failed (${rawError}). ` +
      "Nothing has run since the restart. Do not resume the unfinished work on your own: wait for the next " +
      "message, and before acting on it, check the state of anything the interrupted turn may have left part-way.",
  );
  const meta = {
    type: "gateway-restart",
    severity: "warn",
    rollupKey: "gateway-restart",
    data: {
      runId: "root-run-1",
      restartId: "boot-1",
      restartCount: 1,
      rootRunId: "root-run-1",
      resumeFailed: true,
      resumeRunId: "resume-run-1",
      rawError,
    },
  };
  const content = opts?.arrayContent ? [{ type: "text", text }] : text;
  if (opts?.slot === "legacy") {
    return {
      role: "user",
      content,
      provenance: { kind: "internal_system" },
      [LEGACY_TRANSCRIPT_KEYS.system]: meta,
    };
  }
  if (opts?.slot === "surfaced") {
    return {
      role: "user",
      content,
      text,
      provenance: { kind: "internal_system" },
      __playerOne: { id: "entry-restart-1", seq: 4, kind: "system", system: meta },
    };
  }
  return {
    role: "user",
    content,
    provenance: { kind: "internal_system" },
    playerOneSystem: meta,
  };
}

describe("gateway-restart failed resume visibility", () => {
  it("strips rawError and parenthetical text for non-owners across all metadata slots while preserving owner view", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE]).client;
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE]).client;
    const platformCaller = makeClient("operator", [READ_SCOPE], {
      internal: { platformCaller: { kind: "software" } },
    }).client;
    const regularRestart = {
      role: "user",
      content: "[system] The gateway restarted while this conversation was mid-response.",
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "gateway-restart",
        severity: "info",
        data: { runId: "root-run-2", restartCount: 1 },
      },
    };

    for (const slot of ["playerOneSystem", "legacy", "surfaced"] as const) {
      for (const arrayContent of [false, true]) {
        const row = makeRestartResumeFailedEntry({ slot, arrayContent });
        expect(isFailedRestartResumeMessage(row)).toBe(true);
        expect(isFailedRestartResumeMessage(regularRestart)).toBe(false);

        const ownerRows = filterMessagesForClient([regularRestart, row], owner);
        expect(ownerRows).toHaveLength(2);
        expect(JSON.stringify(ownerRows[1])).toContain(RAW_PROVIDER_ERROR);

        for (const reader of [nonAdmin, platformCaller]) {
          const filtered = filterMessagesForClient([regularRestart, row], reader);
          expect(filtered).toHaveLength(2);
          expect(filtered[0]).toBe(regularRestart);
          const serialized = JSON.stringify(filtered[1]);
          expect(serialized).not.toContain("work-owner@example.com");
          expect(serialized).not.toContain("Pool Alpha");
          expect(serialized).not.toContain('"rawError"');
          expect(serialized).toContain('"resumeFailed":true');
          expect(serialized).toContain('"resumeRunId":"resume-run-1"');
          expect(serialized).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
        }
      }
    }
  });

  it("keeps reference identity once a failed restart resume row is already clean", () => {
    const alreadyClean = {
      role: "user",
      content: NEUTRAL_CONTENT,
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "gateway-restart",
        severity: "warn",
        data: { resumeFailed: true, resumeRunId: "resume-run-2" },
      },
    };
    expect(redactFailedRestartResumeMessageForNonOwner(alreadyClean)).toBe(alreadyClean);
    expect(filterTranscriptMessageForNonOwner(alreadyClean)).toEqual({
      drop: false,
      message: alreadyClean,
      changed: false,
    });
  });

  it("redacts live session.message broadcasts for non-owners and nodes while preserving owner frames", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE], { connId: "owner-restart" });
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE], { connId: "reader-restart" });
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([owner.client, nonAdmin.client]),
    });
    const row = makeRestartResumeFailedEntry();

    broadcaster.broadcastToConnIds(
      "session.message",
      { sessionKey: "agent:main:main", message: row },
      new Set(["owner-restart", "reader-restart"]),
    );

    expect(owner.socket.send).toHaveBeenCalledTimes(1);
    expect(String(owner.socket.send.mock.calls[0]?.[0] ?? "")).toContain(RAW_PROVIDER_ERROR);

    expect(nonAdmin.socket.send).toHaveBeenCalledTimes(1);
    const nonAdminFrame = String(nonAdmin.socket.send.mock.calls[0]?.[0] ?? "");
    expect(nonAdminFrame).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(nonAdminFrame).toContain('"resumeFailed":true');
    expect(nonAdminFrame).not.toContain("work-owner@example.com");
    expect(nonAdminFrame).not.toContain('"rawError"');

    const nodeRedacted = redactBroadcastEventForNonOwner("session.message", {
      sessionKey: "agent:main:main",
      message: row,
    });
    expect(nodeRedacted.changed).toBe(true);
    const nodeJson = JSON.stringify(nodeRedacted.payload);
    expect(nodeJson).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(nodeJson).not.toContain("work-owner@example.com");
    expect(nodeJson).not.toContain('"rawError"');
  });

  it("redacts failed restart resume entries in historyForSandboxedReader, sessions_history, and sessions_list", async () => {
    const row = makeRestartResumeFailedEntry({ arrayContent: true });

    const sandboxedOut = historyForSandboxedReader([row], (text) => text);
    expect(sandboxedOut).toHaveLength(1);
    expect(JSON.stringify(sandboxedOut[0])).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(JSON.stringify(sandboxedOut[0])).not.toContain("work-owner@example.com");
    expect(JSON.stringify(sandboxedOut[0])).not.toContain('"rawError"');

    const callGateway = vi.fn(async () => ({ messages: [row], found: true }));
    const nonOwnerHistory = createSessionsHistoryTool({
      agentSessionKey: "agent:main:main",
      senderIsOwner: false,
      callGateway: callGateway as never,
    });
    const histJson = JSON.stringify(
      await nonOwnerHistory.execute("h-1", { sessionKey: "agent:main:main", format: "json" }),
    );
    expect(histJson).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(histJson).not.toContain("work-owner@example.com");
    expect(histJson).not.toContain("rawError");

    const sandboxedTarget = {
      row: { key: "agent:main:main", kind: "other" as const, channel: "webchat" },
      resolvedKey: "agent:main:main",
      publicChat: false,
    };
    await attachRecentMessages({
      targets: [sandboxedTarget],
      messageLimit: 5,
      callGateway: callGateway as never,
      sandboxed: true,
    });
    const listJson = JSON.stringify(sandboxedTarget.row);
    expect(listJson).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(listJson).not.toContain("work-owner@example.com");
    expect(listJson).not.toContain("rawError");
  });

  it("omits parenthetical rawError from model-facing text when buildRestartResumeFailedEntry disables it while keeping data.rawError for the owner card", () => {
    const ownerEntry = buildRestartResumeFailedEntry({
      systemEntry: { data: { runId: "root-1", restartCount: 1 } },
      rawError: RAW_PROVIDER_ERROR,
      resumeRunId: "resume-1",
    });
    expect(ownerEntry.text).toContain(RAW_PROVIDER_ERROR);
    expect(ownerEntry.data).toMatchObject({
      resumeFailed: true,
      resumeRunId: "resume-1",
      rawError: RAW_PROVIDER_ERROR,
    });

    const sandboxedEntry = buildRestartResumeFailedEntry({
      systemEntry: { data: { runId: "root-1", restartCount: 1 } },
      rawError: RAW_PROVIDER_ERROR,
      resumeRunId: "resume-2",
      includeRawErrorInText: false,
    });
    expect(sandboxedEntry.text).toBe(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(sandboxedEntry.text).not.toContain("work-owner@example.com");
    expect(sandboxedEntry.data).toMatchObject({
      resumeFailed: true,
      resumeRunId: "resume-2",
      rawError: RAW_PROVIDER_ERROR,
    });
  });

  it("redacts pre-existing failed restart resume rows on sandboxed or non-owner model replay while preserving owner history", () => {
    const ordinary = { role: "user", content: "Hello" };
    const row = makeRestartResumeFailedEntry();
    const history = [ordinary, row];

    expect(resolveAttemptHistoryForTurn({ messages: history, sidekickEntriesHidden: false })).toBe(history);
    expect(attemptHistoryHidesEntries({ messages: history, sidekickEntriesHidden: false })).toBe(false);

    const hidden = resolveAttemptHistoryForTurn({ messages: history, sidekickEntriesHidden: true });
    expect(hidden).not.toBe(history);
    expect(hidden[0]).toBe(ordinary);
    expect(JSON.stringify(hidden[1])).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(JSON.stringify(hidden[1])).not.toContain("work-owner@example.com");
    expect(JSON.stringify(hidden[1])).not.toContain('"rawError"');
    expect(attemptHistoryHidesEntries({ messages: history, sidekickEntriesHidden: true })).toBe(true);

    const sandboxed = resolveAttemptHistoryForTurn({
      messages: history,
      sidekickEntriesHidden: false,
      sandboxed: true,
    });
    expect(JSON.stringify(sandboxed[1])).toContain(RESTART_RESUME_FAILED_NEUTRAL_TEXT);
    expect(JSON.stringify(sandboxed[1])).not.toContain("work-owner@example.com");
    expect(attemptHistoryHidesEntries({ messages: history, sidekickEntriesHidden: false, sandboxed: true })).toBe(true);

    const ordinaryOnly = [ordinary];
    expect(withoutFailedRestartResumeDetails(ordinaryOnly)).toBe(ordinaryOnly);
    expect(attemptHistoryHidesEntries({ messages: ordinaryOnly, sidekickEntriesHidden: false, sandboxed: true })).toBe(
      false,
    );
  });

  it("keeps standalone compaction succeeding while excluding failed restart-resume entries and their rawError", () => {
    const userMessage = { role: "user" as const, content: "Draft the release notes.", timestamp: 1 } as AgentMessage;
    const failedRestartInDiscarded = {
      ...makeRestartResumeFailedEntry(),
      timestamp: 2,
    } as unknown as AgentMessage;
    const assistantMessage = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "Ready to continue." }],
      timestamp: 3,
    } as unknown as AgentMessage;
    const keptUserMessage = { role: "user" as const, content: "Keep going.", timestamp: 4 } as AgentMessage;
    const failedRestartInTrail = {
      ...makeRestartResumeFailedEntry({ rawError: "Anthropic key invalid for anthropic:trail@example.com" }),
      timestamp: 5,
    } as unknown as AgentMessage;

    const branchEntries = [
      {
        type: "message" as const,
        id: "e-user",
        parentId: null,
        timestamp: "2026-12-26T10:00:00.000Z",
        message: userMessage,
      },
      {
        type: "message" as const,
        id: "e-restart",
        parentId: "e-user",
        timestamp: "2026-12-26T10:01:00.000Z",
        message: failedRestartInDiscarded,
      },
      {
        type: "message" as const,
        id: "e-assistant",
        parentId: "e-restart",
        timestamp: "2026-12-26T10:02:00.000Z",
        message: assistantMessage,
      },
      {
        type: "message" as const,
        id: "e-kept",
        parentId: "e-assistant",
        timestamp: "2026-12-26T10:03:00.000Z",
        message: keptUserMessage,
      },
      {
        type: "message" as const,
        id: "e-kept-restart",
        parentId: "e-kept",
        timestamp: "2026-12-26T10:04:00.000Z",
        message: failedRestartInTrail,
      },
    ];

    const result = compactionSafeguardTesting.buildMarkedCompactionSource({
      preparation: {
        firstKeptEntryId: "e-kept",
        messagesToSummarize: [userMessage, failedRestartInDiscarded, assistantMessage],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 120,
        fileOps: { read: new Set(), edited: new Set(), written: new Set() },
        settings: { enabled: true, reserveTokens: 4_000, keepRecentTokens: 1_000 },
      },
      branchEntries,
      operationId: "op-restart-compaction",
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.source.orderedEntryIds).toEqual(["e-user", "e-restart", "e-assistant"]);
    expect(result.source.coveredRange).toMatchObject({ firstEntryId: "e-user", lastEntryId: "e-assistant" });
    const serializedSource = JSON.stringify({
      messagesToSummarize: result.source.preparation.messagesToSummarize,
      turnPrefixMessages: result.source.preparation.turnPrefixMessages,
      retainedTrailMessages: result.source.retainedTrailMessages,
    });
    expect(serializedSource).toContain("Draft the release notes.");
    expect(serializedSource).toContain("Ready to continue.");
    expect(serializedSource).toContain("Keep going.");
    expect(serializedSource).not.toContain("work-owner@example.com");
    expect(serializedSource).not.toContain("trail@example.com");
    expect(serializedSource).not.toContain("Pool Alpha");
  });

  it("yields live cache-call compaction to the standalone compactor when the active branch holds failed restart-resume detail", async () => {
    const now = Date.now();
    const measuredReply = (promptTokens: number): AgentMessage =>
      ({
        role: "assistant",
        provider: "anthropic",
        model: "fixture-flagship",
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: `call_${promptTokens}`, name: "read", arguments: {} }],
        usage: { input: promptTokens, cacheRead: 0, cacheWrite: 0, output: 5 }, // secret-scan-ok -- token count
        timestamp: now - 1_000,
      }) as unknown as AgentMessage;
    const messages: AgentMessage[] = [
      { role: "user", content: "write the report", timestamp: now - 60_000 } as AgentMessage,
      measuredReply(50_000),
      {
        role: "toolResult",
        toolCallId: "call_50000",
        toolName: "read",
        content: [{ type: "text", text: "out" }],
      } as unknown as AgentMessage,
      measuredReply(70_000),
    ];
    const failedRestartEntry = {
      type: "message",
      id: "e-failed-restart",
      message: makeRestartResumeFailedEntry(),
    };
    const makeStreamFn = () =>
      vi.fn(() => ({
        result: async () =>
          ({
            role: "assistant",
            provider: "anthropic",
            model: "fixture-flagship",
            stopReason: "stop",
            content: [{ type: "text", text: "## Goal\n- finish the report" }],
            usage: { input: 100, cacheRead: 69_000, cacheWrite: 0, output: 50 },
            timestamp: now,
          }) as unknown as AssistantMessage,
      }));
    const runWithBranch = async (branch: unknown[]) => {
      const streamFunction = makeStreamFn();
      const agent = {
        state: {
          systemPrompt: "SYSTEM",
          model: { provider: "anthropic", id: "fixture-flagship", api: "anthropic-messages" },
          thinkingLevel: "off",
          tools: [],
          messages,
        },
        convertToLlm: (input: AgentMessage[]) => input,
        streamFunction,
        transport: "sse",
      } as unknown as CacheCallAgent;
      const checkpoint = await runAttemptCompactionCacheCall({
        agent,
        readBranch: () => branch,
        contextWindowTokens: 100_000, // secret-scan-ok -- token count
        cacheLifetime: "unknown",
        compaction: undefined,
        summarySize: { targetTokens: 10_000, replyRoomTokens: 20_000 }, // secret-scan-ok -- token count
        reachableTool: () => false,
        signal: new AbortController().signal,
        runId: "run-cache-restart",
        sessionKey: "agent:main:main",
        setCallInFlight: () => {},
      });
      return { checkpoint, streamFunction };
    };

    const activeBranch = [
      ...messages.map((message, index) => ({ type: "message", id: `e-${index}`, message })),
      failedRestartEntry,
    ];
    const skipped = await runWithBranch(activeBranch);
    expect(skipped.checkpoint).toBeUndefined();
    expect(skipped.streamFunction).not.toHaveBeenCalled();

    // Once a compaction boundary sits after the failed restart-resume entry, live cache-call compaction runs again.
    const compactedBranch = [
      failedRestartEntry,
      { type: "compaction", id: "cmp-1", summary: "## Goal\n- prior" },
      ...messages.map((message, index) => ({ type: "message", id: `e-${index}`, message })),
    ];
    const resumed = await runWithBranch(compactedBranch);
    expect(resumed.checkpoint?.firstKeptEntryId).toBe("e-3");
    expect(resumed.streamFunction).toHaveBeenCalledTimes(1);
  });

  it("keeps failed restart-resume lifecycle, chat error, node, dedupe, and agent.wait details owner-only", () => {
    const owner = makeClient("operator", [ADMIN_SCOPE], { connId: "owner-live-err" });
    const nonAdmin = makeClient("operator", [READ_SCOPE, WRITE_SCOPE], { connId: "reader-live-err" });
    const platformCaller = makeClient("operator", [READ_SCOPE], {
      connId: "platform-live-err",
      internal: { platformCaller: { kind: "software", actor: "app-1" } },
    });
    const broadcaster = createGatewayBroadcaster({
      clients: new Set([owner.client, nonAdmin.client]),
    });
    const nodeFrames: Array<{ sessionKey: string; event: string; payload: unknown }> = [];
    const runId = "resume-direct-err-1";
    const sessionKey = "agent:main:main";

    ensureAgentRunTracking();
    resetAgentRunContextForTest();
    clearAgentRunTerminalCache(runId);
    try {
      registerAgentRunContext(runId, {
        sessionKey,
        inputSystemEntry: {
          type: "gateway-restart",
          text: "The gateway restarted while this conversation was mid-response.",
          data: { runId: "root-run-1", restartCount: 1 },
          idempotencyKey: `${runId}:gateway-restart`,
        },
      });
      markOwnerFailureRunId(runId);

      const handler = createAgentEventHandler({
        broadcast: broadcaster.broadcast,
        broadcastToConnIds: broadcaster.broadcastToConnIds,
        nodeSendToSession: (key, event, payload) => {
          nodeFrames.push({ sessionKey: key, event, payload });
        },
        agentRunSeq: new Map<string, number>(),
        chatRunState: createChatRunState(),
        resolveSessionKeyForRun: () => sessionKey,
        clearAgentRunContext,
        toolEventRecipients: createToolEventRecipientRegistry(),
        sessionEventSubscribers: createSessionEventSubscriberRegistry(),
      });

      const lifecycleData: Record<string, unknown> = {
        phase: "error",
        error: RAW_PROVIDER_ERROR,
        endedAt: Date.now(),
      };
      markOwnerFailureAgentErrorPayload(lifecycleData);
      const evt = {
        runId,
        seq: 1,
        stream: "lifecycle" as const,
        ts: Date.now(),
        sessionKey,
        data: lifecycleData,
      };
      emitAgentEvent({ runId, sessionKey, stream: "lifecycle", data: lifecycleData });
      handler(evt);

      const ownerFrames = owner.socket.send.mock.calls.map((call) => String(call[0] ?? ""));
      const nonAdminFrames = nonAdmin.socket.send.mock.calls.map((call) => String(call[0] ?? ""));
      expect(ownerFrames.some((frame) => frame.includes('"event":"agent"') && frame.includes(RAW_PROVIDER_ERROR))).toBe(
        true,
      );
      expect(ownerFrames.some((frame) => frame.includes('"event":"chat"') && frame.includes(RAW_PROVIDER_ERROR))).toBe(
        true,
      );

      expect(nonAdminFrames.some((frame) => frame.includes('"event":"agent"'))).toBe(true);
      expect(nonAdminFrames.some((frame) => frame.includes('"event":"chat"'))).toBe(true);
      for (const frame of nonAdminFrames) {
        expect(frame).toContain(CONTACT_FAILURE_TEXT);
        expect(frame).not.toContain("work-owner@example.com");
        expect(frame).not.toContain("Pool Alpha");
      }

      const nodeAgent = nodeFrames.find((frame) => frame.event === "agent");
      const nodeChat = nodeFrames.find((frame) => frame.event === "chat");
      expect(nodeAgent).toBeDefined();
      expect(nodeChat).toBeDefined();
      expect(JSON.stringify(nodeAgent)).toContain(CONTACT_FAILURE_TEXT);
      expect(JSON.stringify(nodeAgent)).not.toContain("work-owner@example.com");
      expect(JSON.stringify(nodeChat)).toContain(CONTACT_FAILURE_TEXT);
      expect(JSON.stringify(nodeChat)).not.toContain("work-owner@example.com");

      const waitSnapshot = readAgentRunTerminalOutcome(runId);
      expect(waitSnapshot?.ownerFailure).toBe(true);
      if (!waitSnapshot) {
        throw new Error("expected terminal snapshot for failed restart resume");
      }
      expect(redactAgentWaitErrorForClient(waitSnapshot, owner.client)).toBe(RAW_PROVIDER_ERROR);
      expect(redactAgentWaitErrorForClient(waitSnapshot, nonAdmin.client)).toBe(CONTACT_FAILURE_TEXT);
      expect(redactAgentWaitErrorForClient(waitSnapshot, platformCaller.client)).toBe(CONTACT_FAILURE_TEXT);

      const dedupeEntry = {
        ts: Date.now(),
        ok: false,
        payload: { runId, status: "error", summary: RAW_PROVIDER_ERROR },
        error: errorShape(ErrorCodes.UNAVAILABLE, RAW_PROVIDER_ERROR),
        ownerFailure: true,
      };
      expect(JSON.stringify(redactDedupeEntryForClient(dedupeEntry, owner.client))).toContain(RAW_PROVIDER_ERROR);
      for (const reader of [nonAdmin.client, platformCaller.client]) {
        const redactedDedupe = redactDedupeEntryForClient(dedupeEntry, reader);
        expect(JSON.stringify(redactedDedupe)).toContain(CONTACT_FAILURE_TEXT);
        expect(JSON.stringify(redactedDedupe)).not.toContain("work-owner@example.com");
      }
    } finally {
      clearOwnerFailureRunId(runId);
      clearAgentRunTerminalCache(runId);
      resetAgentRunContextForTest();
    }
  });
});
