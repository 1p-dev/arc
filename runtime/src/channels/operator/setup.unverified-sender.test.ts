/**
 * A sender the channel could not verify answers nothing: an email forged in
 * the operator's name must not settle their open questions or approvals. Its
 * message still goes on to its conversation and to flows.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const answerExecApprovalChoice = vi.hoisted(() => vi.fn(async () => false));
const onInbound = vi.hoisted(() => vi.fn(async () => ({ matched: false })));
const emitProviderEvent = vi.hoisted(() => vi.fn(async () => ({ ok: true })));

vi.mock("../../infra/exec-approval-chat.js", () => ({
  answerExecApprovalChoice,
  EXEC_APPROVAL_CHOICE_PREFIX: "player-one-exec-approval:",
}));
vi.mock("./adapters/conversation.js", () => ({
  createConversationReplyAdapter: () => ({ enabled: () => true, onInbound }),
}));
vi.mock("../../plugins/interactive.js", () => ({
  registerCoreButtonPressHandler: vi.fn(),
  registerCoreInteractiveHandler: vi.fn(),
}));
vi.mock("../../flowdown/runtime/provider-events.js", () => ({ emitProviderEvent }));
vi.mock("../flow-conversation-locks.js", () => ({ isConversationLocked: () => null }));
vi.mock("./store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./store.js")>()),
  readOperatorChannelConfig: () => ({}),
}));
vi.mock("./registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./registry.js")>();
  return {
    ...actual,
    getOperatorChannelAdapter: () => undefined,
    registerOperatorChannelAdapter: vi.fn(),
    setOperatorConfigReader: vi.fn(),
    setOperatorOutboundSender: vi.fn(),
  };
});

const { setupOperatorChannel } = await import("./setup.js");

type Handler = (event: Record<string, unknown>, ctx?: Record<string, unknown>) => Promise<{ handled: boolean }>;

function install(): Handler {
  const handlers = new Map<string, Handler>();
  const api = {
    id: "operator-channel",
    name: "operator-channel",
    source: "test",
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    on: (name: string, handler: Handler) => handlers.set(name, handler),
  };
  setupOperatorChannel(api as never);
  const claim = handlers.get("inbound_claim");
  if (!claim) {
    throw new Error("inbound_claim was not registered");
  }
  return claim;
}

const reply = (extra: Record<string, unknown> = {}) => ({
  channel: "email",
  accountId: "assistant",
  conversationId: "owner@example.com",
  senderId: "owner@example.com",
  messageId: `m-${Math.random()}`,
  content: "Yes, approve it.",
  isGroup: false,
  ...extra,
});

describe("operator channel: a sender the channel could not verify", () => {
  beforeEach(() => {
    answerExecApprovalChoice.mockClear();
    onInbound.mockClear();
    emitProviderEvent.mockClear();
  });

  it("never matches email against exec approvals even when verified, while verified non-email channels still match", async () => {
    const claim = install();
    await expect(claim(reply())).resolves.toEqual({ handled: false });
    expect(answerExecApprovalChoice).not.toHaveBeenCalled();
    expect(onInbound).toHaveBeenCalledTimes(1);

    // Control: a verified non-email channel (telegram) still checks exec approvals.
    await expect(
      claim(reply({ channel: "telegram", conversationId: "12345", senderId: "12345" })),
    ).resolves.toEqual({ handled: false });
    expect(answerExecApprovalChoice).toHaveBeenCalledTimes(1);
    expect(onInbound).toHaveBeenCalledTimes(2);
  });

  it("answers nothing when unverified, and its message still goes on", async () => {
    const claim = install();
    await expect(claim(reply({ senderIdentityUnverified: true }))).resolves.toEqual({ handled: false });
    expect(answerExecApprovalChoice).not.toHaveBeenCalled();
    expect(onInbound).not.toHaveBeenCalled();
    // A choice button value is not taken as an answer either.
    await expect(claim(reply({ senderIdentityUnverified: true, content: "opr:req-1:0" }))).resolves.toEqual({
      handled: false,
    });
    expect(onInbound).not.toHaveBeenCalled();
  });

  it("tells flows the sender is unverified, and only then", async () => {
    const claim = install();
    type Emitted = { payload: { message: Record<string, unknown> } };
    const emitted = () => (emitProviderEvent.mock.calls.at(-1) as unknown as [Emitted] | undefined)?.[0];
    await claim(reply());
    expect(emitted()?.payload.message).not.toHaveProperty("senderIdentityUnverified");
    await claim(reply({ senderIdentityUnverified: true }));
    expect(emitted()?.payload.message).toMatchObject({ senderIdentityUnverified: true, senderId: "owner@example.com" });
  });
});
