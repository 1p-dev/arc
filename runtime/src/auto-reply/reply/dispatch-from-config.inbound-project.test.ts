import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import type { ReplyDispatcher } from "./reply-dispatcher.js";
import { buildTestCtx } from "./test-ctx.js";

const store = vi.hoisted(() => ({
  setSessionProjectId: vi.fn<(sessionKey: string, projectId: string) => void>(),
  hasSessionProjectAssignment: vi.fn<(sessionKey: string) => boolean>(() => false),
}));
const tryFastAbortFromMessage = vi.hoisted(() => vi.fn(async () => ({ handled: false, aborted: false })));

vi.mock("../../projects/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../projects/store.js")>()),
  setSessionProjectId: (sessionKey: string, projectId: string) => store.setSessionProjectId(sessionKey, projectId),
  hasSessionProjectAssignment: (sessionKey: string) => store.hasSessionProjectAssignment(sessionKey),
}));
vi.mock("./abort.runtime.js", () => ({
  tryFastAbortFromMessage,
  formatAbortReplyText: () => "aborted",
}));

const { dispatchReplyFromConfig } = await import("./dispatch-from-config.js");
const { resetInboundDedupe } = await import("./inbound-dedupe.js");

const PROJECT = "7c1d4f0e-5b2a-4e8f-9d3c-2a1b0c9d8e7f";
const SESSION_KEY = "agent:zz-mail-agent:email:zz-mail:direct:someone@example.com";
const cfg = {
  bindings: [
    {
      type: "route",
      agentId: "zz-mail-agent",
      projectId: PROJECT,
      match: { channel: "email", accountId: "zz-mail" },
    },
  ],
} as unknown as PlayerOneConfig;

function dispatcher(): ReplyDispatcher {
  return {
    sendToolResult: vi.fn(() => true),
    sendBlockReply: vi.fn(() => true),
    sendFinalReply: vi.fn(() => true),
    waitForIdle: vi.fn(async () => {}),
    getQueuedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
    markComplete: vi.fn(),
  };
}

let messageCounter = 0;
function emailCtx(overrides: Record<string, unknown> = {}) {
  messageCounter += 1;
  return buildTestCtx({
    Body: "hello",
    From: "someone@example.com",
    To: "inbox@example.com",
    SessionKey: SESSION_KEY,
    AccountId: "zz-mail",
    Provider: "email",
    Surface: "email",
    OriginatingChannel: "email",
    OriginatingTo: "inbox@example.com",
    MessageSid: `<zz-${messageCounter}@example.com>`,
    ...overrides,
  });
}

async function dispatch(ctx: ReturnType<typeof buildTestCtx>) {
  await dispatchReplyFromConfig({ ctx, cfg, dispatcher: dispatcher(), replyResolver: async () => undefined });
}

/**
 * A chat started by a channel message is filed under the Project its binding
 * names (#435). The stamp lived only in `recordInboundSession`, and several
 * channels never call it: on v0.3.285 an email chat routed by a binding that
 * named a project landed in Default. Every inbound channel message passes
 * `dispatchReplyFromConfig` on its way to the agent, so these tests drive that.
 */
describe("an inbound channel message dispatched without recordInboundSession", () => {
  beforeEach(() => {
    resetInboundDedupe();
    store.setSessionProjectId.mockClear();
    store.hasSessionProjectAssignment.mockReset().mockReturnValue(false);
  });

  it("files the email chat under the Project its binding names", async () => {
    await dispatch(emailCtx());

    expect(store.setSessionProjectId).toHaveBeenCalledWith(SESSION_KEY, PROJECT);
  });

  it("leaves a chat that already has a Project alone", async () => {
    store.hasSessionProjectAssignment.mockReturnValue(true);

    await dispatch(emailCtx());

    expect(store.setSessionProjectId).not.toHaveBeenCalled();
  });

  it("writes nothing when no binding for that account names a Project", async () => {
    await dispatch(emailCtx({ AccountId: "another-account" }));

    expect(store.setSessionProjectId).not.toHaveBeenCalled();
  });

  it("does not file a web chat turn by a channel binding", async () => {
    await dispatch(
      buildTestCtx({
        Body: "hello",
        SessionKey: "agent:zz-mail-agent:main",
        Provider: "webchat",
        Surface: "webchat",
        OriginatingChannel: "email",
        AccountId: "zz-mail",
        MessageSid: "web-1",
      }),
    );

    expect(store.setSessionProjectId).not.toHaveBeenCalled();
  });

  it("still dispatches the turn when filing fails", async () => {
    store.hasSessionProjectAssignment.mockImplementation(() => {
      throw new Error("1p.db locked");
    });
    const replyResolver = vi.fn(async () => undefined);

    await dispatchReplyFromConfig({ ctx: emailCtx(), cfg, dispatcher: dispatcher(), replyResolver });

    expect(replyResolver).toHaveBeenCalledTimes(1);
  });
});
