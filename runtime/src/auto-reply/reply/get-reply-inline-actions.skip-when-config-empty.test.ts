import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SkillCommandSpec } from "../../agents/skills.js";
import type { SessionEntry } from "../../config/sessions.js";
import type { TemplateContext } from "../templating.js";
import { clearInlineDirectives } from "./get-reply-directives-utils.js";
import { buildTestCtx } from "./test-ctx.js";
import type { TypingController } from "./typing.js";

const handleCommandsMock = vi.fn();
const getChannelPluginMock = vi.fn();
const toolExecuteMock = vi.fn();
const recordCardMock = vi.hoisted(() => vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })));
vi.mock("../../gateway/chat-request-failure.js", () => ({ persistChatRequestFailureInSessionLane: recordCardMock }));

vi.mock("../../agents/player-one-tools.runtime.js", () => ({
  createPlayerOneTools: () => [{ name: "probe", execute: toolExecuteMock }],
}));

vi.mock("./commands.runtime.js", () => ({
  handleCommands: (...args: unknown[]) => handleCommandsMock(...args),
  buildStatusReply: vi.fn(),
}));

vi.mock("../../channels/plugins/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../channels/plugins/index.js")>();
  return {
    ...actual,
    getChannelPlugin: (...args: unknown[]) => getChannelPluginMock(...args),
  };
});

// Import after mocks.
const { handleInlineActions } = await import("./get-reply-inline-actions.js");
type HandleInlineActionsInput = Parameters<typeof handleInlineActions>[0];

const createTypingController = (): TypingController => ({
  onReplyStart: async () => {},
  startTypingLoop: async () => {},
  startTypingOnText: async () => {},
  refreshTypingTtl: () => {},
  isActive: () => false,
  markRunComplete: () => {},
  markDispatchIdle: () => {},
  cleanup: vi.fn(),
});

const createHandleInlineActionsInput = (params: {
  ctx: ReturnType<typeof buildTestCtx>;
  typing: TypingController;
  cleanedBody: string;
  command?: Partial<HandleInlineActionsInput["command"]>;
  overrides?: Partial<Omit<HandleInlineActionsInput, "ctx" | "sessionCtx" | "typing" | "command">>;
}): HandleInlineActionsInput => {
  const baseCommand: HandleInlineActionsInput["command"] = {
    surface: "whatsapp",
    channel: "whatsapp",
    channelId: "whatsapp",
    ownerList: [],
    senderIsOwner: false,
    ownerAuthoritySource: "none",
    isAuthorizedSender: false,
    senderId: undefined,
    abortKey: "whatsapp:+999",
    rawBodyNormalized: params.cleanedBody,
    commandBodyNormalized: params.cleanedBody,
    from: "whatsapp:+999",
    to: "whatsapp:+999",
  };
  return {
    ctx: params.ctx,
    sessionCtx: params.ctx as unknown as TemplateContext,
    cfg: {},
    agentId: "main",
    sessionKey: "s:main",
    workspaceDir: "/tmp",
    isGroup: false,
    typing: params.typing,
    allowTextCommands: false,
    inlineStatusRequested: false,
    command: {
      ...baseCommand,
      ...params.command,
    },
    directives: clearInlineDirectives(params.cleanedBody),
    cleanedBody: params.cleanedBody,
    elevatedEnabled: false,
    elevatedAllowed: false,
    elevatedFailures: [],
    defaultActivation: () => "always",
    resolvedThinkLevel: undefined,
    resolvedVerboseLevel: undefined,
    resolvedReasoningLevel: "off",
    resolvedElevatedLevel: "off",
    resolveDefaultThinkingLevel: async () => "off",
    provider: "openai",
    model: "gpt-4o-mini",
    contextTokens: 0,
    abortedLastRun: false,
    sessionScope: "per-sender",
    ...params.overrides,
  };
};

async function expectInlineActionSkipped(params: {
  ctx: ReturnType<typeof buildTestCtx>;
  typing: TypingController;
  cleanedBody: string;
  command?: Partial<HandleInlineActionsInput["command"]>;
  overrides?: Partial<Omit<HandleInlineActionsInput, "ctx" | "sessionCtx" | "typing" | "command">>;
}) {
  const result = await handleInlineActions(createHandleInlineActionsInput(params));
  expect(result).toEqual({ kind: "reply", reply: undefined });
  expect(params.typing.cleanup).toHaveBeenCalled();
  expect(handleCommandsMock).not.toHaveBeenCalled();
}

describe("handleInlineActions", () => {
  beforeEach(() => {
    handleCommandsMock.mockReset();
    handleCommandsMock.mockResolvedValue({ shouldContinue: true, reply: undefined });
    getChannelPluginMock.mockReset();
    getChannelPluginMock.mockImplementation((channelId?: string) =>
      channelId === "whatsapp" ? { commands: { skipWhenConfigEmpty: true } } : undefined,
    );
  });

  it("skips whatsapp replies when config is empty and From !== To", async () => {
    const typing = createTypingController();

    const ctx = buildTestCtx({
      From: "whatsapp:+999",
      To: "whatsapp:+123",
      Body: "hi",
    });
    await expectInlineActionSkipped({
      ctx,
      typing,
      cleanedBody: "hi",
      command: { to: "whatsapp:+123" },
    });
  });

  it("forwards agentDir into handleCommands", async () => {
    const typing = createTypingController();

    handleCommandsMock.mockResolvedValue({ shouldContinue: false, reply: { text: "done" } });

    const ctx = buildTestCtx({
      Body: "/status",
      CommandBody: "/status",
    });
    const agentDir = "/tmp/inline-agent";

    const result = await handleInlineActions(
      createHandleInlineActionsInput({
        ctx,
        typing,
        cleanedBody: "/status",
        command: {
          isAuthorizedSender: true,
          senderId: "sender-1",
          abortKey: "sender-1",
        },
        overrides: {
          cfg: { commands: { text: true } },
          agentDir,
        },
      }),
    );

    expect(result).toEqual({ kind: "reply", reply: { text: "done" } });
    expect(handleCommandsMock).toHaveBeenCalledTimes(1);
    expect(handleCommandsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        agentDir,
      }),
    );
  });

  it.each([
    ["inter_session", { InputProvenance: { kind: "inter_session" as const, sourceTool: "teammate" } }],
    ["internal_system", { InputProvenance: { kind: "internal_system" as const, sourceTool: "timer" } }],
    ["cron-event", { Provider: "cron-event", Surface: "cron-event" }],
  ])("never forwards %s slash turns into handleCommands (T-1205)", async (_label, ctxOverrides) => {
    const typing = createTypingController();
    const ctx = buildTestCtx({
      Body: "/status",
      CommandBody: "/status",
      ...ctxOverrides,
    });

    const result = await handleInlineActions(
      createHandleInlineActionsInput({
        ctx,
        typing,
        cleanedBody: "/status",
        command: {
          isAuthorizedSender: true,
          senderId: "sender-1",
          abortKey: "sender-1",
        },
        overrides: {
          cfg: { commands: { text: true } },
          allowTextCommands: true,
        },
      }),
    );

    expect(result.kind).toBe("continue");
    expect(handleCommandsMock).not.toHaveBeenCalled();
  });

  it("skips stale queued messages that are at or before the /stop cutoff", async () => {
    const typing = createTypingController();
    const sessionEntry: SessionEntry = {
      sessionId: "session-1",
      updatedAt: Date.now(),
      abortCutoffMessageSid: "42",
      abortedLastRun: true,
    };
    const sessionStore = { "s:main": sessionEntry };
    const ctx = buildTestCtx({
      Body: "old queued message",
      CommandBody: "old queued message",
      MessageSid: "41",
    });

    await expectInlineActionSkipped({
      ctx,
      typing,
      cleanedBody: "old queued message",
      command: {
        rawBodyNormalized: "old queued message",
        commandBodyNormalized: "old queued message",
      },
      overrides: {
        sessionEntry,
        sessionStore,
      },
    });
  });

  it("clears /stop cutoff when a newer message arrives", async () => {
    const typing = createTypingController();
    const sessionEntry: SessionEntry = {
      sessionId: "session-2",
      updatedAt: Date.now(),
      abortCutoffMessageSid: "42",
      abortedLastRun: true,
    };
    const sessionStore = { "s:main": sessionEntry };
    const ctx = buildTestCtx({
      Body: "new message",
      CommandBody: "new message",
      MessageSid: "43",
    });

    const result = await handleInlineActions(
      createHandleInlineActionsInput({
        ctx,
        typing,
        cleanedBody: "new message",
        command: {
          rawBodyNormalized: "new message",
          commandBodyNormalized: "new message",
        },
        overrides: {
          sessionEntry,
          sessionStore,
        },
      }),
    );

    // The cutoff clears before the command gate; a plain (non-slash) message
    // then falls through to the agent instead of running command handlers.
    expect(result).toMatchObject({ kind: "continue", abortedLastRun: false });
    expect(sessionStore["s:main"]?.abortCutoffMessageSid).toBeUndefined();
    expect(sessionStore["s:main"]?.abortCutoffTimestamp).toBeUndefined();
    expect(handleCommandsMock).not.toHaveBeenCalled();
  });

  it("rewrites Claude bundle markdown commands into a native agent prompt", async () => {
    const typing = createTypingController();
    handleCommandsMock.mockResolvedValue({ shouldContinue: false, reply: { text: "done" } });
    const ctx = buildTestCtx({
      Body: "/office_hours build me a deployment plan",
      CommandBody: "/office_hours build me a deployment plan",
    });
    const skillCommands: SkillCommandSpec[] = [
      {
        name: "office_hours",
        skillName: "office-hours",
        description: "Office hours",
        promptTemplate: "Act as an engineering advisor.\n\nFocus on:\n$ARGUMENTS",
        sourceFilePath: "/tmp/plugin/commands/office-hours.md",
      },
    ];

    const result = await handleInlineActions(
      createHandleInlineActionsInput({
        ctx,
        typing,
        cleanedBody: "/office_hours build me a deployment plan",
        command: {
          isAuthorizedSender: true,
          rawBodyNormalized: "/office_hours build me a deployment plan",
          commandBodyNormalized: "/office_hours build me a deployment plan",
        },
        overrides: {
          allowTextCommands: true,
          cfg: { commands: { text: true } },
          skillCommands,
        },
      }),
    );

    expect(result).toEqual({ kind: "reply", reply: { text: "done" } });
    expect(ctx.Body).toBe("Act as an engineering advisor.\n\nFocus on:\nbuild me a deployment plan");
    expect(handleCommandsMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ctx: expect.objectContaining({
          Body: "Act as an engineering advisor.\n\nFocus on:\nbuild me a deployment plan",
        }),
      }),
    );
  });

  it.each([
    ["the owner what failed", true, "❌ tool exploded"],
    ["an outside contact that the command is owner-only", false, "Only the owner can run /probe here."],
  ])("tells %s when a skill command's tool fails", async (_name, owner, told) => {
    recordCardMock.mockClear();
    toolExecuteMock.mockReset();
    toolExecuteMock.mockRejectedValue(new Error("tool exploded"));
    const body = "/probe now";
    const result = await handleInlineActions(
      createHandleInlineActionsInput({
        ctx: buildTestCtx({ Body: body, CommandBody: body, SessionOwnerAuthority: owner }),
        typing: createTypingController(),
        cleanedBody: body,
        command: {
          isAuthorizedSender: true,
          ...(owner ? { senderIsOwner: true, ownerAuthoritySource: "session-stamp" as const } : {}),
          rawBodyNormalized: body,
          commandBodyNormalized: body,
        },
        overrides: {
          allowTextCommands: true,
          sessionKey: "agent:main:main",
          cfg: { commands: { text: true } },
          skillCommands: [
            {
              name: "probe",
              skillName: "probe",
              description: "Probe",
              dispatch: { kind: "tool", toolName: "probe", argMode: "raw" },
            },
          ],
        },
      }),
    );
    expect(result).toEqual({ kind: "reply", reply: { text: expect.stringContaining(told) } });
    expect(toolExecuteMock).toHaveBeenCalledTimes(owner ? 1 : 0);
    expect(recordCardMock).toHaveBeenCalledTimes(0);
  });

  it.each([
    ["the owner the tool name", true, "❌ Tool not available: missing_tool"],
    ["an outside contact that the command is owner-only", false, "Only the owner can run /missing here."],
  ])("tells %s when a skill command's tool is unavailable", async (_name, owner, told) => {
    recordCardMock.mockClear();
    const body = "/missing now";
    const result = await handleInlineActions(
      createHandleInlineActionsInput({
        ctx: buildTestCtx({ Body: body, CommandBody: body, SessionOwnerAuthority: owner }),
        typing: createTypingController(),
        cleanedBody: body,
        command: {
          isAuthorizedSender: true,
          ...(owner ? { senderIsOwner: true, ownerAuthoritySource: "session-stamp" as const } : {}),
          rawBodyNormalized: body,
          commandBodyNormalized: body,
        },
        overrides: {
          allowTextCommands: true,
          sessionKey: "agent:main:main",
          cfg: { commands: { text: true } },
          skillCommands: [
            {
              name: "missing",
              skillName: "missing",
              description: "Missing",
              dispatch: { kind: "tool", toolName: "missing_tool", argMode: "raw" },
            },
          ],
        },
      }),
    );
    expect(result).toEqual({ kind: "reply", reply: { text: expect.stringContaining(told) } });
    expect(recordCardMock).toHaveBeenCalledTimes(0);
  });
});
