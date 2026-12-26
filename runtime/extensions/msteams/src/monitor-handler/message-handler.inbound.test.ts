import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig, PluginRuntime, RuntimeEnv } from "../../runtime-api.js";
import { dispatchReplyFromConfigWithSettledDispatcher } from "../../runtime-api.js";
import type { MSTeamsMessageHandlerDeps } from "../monitor-handler.js";
import { setMSTeamsRuntime } from "../runtime.js";
import { createMSTeamsMessageHandler } from "./message-handler.js";

// What an allowed Teams message becomes on its way to the agent. The harness is
// the authz test's (`createDeps` + `setMSTeamsRuntime`), taken one step further:
// the reply dispatch is captured instead of run.

const dispatched = vi.hoisted(() => ({ calls: [] as Array<{ ctxPayload: Record<string, unknown> }> }));

vi.mock("../../runtime-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime-api.js")>()),
  resolveInboundSessionEnvelopeContext: () => ({
    storePath: "/tmp/msteams-test-sessions.json",
    envelopeOptions: {},
    previousTimestamp: undefined,
  }),
  dispatchReplyFromConfigWithSettledDispatcher: vi.fn(async (params: { ctxPayload: Record<string, unknown> }) => {
    dispatched.calls.push({ ctxPayload: params.ctxPayload });
    return { queuedFinal: false, counts: { final: 0, block: 0, tool: 0 } };
  }),
}));

const inboundMedia = vi.hoisted(() => ({
  result: { media: [], notReceived: [] } as {
    media: Array<{ path: string; contentType?: string; placeholder: string }>;
    notReceived: Array<{ fileName?: string; reason: "too-large" | "unavailable"; limitBytes?: number }>;
  },
}));

vi.mock("./inbound-media.js", () => ({
  resolveMSTeamsInboundMedia: vi.fn(async () => inboundMedia.result),
}));

const replyDispatcher = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));

vi.mock("../reply-dispatcher.js", () => ({
  createMSTeamsReplyDispatcher: vi.fn(
    (params: Record<string, unknown>) => (
      replyDispatcher.calls.push(params),
      {
        dispatcher: {},
        replyOptions: {},
        markDispatchIdle: vi.fn(),
      }
    ),
  ),
}));

function createDeps(cfg: PlayerOneConfig) {
  const enqueueSystemEvent = vi.fn();
  setMSTeamsRuntime({
    logging: { shouldLogVerbose: () => false },
    system: { enqueueSystemEvent },
    channel: {
      debounce: {
        resolveInboundDebounceMs: () => 0,
        createInboundDebouncer: <T>(params: {
          onFlush: (entries: T[]) => Promise<void>;
        }): { enqueue: (entry: T) => Promise<void> } => ({
          enqueue: async (entry: T) => {
            await params.onFlush([entry]);
          },
        }),
      },
      pairing: {
        readAllowFromStore: vi.fn(async () => []),
        upsertPairingRequest: vi.fn(async () => null),
      },
      text: { hasControlCommand: () => false },
      routing: {
        resolveAgentRoute: vi.fn(() => ({
          agentId: "main",
          accountId: "default",
          sessionKey: "agent:main:msteams:direct:sender-aad",
        })),
      },
      reply: {
        formatAgentEnvelope: vi.fn((params: { body: string }) => params.body),
        finalizeInboundContext: vi.fn((ctx: Record<string, unknown>) => ctx),
      },
      session: { recordInboundSession: vi.fn(async () => undefined) },
    },
  } as unknown as PluginRuntime);

  const deps: MSTeamsMessageHandlerDeps = {
    cfg,
    runtime: { error: vi.fn() } as unknown as RuntimeEnv,
    appId: "test-app",
    adapter: {} as MSTeamsMessageHandlerDeps["adapter"],
    tokenProvider: { getAccessToken: vi.fn(async () => "token") },
    textLimit: 4000,
    mediaMaxBytes: 1024 * 1024,
    conversationStore: {
      upsert: vi.fn(async () => undefined),
    } as unknown as MSTeamsMessageHandlerDeps["conversationStore"],
    pollStore: { recordVote: vi.fn(async () => null) } as unknown as MSTeamsMessageHandlerDeps["pollStore"],
    log: { info: vi.fn(), debug: vi.fn(), error: vi.fn() } as unknown as MSTeamsMessageHandlerDeps["log"],
  };
  return { deps, enqueueSystemEvent };
}

function dmActivity(text: string, extra: Record<string, unknown> = {}) {
  return {
    activity: {
      id: "msg-1",
      type: "message",
      text,
      from: { id: "sender-id", aadObjectId: "sender-aad", name: "Alice" },
      recipient: { id: "bot-id", name: "Bot" },
      conversation: { id: "a:personal-chat", conversationType: "personal" },
      channelData: {},
      attachments: [],
      ...extra,
    },
    sendActivity: vi.fn(async () => undefined),
  };
}

const OPEN_DMS = { channels: { msteams: { dmPolicy: "open", allowFrom: ["*"] } } } as PlayerOneConfig;

describe("an allowed Teams message on its way to the agent", () => {
  beforeEach(() => {
    dispatched.calls.length = 0;
    replyDispatcher.calls.length = 0;
    inboundMedia.result = { media: [], notReceived: [] };
  });

  it("answers with one fixed sentence when the message could not be handled", async () => {
    vi.mocked(dispatchReplyFromConfigWithSettledDispatcher).mockRejectedValueOnce(new Error("boom"));
    const { deps } = createDeps(OPEN_DMS);
    const context = dmActivity("hello");
    await createMSTeamsMessageHandler(deps)(context as never);
    expect(context.sendActivity).toHaveBeenCalledExactlyOnceWith(
      "Sorry, I can't answer right now. Please try again later.",
    );
  });

  it("queues no system event of its own: the turn carries the message once, as the sender's", async () => {
    const { deps, enqueueSystemEvent } = createDeps(OPEN_DMS);
    const handler = createMSTeamsMessageHandler(deps);

    await handler(dmActivity("what is on my calendar") as unknown as Parameters<typeof handler>[0]);

    // Control: the message did reach the agent, so the absence below means something.
    expect(dispatched.calls).toHaveLength(1);
    expect(dispatched.calls[0]?.ctxPayload.RawBody).toBe("what is on my calendar");
    expect(dispatched.calls[0]?.ctxPayload.SenderName).toBe("Alice");
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("queues none for an unmentioned channel message either; it waits in the pending history", async () => {
    const { deps, enqueueSystemEvent } = createDeps({
      channels: {
        msteams: {
          groupPolicy: "open",
          requireMention: true,
        },
      },
    } as PlayerOneConfig);
    const handler = createMSTeamsMessageHandler(deps);

    await handler(
      dmActivity("lunch at noon?", {
        conversation: { id: "19:room@thread.tacv2", conversationType: "channel" },
        channelData: { team: { id: "team-1" }, channel: { id: "19:room@thread.tacv2" } },
      }) as unknown as Parameters<typeof handler>[0],
    );

    expect(dispatched.calls).toHaveLength(0);
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });

  it("names a file that did not arrive for the model, and does not pass its placeholder off as the sender's words", async () => {
    const { deps } = createDeps(OPEN_DMS);
    const handler = createMSTeamsMessageHandler(deps);
    inboundMedia.result = {
      media: [],
      notReceived: [{ fileName: "huge.pdf", reason: "too-large", limitBytes: 1024 * 1024 }],
    };

    await handler(
      dmActivity("", {
        attachments: [{ contentType: "application/pdf", contentUrl: "https://x/huge.pdf", name: "huge.pdf" }],
      }) as unknown as Parameters<typeof handler>[0],
    );

    expect(dispatched.calls).toHaveLength(1);
    const ctx = dispatched.calls[0]?.ctxPayload ?? {};
    expect(ctx.MediaNotReceived).toEqual([{ fileName: "huge.pdf", reason: "too-large", limitBytes: 1024 * 1024 }]);
    expect(ctx.RawBody).toBe("");
    expect(String(ctx.Body)).not.toContain("<media:");
  });

  it("keeps the placeholder for a file that did arrive, where the shared pipeline replaces it with the file", async () => {
    const { deps } = createDeps(OPEN_DMS);
    const handler = createMSTeamsMessageHandler(deps);
    inboundMedia.result = {
      media: [
        { path: "/media/inbound/report---1.pdf", contentType: "application/pdf", placeholder: "<media:document>" },
      ],
      notReceived: [],
    };

    await handler(
      dmActivity("", {
        attachments: [{ contentType: "application/pdf", contentUrl: "https://x/report.pdf", name: "report.pdf" }],
      }) as unknown as Parameters<typeof handler>[0],
    );

    const ctx = dispatched.calls[0]?.ctxPayload ?? {};
    expect(ctx.RawBody).toBe("<media:document>");
    expect(ctx.MediaNotReceived).toBeUndefined();
    expect(ctx.MediaPath).toBe("/media/inbound/report---1.pdf");
  });

  describe("in a channel", () => {
    const CHANNEL_CFG = { channels: { msteams: { groupPolicy: "open", requireMention: false } } } as PlayerOneConfig;
    const channelActivity = (conversationId: string, id: string) =>
      dmActivity("status?", {
        id,
        conversation: { id: conversationId, conversationType: "channel" },
        channelData: { team: { id: "team-1" }, channel: { id: "19:room@thread.tacv2" } },
      }) as unknown as Parameters<ReturnType<typeof createMSTeamsMessageHandler>>[0];

    it("keeps a reply inside the thread the message was posted in, whatever the reply style, and names its root for the message tool", async () => {
      // No reply style set and no mention required: top-level by default, which governs top-level posts only.
      const { deps } = createDeps(CHANNEL_CFG);
      const handler = createMSTeamsMessageHandler(deps);

      await handler(channelActivity("19:room@thread.tacv2;messageid=1700000000001", "1700000000099"));

      expect(replyDispatcher.calls[0]?.threadRootId).toBe("1700000000001");
      expect(dispatched.calls[0]?.ctxPayload.ReplyToId).toBe("1700000000001");
    });

    it("threads a reply under a top-level post when the reply style is thread, without claiming the post replies to anything", async () => {
      const { deps } = createDeps({
        channels: { msteams: { groupPolicy: "open", requireMention: false, replyStyle: "thread" } },
      } as PlayerOneConfig);
      const handler = createMSTeamsMessageHandler(deps);

      await handler(channelActivity("19:room@thread.tacv2", "1700000000002"));

      expect(replyDispatcher.calls[0]?.threadRootId).toBe("1700000000002");
      expect(dispatched.calls[0]?.ctxPayload.ReplyToId).toBeUndefined();
    });

    it("posts top-level under a top-level post when the reply style is top-level", async () => {
      const { deps } = createDeps(CHANNEL_CFG);
      const handler = createMSTeamsMessageHandler(deps);

      await handler(channelActivity("19:room@thread.tacv2", "1700000000003"));

      expect(replyDispatcher.calls[0]?.threadRootId).toBeUndefined();
    });
  });

  describe("a press on an Adaptive Card button", () => {
    const press = (value: unknown, extra: Record<string, unknown> = {}) =>
      dmActivity("", { value, replyToId: "card-msg-1", ...extra }) as unknown as Parameters<
        ReturnType<typeof createMSTeamsMessageHandler>
      >[0];

    it("goes on as an inbound whose text is the button's value, marked as a press", async () => {
      const { deps } = createDeps(OPEN_DMS);
      const handler = createMSTeamsMessageHandler(deps);

      await handler(press({ playerOneButton: "opr:req-1:0" }));

      expect(dispatched.calls).toHaveLength(1);
      const ctx = dispatched.calls[0]?.ctxPayload ?? {};
      expect(ctx.RawBody).toBe("opr:req-1:0");
      expect(ctx.CommandBody).toBe("opr:req-1:0");
      expect(ctx.PressedMessageId).toBe("card-msg-1");
    });

    it("reaches the agent in a channel that requires a mention, the card being the bot's own", async () => {
      const { deps } = createDeps({
        channels: { msteams: { groupPolicy: "open", requireMention: true } },
      } as PlayerOneConfig);
      const handler = createMSTeamsMessageHandler(deps);

      await handler(
        press(
          { choice: "b" },
          {
            conversation: { id: "19:room@thread.tacv2", conversationType: "channel" },
            channelData: { team: { id: "team-1" }, channel: { id: "19:room@thread.tacv2" } },
          },
        ),
      );

      expect(dispatched.calls).toHaveLength(1);
      expect(dispatched.calls[0]?.ctxPayload.RawBody).toBe('{"choice":"b"}');
    });

    it("leaves a typed message and a poll vote as they were", async () => {
      const { deps } = createDeps(OPEN_DMS);
      const handler = createMSTeamsMessageHandler(deps);

      await handler(dmActivity("hello", { value: { playerOneButton: "opr:req-1:0" } }) as never);
      expect(dispatched.calls[0]?.ctxPayload.RawBody).toBe("hello");
      expect(dispatched.calls[0]?.ctxPayload.PressedMessageId).toBeUndefined();

      await handler(press({ playerOnePollId: "poll-1", choices: "0" }));
      expect(dispatched.calls).toHaveLength(1);
    });
  });
});
