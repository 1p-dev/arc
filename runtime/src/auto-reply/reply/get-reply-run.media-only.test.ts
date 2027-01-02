import { beforeEach, describe, expect, it, vi } from "vitest";
import { runPreparedReply } from "./get-reply-run.js";

const participationMock = vi.hoisted(() => ({
  recordOperatorParticipation: vi.fn(async () => null),
}));

vi.mock("../../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: participationMock.recordOperatorParticipation,
}));

const noteTurnMessage = vi.hoisted(() => vi.fn());
vi.mock("../../agents/bash-tools.exec-wake-other-input.js", () => ({ noteTurnMessage }));

vi.mock("../../agents/auth-profiles/session-override.js", () => ({
  resolveSessionAuthProfileOverride: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../agents/pi-embedded.runtime.js", () => ({
  abortEmbeddedPiRun: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunActive: vi.fn().mockReturnValue(false),
  isEmbeddedPiRunStreaming: vi.fn().mockReturnValue(false),
  resolveEmbeddedSessionLane: vi.fn().mockReturnValue("session:session-key"),
}));

vi.mock("../../config/sessions/group.js", () => ({
  resolveGroupSessionKey: vi.fn().mockReturnValue(undefined),
}));

vi.mock("../../config/sessions/paths.js", () => ({
  resolveSessionFilePath: vi.fn().mockReturnValue("/tmp/session.jsonl"),
  resolveSessionFilePathOptions: vi.fn().mockReturnValue({}),
}));

vi.mock("../../config/sessions/store.js", () => ({
  updateSessionStore: vi.fn(),
  upsertSessionStoreEntry: vi.fn(async () => {}),
}));

vi.mock("../../globals.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../globals.js")>()),
  logVerbose: vi.fn(),
}));

vi.mock("../../process/command-queue.js", () => ({
  clearCommandLane: vi.fn().mockReturnValue(0),
  getQueueSize: vi.fn().mockReturnValue(0),
  isCommandLaneCancelled: vi.fn().mockReturnValue(false),
}));

vi.mock("../../routing/session-key.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../routing/session-key.js")>()),
  normalizeMainKey: vi.fn().mockReturnValue("main"),
  normalizeAgentId: vi.fn((id?: string) => id ?? "default"),
}));

vi.mock("../../utils/provider-utils.js", () => ({
  isReasoningTagProvider: vi.fn().mockReturnValue(false),
}));

vi.mock("../command-detection.js", () => ({
  hasControlCommand: vi.fn().mockReturnValue(false),
}));

vi.mock("./agent-runner.runtime.js", () => ({
  runReplyAgent: vi.fn().mockResolvedValue({ text: "ok" }),
}));

vi.mock("./body.js", () => ({
  applySessionHints: vi.fn().mockImplementation(async ({ baseBody }) => baseBody),
}));

vi.mock("./groups.js", () => ({
  buildGroupIntro: vi.fn().mockReturnValue(""),
  buildGroupChatContext: vi.fn().mockReturnValue(""),
}));

vi.mock("./inbound-meta.js", () => ({
  buildInboundMetaSystemPrompt: vi.fn().mockReturnValue(""),
  buildInboundUserContextPrefix: vi.fn().mockReturnValue(""),
}));

vi.mock("./queue/settings.js", () => ({
  resolveQueueSettings: vi.fn().mockReturnValue({ mode: "followup" }),
}));

vi.mock("./session-updates.runtime.js", () => ({
  ensureSkillSnapshot: vi.fn().mockImplementation(async ({ sessionEntry, systemSent }) => ({
    sessionEntry,
    systemSent,
    skillsSnapshot: undefined,
  })),
}));

vi.mock("./session-system-events.js", () => ({
  drainSystemEventsEntry: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("./typing-mode.js", () => ({
  resolveTypingMode: vi.fn().mockReturnValue("off"),
}));

import { resolveSessionAuthProfileOverride } from "../../agents/auth-profiles/session-override.js";
import { resolveRunAttemptThinkLevel } from "./agent-runner-utils.js";
import { runReplyAgent } from "./agent-runner.runtime.js";
import { drainSystemEventsEntry } from "./session-system-events.js";
import { resolveTypingMode } from "./typing-mode.js";

function baseParams(
  overrides: Partial<Parameters<typeof runPreparedReply>[0]> = {},
): Parameters<typeof runPreparedReply>[0] {
  return {
    ctx: {
      Body: "",
      RawBody: "",
      CommandBody: "",
      ThreadHistoryBody: "Earlier message in this thread",
      OriginatingChannel: "slack",
      OriginatingTo: "C123",
      ChatType: "group",
    },
    sessionCtx: {
      Body: "",
      BodyStripped: "",
      ThreadHistoryBody: "Earlier message in this thread",
      MediaPath: "/tmp/input.png",
      Provider: "slack",
      ChatType: "group",
      OriginatingChannel: "slack",
      OriginatingTo: "C123",
    },
    cfg: { session: {}, channels: {}, agents: { defaults: {} } },
    agentId: "default",
    agentDir: "/tmp/agent",
    agentCfg: {},
    sessionCfg: {},
    commandAuthorized: true,
    command: {
      isAuthorizedSender: true,
      commandBodyNormalized: "",
      abortKey: "session-key",
      ownerList: [],
      senderIsOwner: false,
    } as never,
    commandSource: "",
    allowTextCommands: true,
    directives: {
      hasThinkDirective: false,
      thinkLevel: undefined,
    } as never,
    defaultActivation: "always",
    resolvedThinkLevel: "high",
    resolvedVerboseLevel: "off",
    resolvedReasoningLevel: "off",
    resolvedElevatedLevel: "off",
    elevatedEnabled: false,
    elevatedAllowed: false,
    blockStreamingEnabled: false,
    resolvedBlockStreamingBreak: "message_end",
    modelState: {
      resolveDefaultThinkingLevel: async () => "medium",
    } as never,
    provider: "anthropic",
    model: "claude-opus-4-1",
    typing: {
      onReplyStart: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn(),
    } as never,
    defaultModel: "claude-opus-4-1",
    timeoutMs: 30_000,
    isNewSession: true,
    systemSent: true,
    sessionKey: "session-key",
    workspaceDir: "/tmp/workspace",
    abortedLastRun: false,
    ...overrides,
  };
}

describe("runPreparedReply media-only handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps a chat on its own account where no other may take over, whatever account the default names", async () => {
    vi.mocked(resolveSessionAuthProfileOverride).mockResolvedValueOnce("google-antigravity:own");
    const own = { provider: "google-antigravity", model: "gemini-test" };
    await runPreparedReply(
      baseParams({
        ...own,
        modelState: {
          resolveDefaultThinkingLevel: async () => "medium",
          ...own,
          pinnedProfileId: "google-antigravity:named",
        } as never,
      }),
    );
    const run = vi.mocked(runReplyAgent).mock.calls[0]?.[0]?.followupRun.run;
    expect(run).toMatchObject({
      authProfileId: "google-antigravity:own",
      primaryAllowedProfileIds: ["google-antigravity:own"],
    });
  });

  it.each([
    ["a route names", {}, "auto"],
    ["the chat's own pin names", { pinned: true }, "user"],
  ])("runs on the account %s, and counts only a pin as a pick", async (_who, pin, source) => {
    const own = { provider: "anthropic", model: "claude-opus-4-1" };
    await runPreparedReply(
      baseParams({
        modelState: {
          resolveDefaultThinkingLevel: async () => "medium",
          ...own,
          pinnedProfileId: "anthropic:named",
          ...pin,
        } as never,
      }),
    );
    const run = vi.mocked(runReplyAgent).mock.calls[0]?.[0]?.followupRun.run;
    expect(run).toMatchObject({ authProfileId: "anthropic:named", authProfileIdSource: source });
  });

  it("allows media-only prompts and preserves thread context in queued followups", async () => {
    const result = await runPreparedReply(baseParams());
    expect(result).toEqual({ text: "ok" });

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call).toBeTruthy();
    expect(call?.followupRun.prompt).toContain("[Thread history - for context]");
    expect(call?.followupRun.prompt).toContain("Earlier message in this thread");
    expect(call?.followupRun.prompt).toContain("[User sent media without caption]");
  });

  it("keeps the second-precision time in hidden request context", async () => {
    const now = Date.UTC(2026, 6, 6, 13, 30, 59);
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await runPreparedReply(baseParams());

      const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
      expect(call?.followupRun.prompt).not.toContain("[system] time:");
      expect(call?.followupRun.inboundSystemContext?.split("\n\n")[0]).toBe(
        "[system] time: 1:30:59pm 6/Jul/2026 UTC [/system]",
      );
      expect(call?.followupRun.enqueuedAt).toBe(now);
    } finally {
      nowSpy.mockRestore();
    }
  });

  // T-9d2b4e6a1f37: the sending page's context for one message (chat.send `extraSystemPrompt`) rides the message's
  // hidden request context, which a steer into a running turn carries as well as its own turn.
  it("carries the sending page's context for the message in its hidden request context, never in the prompt", async () => {
    const params = baseParams();
    await runPreparedReply({
      ...params,
      sessionCtx: { ...params.sessionCtx, RequestSystemPrompt: "Panels note for this message." },
    });

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call?.followupRun.inboundSystemContext).toContain("Panels note for this message.");
    expect(call?.followupRun.prompt).not.toContain("Panels note for this message.");
  });

  it("keeps thread history context on follow-up turns", async () => {
    const result = await runPreparedReply(
      baseParams({
        isNewSession: false,
      }),
    );
    expect(result).toEqual({ text: "ok" });

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call).toBeTruthy();
    expect(call?.followupRun.prompt).toContain("[Thread history - for context]");
    expect(call?.followupRun.prompt).toContain("Earlier message in this thread");
  });

  it("returns the empty-body reply when there is no text and no media", async () => {
    const result = await runPreparedReply(
      baseParams({
        ctx: {
          Body: "",
          RawBody: "",
          CommandBody: "",
        },
        sessionCtx: {
          Body: "",
          BodyStripped: "",
          Provider: "slack",
        },
      }),
    );

    expect(result).toEqual({
      text: "I didn't receive any text in your message. Please resend or add a caption.",
    });
    expect(vi.mocked(runReplyAgent)).not.toHaveBeenCalled();
  });

  it("notes a message that starts a turn, and neither a heartbeat nor a message with nothing in it", async () => {
    const params = baseParams();
    await runPreparedReply(params);
    expect(noteTurnMessage.mock.calls).toEqual([[params.sessionKey]]);

    noteTurnMessage.mockClear();
    await runPreparedReply(baseParams({ opts: { isSentry: true } }));
    await runPreparedReply(
      baseParams({
        ctx: { Body: "", RawBody: "", CommandBody: "" },
        sessionCtx: { Body: "", BodyStripped: "", Provider: "slack" },
      }),
    );
    expect(noteTurnMessage).not.toHaveBeenCalled();
  });

  it("uses inbound origin channel for run messageProvider", async () => {
    await runPreparedReply(
      baseParams({
        ctx: {
          Body: "",
          RawBody: "",
          CommandBody: "",
          ThreadHistoryBody: "Earlier message in this thread",
          OriginatingChannel: "webchat",
          OriginatingTo: "session:abc",
          ChatType: "group",
        },
        sessionCtx: {
          Body: "",
          BodyStripped: "",
          ThreadHistoryBody: "Earlier message in this thread",
          MediaPath: "/tmp/input.png",
          Provider: "telegram",
          ChatType: "group",
          OriginatingChannel: "telegram",
          OriginatingTo: "telegram:123",
        },
      }),
    );

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call?.followupRun.run.messageProvider).toBe("webchat");
  });

  it("reply-to-message: marks a provider-native reply without adding reply text metadata", async () => {
    await runPreparedReply(
      baseParams({
        ctx: {
          Body: "answer",
          RawBody: "answer",
          CommandBody: "answer",
          ReplyToId: "42",
          ReplyToBody: "older message",
          Provider: "telegram",
          OriginatingChannel: "telegram",
          OriginatingTo: "telegram:123",
        },
        sessionCtx: {
          Body: "answer",
          BodyStripped: "answer",
          ReplyToId: "42",
          ReplyToBody: "older message",
          Provider: "telegram",
          OriginatingChannel: "telegram",
          OriginatingTo: "telegram:123",
        },
      }),
    );

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call?.followupRun.run.replyToMessage).toBe(true);
    expect(JSON.stringify(call?.followupRun.run)).not.toContain("older message");
  });

  it("prefers Provider over Surface when origin channel is missing", async () => {
    await runPreparedReply(
      baseParams({
        ctx: {
          Body: "",
          RawBody: "",
          CommandBody: "",
          ThreadHistoryBody: "Earlier message in this thread",
          OriginatingChannel: undefined,
          OriginatingTo: undefined,
          Provider: "feishu",
          Surface: "webchat",
          ChatType: "group",
        },
        sessionCtx: {
          Body: "",
          BodyStripped: "",
          ThreadHistoryBody: "Earlier message in this thread",
          MediaPath: "/tmp/input.png",
          Provider: "webchat",
          ChatType: "group",
          OriginatingChannel: undefined,
          OriginatingTo: undefined,
        },
      }),
    );

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call?.followupRun.run.messageProvider).toBe("feishu");
  });

  it("passes suppressTyping through typing mode resolution", async () => {
    await runPreparedReply(
      baseParams({
        opts: {
          suppressTyping: true,
        },
      }),
    );

    const call = vi.mocked(resolveTypingMode).mock.calls[0]?.[0] as { suppressTyping?: boolean } | undefined;
    expect(call?.suppressTyping).toBe(true);
  });

  it("routes queued system events into a typed entry before the turn, never the sender's message or the system prompt", async () => {
    vi.mocked(drainSystemEventsEntry).mockResolvedValueOnce({
      type: "system-events",
      text: "System: [t] Model switched.",
      data: { events: [] },
      idempotencyKey: "system-events",
    });

    await runPreparedReply(
      baseParams({
        ctx: { Body: "hello", RawBody: "hello" },
        sessionCtx: { Body: "hello", BodyStripped: "hello" },
      }),
    );

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call).toBeTruthy();
    // The model still reads the event, from the entry written just before the turn ...
    expect(call?.followupRun.inboundSystemEntries).toEqual([
      {
        type: "system-events",
        text: "System: [t] Model switched.",
        data: { events: [] },
        idempotencyKey: "system-events",
      },
    ]);
    // ... and the message the transcript stores as the sender's is only what they sent.
    expect(call?.commandBody).not.toContain("System:");
    expect(call?.commandBody).toContain("hello");
    expect(call?.followupRun.run.extraSystemPrompt ?? "").not.toContain("Runtime System Events");
  });

  it("preserves the first-token think hint when system events are queued", async () => {
    vi.mocked(drainSystemEventsEntry).mockResolvedValueOnce({
      type: "system-events",
      text: "System: [t] Node connected.",
      data: { events: [] },
      idempotencyKey: "system-events",
    });

    await runPreparedReply(
      baseParams({
        ctx: { Body: "low tell me about cats", RawBody: "low tell me about cats" },
        sessionCtx: { Body: "low tell me about cats", BodyStripped: "low tell me about cats" },
        resolvedThinkLevel: undefined,
      }),
    );

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call).toBeTruthy();
    expect(call?.followupRun.run.thinkLevel).toBe("low");
    expect(call?.commandBody).toContain("tell me about cats");
    expect(call?.commandBody).not.toMatch(/^low\b/);
    expect(call?.commandBody).not.toContain("Node connected");
    expect(call?.followupRun.inboundSystemEntries?.[0]?.text).toBe("System: [t] Node connected.");
  });

  it("runs a model the catalogue doesn't know at the default its model list gave, and another one at its own", async () => {
    // As get-reply-directives fills it in for a chat with no level of its own: a reasoning model starts at low.
    await runPreparedReply(baseParams({ provider: "my-box", model: "own-reasoner", resolvedThinkLevel: "low" }));

    const run = vi.mocked(runReplyAgent).mock.calls[0]?.[0]?.followupRun.run;
    expect(run?.thinkLevel).toBe("low");
    expect(resolveRunAttemptThinkLevel(run, "my-box", "own-reasoner")).toBe("low");
    expect(resolveRunAttemptThinkLevel(run, "my-box", "another")).toBe("off");
    // Nor does one that stands in for it take it over.
    expect(resolveRunAttemptThinkLevel(run, "my-box", "another", true)).toBe("off");
  });

  it("carries system events to deferred turns as the entry, not inside followupRun.prompt", async () => {
    vi.mocked(drainSystemEventsEntry).mockResolvedValueOnce({
      type: "system-events",
      text: "System: [t] Node connected.",
      data: { events: [] },
      idempotencyKey: "system-events",
    });

    await runPreparedReply(baseParams());

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call).toBeTruthy();
    expect(call?.followupRun.prompt).not.toContain("Node connected");
    expect(call?.followupRun.inboundSystemEntries?.map((entry) => entry.type)).toEqual(["system-events"]);
  });

  it("does not strip think-hint token from deferred queue body", async () => {
    // In steer mode the inferred thinkLevel is never consumed, so the first token
    // must not be stripped from the queue/steer body (followupRun.prompt).
    vi.mocked(drainSystemEventsEntry).mockResolvedValueOnce(undefined);

    await runPreparedReply(
      baseParams({
        ctx: { Body: "low steer this conversation", RawBody: "low steer this conversation" },
        sessionCtx: {
          Body: "low steer this conversation",
          BodyStripped: "low steer this conversation",
        },
        resolvedThinkLevel: undefined,
      }),
    );

    const call = vi.mocked(runReplyAgent).mock.calls[0]?.[0];
    expect(call).toBeTruthy();
    // Queue body (used by steer mode) must keep the full original text.
    expect(call?.followupRun.prompt).toContain("low steer this conversation");
  });

  it("wires inbound channel operator participation strictly to owner non-email channels", async () => {
    vi.mocked(drainSystemEventsEntry).mockResolvedValue(undefined);

    // Owner Telegram DM -> recorded.
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:owner-1",
        agentId: "main",
        ctx: { Body: "hi from tg", RawBody: "hi from tg", Provider: "telegram", OriginatingChannel: "telegram" },
        sessionCtx: {
          Body: "hi from tg",
          BodyStripped: "hi from tg",
          Provider: "telegram",
          OriginatingChannel: "telegram",
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "hi from tg",
          abortKey: "agent:main:telegram:direct:owner-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).toHaveBeenCalledTimes(1);
    expect(participationMock.recordOperatorParticipation).toHaveBeenCalledWith({
      sessionKey: "agent:main:telegram:direct:owner-1",
      agentId: "main",
    });

    // Email channel even when senderIsOwner is true -> NOT recorded (D-1211 / M10).
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:email:thread-1",
        agentId: "main",
        ctx: { Body: "hi from email", RawBody: "hi from email", Provider: "email", OriginatingChannel: "email" },
        sessionCtx: {
          Body: "hi from email",
          BodyStripped: "hi from email",
          Provider: "email",
          OriginatingChannel: "email",
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "hi from email",
          abortKey: "agent:main:email:thread-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();

    // Non-owner Telegram contact -> NOT recorded (M15).
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:contact-2",
        agentId: "main",
        ctx: {
          Body: "hi from contact",
          RawBody: "hi from contact",
          Provider: "telegram",
          OriginatingChannel: "telegram",
        },
        sessionCtx: {
          Body: "hi from contact",
          BodyStripped: "hi from contact",
          Provider: "telegram",
          OriginatingChannel: "telegram",
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "hi from contact",
          abortKey: "agent:main:telegram:direct:contact-2",
          ownerList: ["owner-1"],
          senderIsOwner: false,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();

    // Cron/sentry delivery to Telegram (OriginatingChannel: "telegram", Provider: "cron-event") -> MUST NOT record.
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:owner-1",
        agentId: "main",
        ctx: {
          Body: "scheduled report",
          RawBody: "scheduled report",
          Provider: "cron-event",
          Surface: "cron-event",
          OriginatingChannel: "telegram",
          TrustedRunAuthority: "owner",
        },
        sessionCtx: {
          Body: "scheduled report",
          BodyStripped: "scheduled report",
          Provider: "cron-event",
          OriginatingChannel: "telegram",
        },
        command: {
          isAuthorizedSender: false,
          commandBodyNormalized: "scheduled report",
          abortKey: "agent:main:telegram:direct:owner-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();

    // Webchat turn delivering to Telegram (Provider: "webchat", OriginatingChannel: "telegram") -> NOT recorded here
    // (`chat.send` already owns per-person webchat attribution).
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:owner-1",
        agentId: "main",
        ctx: {
          Body: "sent from webchat",
          RawBody: "sent from webchat",
          Provider: "webchat",
          Surface: "webchat",
          OriginatingChannel: "telegram",
        },
        sessionCtx: {
          Body: "sent from webchat",
          BodyStripped: "sent from webchat",
          Provider: "webchat",
          OriginatingChannel: "telegram",
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "sent from webchat",
          abortKey: "agent:main:telegram:direct:owner-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();

    // Owner writing in a Telegram group -> recorded; another member inheriting session-stamp -> NOT recorded.
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:group:-5001",
        agentId: "main",
        ctx: {
          Body: "owner in group",
          RawBody: "owner in group",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "group",
        },
        sessionCtx: {
          Body: "owner in group",
          BodyStripped: "owner in group",
          Provider: "telegram",
          ChatType: "group",
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "owner in group",
          abortKey: "agent:main:telegram:group:-5001",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).toHaveBeenCalledTimes(1);

    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:group:-5001",
        agentId: "main",
        ctx: {
          Body: "other member in group",
          RawBody: "other member in group",
          Provider: "telegram",
          Surface: "telegram",
          ChatType: "group",
        },
        sessionCtx: {
          Body: "other member in group",
          BodyStripped: "other member in group",
          Provider: "telegram",
          ChatType: "group",
        },
        command: {
          isAuthorizedSender: false,
          commandBodyNormalized: "other member in group",
          abortKey: "agent:main:telegram:group:-5001",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "session-stamp",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();

    // Outside app turn (`SenderIsApp: true`) -> NOT recorded even on a non-excluded channel.
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:owner-1",
        agentId: "main",
        ctx: {
          Body: "from outside app",
          RawBody: "from outside app",
          Provider: "telegram",
          Surface: "telegram",
          SenderIsApp: true,
        },
        sessionCtx: {
          Body: "from outside app",
          BodyStripped: "from outside app",
          Provider: "telegram",
        },
        command: {
          isAuthorizedSender: false,
          commandBodyNormalized: "from outside app",
          abortKey: "agent:main:telegram:direct:owner-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();
  });

  it("sets followupRun.run.primaryOperatorTurn for owner Telegram DM and leaves it unset for cron-event routed to Telegram", async () => {
    vi.mocked(drainSystemEventsEntry).mockResolvedValue(undefined);

    // Owner cron-event routed to Telegram: OriginatingChannel is telegram and
    // TrustedRunAuthority is owner, so primaryOperatorTurn must stay unset and
    // participation must not be recorded.
    vi.mocked(runReplyAgent).mockClear();
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:owner-1",
        agentId: "main",
        ctx: {
          Body: "scheduled check",
          RawBody: "scheduled check",
          Provider: "cron-event",
          OriginatingChannel: "telegram",
          TrustedRunAuthority: "owner",
          InputProvenance: { kind: "internal_system" },
        },
        sessionCtx: {
          Body: "scheduled check",
          BodyStripped: "scheduled check",
          Provider: "cron-event",
          OriginatingChannel: "telegram",
          InputProvenance: { kind: "internal_system" },
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "scheduled check",
          abortKey: "agent:main:telegram:direct:owner-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    const cronCall = vi.mocked(runReplyAgent).mock.calls.at(-1)?.[0];
    expect(cronCall?.followupRun.run.primaryOperatorTurn).toBeUndefined();
    expect(participationMock.recordOperatorParticipation).not.toHaveBeenCalled();

    // Real owner Telegram DM: sets primaryOperatorTurn = true and records participation.
    vi.mocked(runReplyAgent).mockClear();
    participationMock.recordOperatorParticipation.mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:telegram:direct:owner-1",
        agentId: "main",
        ctx: {
          Body: "yes, ship it",
          RawBody: "yes, ship it",
          Provider: "telegram",
          OriginatingChannel: "telegram",
        },
        sessionCtx: {
          Body: "yes, ship it",
          BodyStripped: "yes, ship it",
          Provider: "telegram",
          OriginatingChannel: "telegram",
        },
        command: {
          isAuthorizedSender: true,
          commandBodyNormalized: "yes, ship it",
          abortKey: "agent:main:telegram:direct:owner-1",
          ownerList: ["owner-1"],
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
        } as never,
      }),
    );
    const ownerDmCall = vi.mocked(runReplyAgent).mock.calls.at(-1)?.[0];
    expect(ownerDmCall?.followupRun.run.primaryOperatorTurn).toBe(true);
    expect(participationMock.recordOperatorParticipation).toHaveBeenCalledTimes(1);
  });

  it("restricts system-event draining to session-settings notices when SystemEventDrainFilter is set", async () => {
    vi.mocked(drainSystemEventsEntry).mockClear();
    vi.mocked(drainSystemEventsEntry).mockResolvedValue(undefined);

    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:main",
        agentId: "main",
        ctx: {
          Body: "Read SENTRY.md",
          RawBody: "Read SENTRY.md",
          Provider: "heartbeat",
          SessionOwnerAuthority: true,
          SystemEventDrainFilter: "session-settings-only",
          InputProvenance: { kind: "internal_system", sourceChannel: "heartbeat" },
        },
        sessionCtx: {
          Body: "Read SENTRY.md",
          BodyStripped: "Read SENTRY.md",
          Provider: "heartbeat",
          InputProvenance: { kind: "internal_system", sourceChannel: "heartbeat" },
        },
      }),
    );

    const drainParams = vi.mocked(drainSystemEventsEntry).mock.calls.at(-1)?.[0];
    expect(typeof drainParams?.where).toBe("function");
    expect(drainParams?.where?.({ text: "Model switched", ts: 1, contextKey: "model:anthropic/claude-opus-4-6" })).toBe(
      true,
    );
    expect(drainParams?.where?.({ text: "Cron: reminder", ts: 2, contextKey: "cron:job-1" })).toBe(false);
    expect(drainParams?.where?.({ text: "Exec finished", ts: 3 })).toBe(false);

    vi.mocked(drainSystemEventsEntry).mockClear();
    await runPreparedReply(
      baseParams({
        sessionKey: "agent:main:main",
        agentId: "main",
      }),
    );
    expect(vi.mocked(drainSystemEventsEntry).mock.calls.at(-1)?.[0]?.where).toBeUndefined();
  });
});
