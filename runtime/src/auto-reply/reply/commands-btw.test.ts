import { describe, expect, it, vi, beforeEach } from "vitest";
import { CONTACT_FAILURE_TEXT } from "../../canon/contact-failure.js";
import type { PlayerOneConfig } from "../../config/config.js";
import type { MsgContext } from "../templating.js";
import { buildCommandTestParams } from "./commands.test-harness.js";
import { createMockTypingController } from "./test-helpers.js";

const runBtwSideQuestionMock = vi.fn();
const recordCardMock = vi.hoisted(() => vi.fn(async (_params: Record<string, unknown>) => ({ ok: true })));
vi.mock("../../gateway/chat-request-failure.js", () => ({ persistChatRequestFailureInSessionLane: recordCardMock }));

vi.mock("../../agents/btw.js", () => ({
  runBtwSideQuestion: (...args: unknown[]) => runBtwSideQuestionMock(...args),
}));

const { handleBtwCommand } = await import("./commands-btw.js");

function buildParams(commandBody: string, ctx?: Partial<MsgContext>) {
  const cfg = {
    commands: { text: true },
    channels: { whatsapp: { allowFrom: ["*"] } },
  } as PlayerOneConfig;
  return buildCommandTestParams(commandBody, cfg, ctx, { workspaceDir: "/tmp/workspace" });
}

describe("handleBtwCommand", () => {
  beforeEach(() => {
    runBtwSideQuestionMock.mockReset();
  });

  it("returns usage when the side question is missing", async () => {
    const result = await handleBtwCommand(buildParams("/btw"), true);

    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "Usage: /btw <side question>" },
    });
  });

  it("ignores /btw when text commands are disabled", async () => {
    const result = await handleBtwCommand(buildParams("/btw what changed?"), false);

    expect(result).toBeNull();
    expect(runBtwSideQuestionMock).not.toHaveBeenCalled();
  });

  it("ignores /btw from unauthorized senders", async () => {
    const params = buildParams("/btw what changed?");
    params.command.isAuthorizedSender = false;

    const result = await handleBtwCommand(params, true);

    expect(result).toEqual({ shouldContinue: false });
    expect(runBtwSideQuestionMock).not.toHaveBeenCalled();
  });

  it("requires an active session context", async () => {
    const params = buildParams("/btw what changed?");
    params.sessionEntry = undefined;

    const result = await handleBtwCommand(params, true);

    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "⚠️ /btw requires an active session with existing context." },
    });
  });

  it("still delegates while the session is actively running", async () => {
    const params = buildParams("/btw what changed?");
    params.agentDir = "/tmp/agent";
    params.sessionEntry = {
      sessionId: "session-1",
      updatedAt: Date.now(),
    };
    runBtwSideQuestionMock.mockResolvedValue({ text: "snapshot answer" });

    const result = await handleBtwCommand(params, true);

    expect(runBtwSideQuestionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        question: "what changed?",
        sessionEntry: params.sessionEntry,
        resolvedThinkLevel: "off",
        resolvedReasoningLevel: "off",
      }),
    );
    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "snapshot answer", btw: { question: "what changed?" } },
    });
  });

  it("starts the typing keepalive while the side question runs", async () => {
    const params = buildParams("/btw what changed?");
    const typing = createMockTypingController();
    params.typing = typing;
    params.agentDir = "/tmp/agent";
    params.sessionEntry = {
      sessionId: "session-1",
      updatedAt: Date.now(),
    };
    runBtwSideQuestionMock.mockResolvedValue({ text: "snapshot answer" });

    await handleBtwCommand(params, true);

    expect(typing.startTypingLoop).toHaveBeenCalledTimes(1);
  });

  it("shows a question that wasn't sent as the runner words it", async () => {
    const params = buildParams("/btw what changed?");
    params.agentDir = "/tmp/agent";
    params.sessionEntry = { sessionId: "session-1", updatedAt: Date.now() };
    runBtwSideQuestionMock.mockResolvedValue({ text: "⚠️ /btw was not sent: why.", isError: true });

    expect(await handleBtwCommand(params, true)).toEqual({
      shouldContinue: false,
      reply: { text: "⚠️ /btw was not sent: why.", isError: true, btw: { question: "what changed?" } },
    });
  });

  it.each([
    ["the owner what failed", { SessionOwnerAuthority: true }, "⚠️ /btw failed: model exploded", 0],
    ["an outside contact one fixed sentence, and the owner's card the reason", {}, CONTACT_FAILURE_TEXT, 1],
  ])("tells %s", async (_name, ctx, told, cards) => {
    recordCardMock.mockClear();
    const params = buildParams("/btw what changed?", ctx);
    params.agentDir = "/tmp/agent";
    params.sessionEntry = { sessionId: "session-1", updatedAt: Date.now() };
    runBtwSideQuestionMock.mockRejectedValue(new Error("model exploded"));

    expect((await handleBtwCommand(params, true))?.reply).toMatchObject({ text: told, isError: true });
    expect(recordCardMock.mock.calls.map(([card]) => card)).toEqual(
      Array.from({ length: cards }, () =>
        expect.objectContaining({ sessionKey: "agent:main:main", cardOnly: true, rawError: "model exploded" }),
      ),
    );
  });

  it("delegates to the side-question runner", async () => {
    const params = buildParams("/btw what changed?");
    params.agentDir = "/tmp/agent";
    params.sessionEntry = {
      sessionId: "session-1",
      updatedAt: Date.now(),
    };
    runBtwSideQuestionMock.mockResolvedValue({ text: "nothing important" });

    const result = await handleBtwCommand(params, true);

    expect(runBtwSideQuestionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        question: "what changed?",
        agentDir: "/tmp/agent",
        sessionEntry: params.sessionEntry,
        resolvedThinkLevel: "off",
        resolvedReasoningLevel: "off",
      }),
    );
    expect(result).toEqual({
      shouldContinue: false,
      reply: { text: "nothing important", btw: { question: "what changed?" } },
    });
  });

  it("forwards senderIsOwner and telephonyTurn to runBtwSideQuestion", async () => {
    const params = buildParams("/btw status?", { Provider: "telephony" });
    params.agentDir = "/tmp/agent";
    params.command.senderIsOwner = false;
    params.sessionEntry = { sessionId: "session-1", updatedAt: Date.now() };
    runBtwSideQuestionMock.mockResolvedValue({ text: "ok" });

    await handleBtwCommand(params, true);

    expect(runBtwSideQuestionMock).toHaveBeenCalledWith(
      expect.objectContaining({
        senderIsOwner: false,
        telephonyTurn: true,
      }),
    );
  });
});
