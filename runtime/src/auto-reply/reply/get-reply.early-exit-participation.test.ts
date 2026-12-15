import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../templating.js";
import { registerGetReplyCommonMocks } from "./get-reply.test-mocks.js";

const mocks = vi.hoisted(() => ({
  resolveReplyDirectives: vi.fn(),
  handleInlineActions: vi.fn(),
  initSessionState: vi.fn(),
  recordOperatorParticipation: vi.fn(async () => null),
}));

registerGetReplyCommonMocks();

vi.mock("../../globals.js", () => ({
  logVerbose: vi.fn(),
}));
vi.mock("../../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: mocks.recordOperatorParticipation,
}));
vi.mock("./get-reply-directives.js", () => ({
  resolveReplyDirectives: mocks.resolveReplyDirectives,
}));
vi.mock("./get-reply-inline-actions.js", () => ({
  handleInlineActions: mocks.handleInlineActions,
}));
vi.mock("./session.js", () => ({
  initSessionState: mocks.initSessionState,
  resolveSessionStateKey: (params: { ctx: MsgContext }) => params.ctx.SessionKey ?? "agent:main:telegram:direct:owner",
}));
vi.mock("./channel-auto.js", () => ({
  askAutoForChannelTurn: vi.fn(async () => undefined),
}));

const { resolveCommandAuthorization } = await import("../command-auth.js");
const { getReplyFromConfig } = await import("./get-reply.js");

function buildCtx(overrides: Partial<MsgContext> = {}): MsgContext {
  return {
    Provider: "telegram",
    Surface: "telegram",
    OriginatingChannel: "telegram",
    ChatType: "direct",
    Body: "/model",
    BodyForAgent: "/model",
    RawBody: "/model",
    CommandBody: "/model",
    CommandAuthorized: true,
    SessionKey: "agent:main:telegram:direct:owner-1",
    From: "telegram:user:owner-1",
    To: "telegram:owner-1",
    ...overrides,
  };
}

describe("getReplyFromConfig early-exit channel operator participation (T-1214)", () => {
  beforeEach(() => {
    vi.mocked(resolveCommandAuthorization).mockReset();
    mocks.resolveReplyDirectives.mockReset();
    mocks.handleInlineActions.mockReset();
    mocks.initSessionState.mockReset();
    mocks.recordOperatorParticipation.mockClear();

    mocks.initSessionState.mockImplementation(async ({ ctx }: { ctx: MsgContext }) => ({
      sessionCtx: ctx,
      sessionEntry: { sessionId: "s-1" },
      previousSessionEntry: undefined,
      sessionStore: {},
      sessionKey: ctx.SessionKey ?? "agent:main:telegram:direct:owner-1",
      sessionId: "s-1",
      isNewSession: false,
      resetTriggered: false,
      systemSent: true,
      abortedLastRun: false,
      storePath: "/tmp/store.json",
      sessionScope: "per-sender",
      groupResolution: undefined,
      isGroup: ctx.ChatType === "group",
      triggerBodyNormalized: ctx.Body ?? "",
      bodyStripped: ctx.Body ?? "",
    }));
  });

  it("records participation when an owner Telegram DM exits early on a directive reply", async () => {
    vi.mocked(resolveCommandAuthorization).mockReturnValue({
      isAuthorizedSender: true,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      ownerList: ["owner-1"],
    });
    mocks.resolveReplyDirectives.mockResolvedValue({ kind: "reply", reply: { text: "Model set." } });

    await getReplyFromConfig(buildCtx(), undefined, {});

    expect(mocks.recordOperatorParticipation).toHaveBeenCalledTimes(1);
    expect(mocks.recordOperatorParticipation).toHaveBeenCalledWith({
      sessionKey: "agent:main:telegram:direct:owner-1",
      agentId: "main",
    });
  });

  it("records participation when an owner Telegram DM exits early on an inline action", async () => {
    vi.mocked(resolveCommandAuthorization).mockReturnValue({
      isAuthorizedSender: true,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      ownerList: ["owner-1"],
    });
    mocks.resolveReplyDirectives.mockResolvedValue({
      kind: "continue",
      result: {
        commandSource: "/status",
        command: {
          isAuthorizedSender: true,
          senderIsOwner: true,
          ownerAuthoritySource: "connection",
          ownerList: ["owner-1"],
        },
        allowTextCommands: true,
        skillCommands: [],
        directives: {},
        cleanedBody: "/status",
        elevatedEnabled: false,
        elevatedAllowed: false,
        elevatedFailures: [],
        defaultActivation: "mention",
        resolvedThinkLevel: undefined,
        resolvedVerboseLevel: undefined,
        resolvedReasoningLevel: "off",
        resolvedElevatedLevel: "off",
        execOverrides: undefined,
        blockStreamingEnabled: false,
        blockReplyChunking: undefined,
        resolvedBlockStreamingBreak: "message_end",
        provider: "openai",
        model: "gpt-4o-mini",
        modelState: { resolveDefaultThinkingLevel: async () => undefined },
        contextTokens: 128_000,
        inlineStatusRequested: true,
        directiveAck: undefined,
        perMessageQueueMode: undefined,
        perMessageQueueOptions: undefined,
      },
    });
    mocks.handleInlineActions.mockResolvedValue({ kind: "reply", reply: { text: "Status ok" } });

    await getReplyFromConfig(buildCtx({ Body: "/status", CommandBody: "/status" }), undefined, {});

    expect(mocks.recordOperatorParticipation).toHaveBeenCalledTimes(1);
    expect(mocks.recordOperatorParticipation).toHaveBeenCalledWith({
      sessionKey: "agent:main:telegram:direct:owner-1",
      agentId: "main",
    });
  });

  it("does NOT record participation for an outside contact, email, or cron-event delivering to Telegram", async () => {
    // Outside contact Telegram DM
    vi.mocked(resolveCommandAuthorization).mockReturnValue({
      isAuthorizedSender: false,
      senderIsOwner: false,
      ownerAuthoritySource: "none",
      ownerList: ["owner-1"],
    });
    mocks.resolveReplyDirectives.mockResolvedValue({ kind: "reply", reply: { text: "Denied" } });
    await getReplyFromConfig(buildCtx({ SessionKey: "agent:main:telegram:direct:stranger-2" }), undefined, {});
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();

    // Cron event delivering to Telegram (Provider: "cron-event", OriginatingChannel: "telegram")
    vi.mocked(resolveCommandAuthorization).mockReturnValue({
      isAuthorizedSender: false,
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      ownerList: ["owner-1"],
    });
    await getReplyFromConfig(
      buildCtx({
        Provider: "cron-event",
        Surface: "cron-event",
        OriginatingChannel: "telegram",
        TrustedRunAuthority: "owner",
      }),
      undefined,
      {},
    );
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();

    // Inbound email (D-1211)
    await getReplyFromConfig(
      buildCtx({
        Provider: "email",
        Surface: "email",
        OriginatingChannel: "email",
        SessionKey: "agent:main:email:thread-1",
      }),
      undefined,
      {},
    );
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();

    // Outside app turn (`SenderIsApp: true`) on directive early exit -> NOT recorded.
    await getReplyFromConfig(buildCtx({ SenderIsApp: true }), undefined, {});
    expect(mocks.recordOperatorParticipation).not.toHaveBeenCalled();
  });
});
