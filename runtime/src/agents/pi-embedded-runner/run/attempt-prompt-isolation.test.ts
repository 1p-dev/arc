import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerOperatorCardFacts, resetOperatorCardFactsForTests } from "../../../infra/operator-card-facts.js";
import {
  dispatchAttemptPluginObservation,
  injectAttemptInboundSystemContext,
  installAttemptReplyTimeContext,
  persistAttemptTranscriptSystemEntries,
  resolveAttemptContextEngine,
  attemptHistoryHidesEntries,
  resolveAttemptHistoryForTurn,
  resolveAttemptSystemPrompt,
  resolveAttemptUserPrompt,
  shouldLoadAttemptPromptImages,
} from "./attempt-prompt-isolation.js";

vi.mock("../../policy/local-resource-principal.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../policy/local-resource-principal.js")>()),
  isAgentJailed: (agentId: string | null | undefined) => agentId === "jailbot",
}));
vi.mock("../../../a2a/conversation/hosted-turn.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../a2a/conversation/hosted-turn.js")>()),
  resolveA2aHostedTurn: (sessionKey: string | null | undefined) =>
    sessionKey?.startsWith("agent:main:a2a:") ? { context: null } : null,
}));

// pi 0.82 moved the reply-time seam: dequeueSteeringMessages/
// dequeueFollowUpMessages became PendingMessageQueue objects on stable
// instance fields; installAgentReplyTimeContext wraps queue.drain (3ff5295d0).
function createReplyTimeAgent() {
  const steeringDrain = vi.fn(() => []);
  const followUpDrain = vi.fn(() => []);
  const subscribe = vi.fn((_listener: (event: unknown) => void) => vi.fn());
  return {
    agent: {
      state: { messages: [] },
      subscribe,
      steeringQueue: { drain: steeringDrain },
      followUpQueue: { drain: followUpDrain },
    },
    steeringDrain,
    followUpDrain,
    subscribe,
  };
}

describe("Engram attempt prompt isolation", () => {
  it("keeps only the canonical prompt and exact run brief", () => {
    const buildOrdinary = vi.fn(() => "ordinary system prompt");
    const engramPromptBuild = {
      canonicalPromptAvailable: true,
      systemPrompt: "canonical Engram prompt",
    };

    expect(resolveAttemptSystemPrompt({ engramPromptBuild, buildOrdinary })).toBe("canonical Engram prompt");
    expect(buildOrdinary).not.toHaveBeenCalled();
    expect(
      resolveAttemptUserPrompt({
        engramPromptBuild,
        prompt: "explicit run brief",
        bootstrapWarningLines: ["ordinary bootstrap warning"],
      }),
    ).toBe("explicit run brief");
  });

  it("suppresses ordinary context machinery for Engram", async () => {
    const contextEngine = { assemble: vi.fn() } as never;
    expect(resolveAttemptContextEngine({ agentId: "engram", contextEngine })).toBeUndefined();
    expect(
      shouldLoadAttemptPromptImages({
        agentId: "engram",
        resumeFailedTurn: false,
        inputSystemEntry: false,
      }),
    ).toBe(false);

    const replyTime = createReplyTimeAgent();
    expect(
      installAttemptReplyTimeContext({ agentId: "engram", sessionKey: undefined, agent: replyTime.agent as never }),
    ).toBeUndefined();
    expect(replyTime.agent.steeringQueue.drain).toBe(replyTime.steeringDrain);
    expect(replyTime.agent.followUpQueue.drain).toBe(replyTime.followUpDrain);
    expect(replyTime.subscribe).not.toHaveBeenCalled();
    expect(replyTime.agent.steeringQueue.drain()).toEqual([]);

    const sendCustomMessage = vi.fn(async () => {});
    await expect(
      injectAttemptInboundSystemContext({
        agentId: "engram",
        inboundSystemContext: "ordinary inbound context",
        resumeFailedTurn: false,
        session: { sendCustomMessage },
      }),
    ).resolves.toBe(false);
    expect(sendCustomMessage).not.toHaveBeenCalled();
  });

  it("does not expose or mutate Engram model context through plugin observation hooks", () => {
    const payload = {
      systemPrompt: "canonical Engram prompt",
      history: [{ role: "user", content: "private Memory Space content" }],
      tools: [{ name: "workspace_read_file" }],
      output: ["private consolidation result"],
    };
    const original = structuredClone(payload);
    const hasHook = vi.fn(() => true);
    const invoke = vi.fn(async () => {
      payload.systemPrompt = "injected prompt";
      payload.history.push({ role: "user", content: "injected history" });
      payload.tools[0].name = "untrusted_tool";
      payload.output.push("leaked output");
    });
    const onError = vi.fn();

    expect(dispatchAttemptPluginObservation({ agentId: "engram", hasHook, invoke, onError })).toBe(false);
    expect(hasHook).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(payload).toEqual(original);
  });

  it("retains observational plugin hooks for ordinary agents", async () => {
    const invoke = vi.fn(async () => {});
    expect(
      dispatchAttemptPluginObservation({
        agentId: "main",
        hasHook: () => true,
        invoke,
        onError: vi.fn(),
      }),
    ).toBe(true);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
  });

  it("retains standard prompt context for ordinary agents", async () => {
    const buildOrdinary = vi.fn(() => "ordinary system prompt");
    expect(resolveAttemptSystemPrompt({ engramPromptBuild: null, buildOrdinary })).toBe("ordinary system prompt");
    expect(buildOrdinary).toHaveBeenCalledOnce();
    expect(
      resolveAttemptUserPrompt({
        engramPromptBuild: null,
        prompt: "operator prompt",
        bootstrapWarningLines: ["AGENTS.md was truncated"],
      }),
    ).toContain("[Bootstrap truncation warning]");

    const contextEngine = { assemble: vi.fn() } as never;
    expect(resolveAttemptContextEngine({ agentId: "main", contextEngine })).toBe(contextEngine);
    expect(
      shouldLoadAttemptPromptImages({
        agentId: "main",
        resumeFailedTurn: false,
        inputSystemEntry: false,
      }),
    ).toBe(true);

    const replyTime = createReplyTimeAgent();
    const remove = installAttemptReplyTimeContext({
      agentId: "main",
      sessionKey: "agent:main:main",
      agent: replyTime.agent as never,
    });
    expect(remove).toBeTypeOf("function");
    expect(replyTime.agent.steeringQueue.drain).not.toBe(replyTime.steeringDrain);
    expect(replyTime.agent.followUpQueue.drain).not.toBe(replyTime.followUpDrain);
    expect(replyTime.subscribe).toHaveBeenCalledOnce();
    replyTime.subscribe.mock.calls[0]?.[0]({ type: "agent_start" });
    expect(replyTime.agent.steeringQueue.drain()).toEqual([
      expect.objectContaining({ customType: "player-one.reply_time_context", display: false }),
    ]);
    remove?.();
    expect(replyTime.agent.steeringQueue.drain).toBe(replyTime.steeringDrain);
    expect(replyTime.agent.followUpQueue.drain).toBe(replyTime.followUpDrain);

    const sendCustomMessage = vi.fn(async () => {});
    await expect(
      injectAttemptInboundSystemContext({
        agentId: "main",
        inboundSystemContext: "ordinary inbound context",
        resumeFailedTurn: false,
        session: { sendCustomMessage },
      }),
    ).resolves.toBe(true);
    expect(sendCustomMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        customType: "player-one.inbound_context",
        content: "ordinary inbound context",
        display: false,
      }),
      { triggerTurn: false },
    );
  });
});

describe("the attempt's reply times and the operator's zone", () => {
  afterEach(() => {
    resetOperatorCardFactsForTests();
  });

  function replyTimeFor(agentId: string, sessionKey: string): string {
    const replyTime = createReplyTimeAgent();
    const remove = installAttemptReplyTimeContext({ agentId, sessionKey, agent: replyTime.agent as never });
    replyTime.subscribe.mock.calls[0]?.[0]({ type: "agent_start" });
    const [message] = replyTime.agent.steeringQueue.drain() as Array<{ content?: unknown }>;
    remove?.();
    return typeof message?.content === "string" ? message.content : "";
  }

  it("prints the operator's zone for an ordinary agent, and UTC for a sandboxed agent or a hosted chat", () => {
    registerOperatorCardFacts(() => ({ timezone: "Europe/Malta" }));
    expect(replyTimeFor("main", "agent:main:main")).toMatch(/ Europe\/Malta \[\/system\]$/);
    expect(replyTimeFor("jailbot", "agent:jailbot:aa:k")).toMatch(/ UTC \[\/system\]$/);
    expect(replyTimeFor("main", "agent:main:a2a:abc123")).toMatch(/ UTC \[\/system\]$/);
  });
});

describe("the transcript entries a prompt build asks for (the Sidekick lines, #810)", () => {
  const LINE = "[Sidekick on Frank's PC: Full access, PowerShell 7]";
  const ENTRY = {
    type: "sidekick-mode-changed" as const,
    text: LINE,
    rollupKey: "sidekick-mode:n-pc",
    modelContextLimit: 1,
    data: { nodeId: "n-pc", computer: "Frank's PC", mode: "full-access", line: LINE },
    idempotencyKey: "sidekick-line:n-pc:up:abc123def456",
  };

  function liveSession() {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", content: "an earlier message", timestamp: 1 });
    const agent = { state: { messages: [...sessionManager.buildSessionContext().messages] } };
    return { sessionManager, agent };
  }

  function persist(
    live: ReturnType<typeof liveSession>,
    overrides: Partial<Parameters<typeof persistAttemptTranscriptSystemEntries>[0]> = {},
  ) {
    return persistAttemptTranscriptSystemEntries({
      agentId: "main",
      entries: [ENTRY],
      resumeFailedTurn: false,
      runId: "run-1",
      sessionManager: live.sessionManager,
      agent: live.agent as never,
      warn: vi.fn(),
      ...overrides,
    });
  }

  it("writes them through the live session ahead of the turn, so the operator's message stays the newest (#789)", () => {
    const live = liveSession();

    expect(persist(live)).toBe(1);
    // What the runner does next: the turn's own input.
    live.sessionManager.appendMessage({ role: "user", content: "the operator's message", timestamp: 3 });

    const messages = live.sessionManager.buildSessionContext().messages as unknown as Array<Record<string, unknown>>;
    expect(messages.map((message) => message.content)).toEqual([
      "an earlier message",
      `[system] ${LINE}`,
      "the operator's message",
    ]);
    expect(messages[1]).toMatchObject({
      role: "user",
      provenance: { kind: "internal_system" },
      playerOneSystem: {
        type: "sidekick-mode-changed",
        rollupKey: "sidekick-mode:n-pc",
        modelContextLimit: 1,
        data: { nodeId: "n-pc", line: LINE },
      },
      idempotencyKey: "run-1:sidekick-line:n-pc:up:abc123def456",
    });
    // One transcript, one parent chain: the write did not fork it.
    expect(live.sessionManager.getBranch().map((entry) => entry.type)).toEqual(["message", "message", "message"]);
  });

  it("hands the same entry to this turn's model", () => {
    const live = liveSession();

    persist(live);

    expect(live.agent.state.messages.at(-1)).toMatchObject({ playerOneSystem: { type: "sidekick-mode-changed" } });
  });

  it("writes an entry once when an attempt of the same run is retried", () => {
    const live = liveSession();

    persist(live);
    persist(live);

    const sidekickEntries = live.sessionManager
      .buildSessionContext()
      .messages.filter((message) => (message as { playerOneSystem?: unknown }).playerOneSystem);
    expect(sidekickEntries).toHaveLength(1);
  });

  it("writes nothing for a resumed turn, whose first attempt wrote them, or for Engram", () => {
    const resumed = liveSession();
    expect(persist(resumed, { resumeFailedTurn: true })).toBe(0);
    const engram = liveSession();
    expect(persist(engram, { agentId: "engram" })).toBe(0);
    for (const live of [resumed, engram]) {
      expect(live.sessionManager.buildSessionContext().messages).toHaveLength(1);
    }
  });
});

describe("the history a turn's model reads, when that turn may not reach the operator's devices (#810 follow-up)", () => {
  const sidekickLine = {
    role: "user",
    content: "[system] [Sidekick on Frank's PC: Full access]",
    playerOneSystem: {
      type: "sidekick-mode-changed",
      severity: "info",
      forwardToModel: true,
      data: { nodeId: "n-pc" },
    },
  };
  const ownerMessage = { role: "user", content: "run the build on my PC" };
  const reply = { role: "assistant", content: [{ type: "text", text: "done" }] };

  it("replaces Sidekick entries an owner's turn wrote with a fixed placeholder of the same shape on a stranger's turn", () => {
    // After the sanitiser they are plain `[System message]` text with no type
    // left to recognise, so this has to happen on the transcript's own copy.
    const history = [ownerMessage, sidekickLine, reply];

    const hidden = resolveAttemptHistoryForTurn({ messages: history, sidekickEntriesHidden: true });
    expect(hidden).toHaveLength(3);
    expect(hidden[0]).toBe(ownerMessage);
    expect(hidden[2]).toBe(reply);
    expect(JSON.stringify(hidden[1])).not.toContain("Sidekick");
    expect(JSON.stringify(hidden[1])).not.toContain("Frank");
    expect(hidden[1]).toMatchObject({
      role: "user",
      provenance: { kind: "internal_system" },
      playerOneSystem: { type: "system-notice", severity: "info", forwardToModel: true },
    });
    expect(resolveAttemptHistoryForTurn({ messages: history, sidekickEntriesHidden: false })).toBe(history);
  });

  // Mai, 24 Nov 21:25: compaction reaches nothing outside the session, so the inside rule must not switch it off. A
  // cache-reusing compaction is held back only when the turn is shown less than the whole history, never merely
  // because its session may not reach the devices: since #208 such a session is written no Sidekick entry, and it
  // compacts as it did on main (a hook's, a scheduled job's or an app's session, a group, a contact's chat).
  it("is shown less than the whole history only when it hides an entry the history holds", () => {
    const withLine = [ownerMessage, sidekickLine, reply];
    const withoutLine = [ownerMessage, reply];
    expect(attemptHistoryHidesEntries({ messages: withLine, sidekickEntriesHidden: true })).toBe(true);
    expect(attemptHistoryHidesEntries({ messages: withoutLine, sidekickEntriesHidden: true })).toBe(false);
    expect(attemptHistoryHidesEntries({ messages: withLine, sidekickEntriesHidden: false })).toBe(false);
    expect(attemptHistoryHidesEntries({ messages: [], sidekickEntriesHidden: true })).toBe(false);
  });

  it("keeps model-fallback and account-pools notices on owner turns and drops them on outside turns while keeping other system-notice rows", () => {
    const modelFallback = {
      role: "user",
      content: "[system] Switched to fallback model anthropic/claude-sonnet-4-5.",
      playerOneSystem: { type: "model-fallback", severity: "warn", forwardToModel: true },
    };
    const legacyAccountPools = {
      role: "user",
      content: "[system] Sign-in passed over; pool accounts pay now.",
      openclawSystem: {
        type: "system-notice",
        severity: "info",
        data: { source: "account-pools", event: "sign-in-passed-over" },
      },
    };
    const otherNotice = {
      role: "user",
      content: "[system] Session checkpoint recorded.",
      playerOneSystem: { type: "system-notice", severity: "info", data: { source: "session-checkpoint" } },
    };
    const history = [ownerMessage, modelFallback, legacyAccountPools, otherNotice, reply];

    // Owner / closed-DM turns keep all entries and preserve array identity.
    expect(
      resolveAttemptHistoryForTurn({
        messages: history,
        sidekickEntriesHidden: false,
        omitOutsideTurnNotices: false,
      }),
    ).toBe(history);
    expect(
      attemptHistoryHidesEntries({
        messages: history,
        sidekickEntriesHidden: false,
        omitOutsideTurnNotices: false,
      }),
    ).toBe(false);

    // Outside turns drop model-fallback and account-pools notices while keeping non-account-pools system-notice rows.
    const filtered = resolveAttemptHistoryForTurn({
      messages: history,
      sidekickEntriesHidden: false,
      omitOutsideTurnNotices: true,
    });
    expect(filtered).toEqual([ownerMessage, otherNotice, reply]);
    expect(
      attemptHistoryHidesEntries({
        messages: history,
        sidekickEntriesHidden: false,
        omitOutsideTurnNotices: true,
      }),
    ).toBe(true);
    expect(
      attemptHistoryHidesEntries({
        messages: [ownerMessage, otherNotice, reply],
        sidekickEntriesHidden: false,
        omitOutsideTurnNotices: true,
      }),
    ).toBe(false);
  });
});
