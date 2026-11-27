import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MAIN_AGENT_NAME } from "../canon/default-names.js";
import { PRODUCT_NAME } from "../canon/product-name.js";
import type { PlayerOneConfig } from "../config/types.player-one.js";
import {
  __testing,
  answerExecApprovalChoice,
  configureExecApprovalChat,
  EXEC_APPROVAL_CHAT_MARKS,
  EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE,
  execApprovalChatWouldPresent,
  isExecApprovalInChat,
  parseExecApprovalChoiceValue,
  presentExecApprovalInChat,
  settleExecApprovalInChat,
  type ExecApprovalChatHost,
} from "./exec-approval-chat.js";
import { renderExecApprovalCommandText } from "./exec-approval-command-display.js";
import type { ExecApprovalRequest, ExecApprovalRequestPayload } from "./exec-approvals.js";

// The operator decided on 2026-09-27: an approval raised by their own turn on
// Telegram is asked in that chat, with Once, Always and No, by default.

const OWNER = "5550001";
const STRANGER = "5550999";
const APPROVAL_ID = "3f9c2a1e-0b7d-4c55-9a1f-2d6e8b4c7a10";

function request(overrides: Partial<ExecApprovalRequestPayload> = {}, id = APPROVAL_ID): ExecApprovalRequest {
  return {
    id,
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 30 * 60_000,
    request: {
      // As the record stores it: rendered once, with its `[#hash]` reference.
      command: renderExecApprovalCommandText("rsync -a src/ backup/"),
      host: "gateway",
      security: "allowlist",
      agentId: "main",
      programs: ["rsync"],
      turnSourceChannel: "telegram",
      turnSourceTo: OWNER,
      turnSourceAccountId: "default",
      turnSourceOwner: true,
      ...overrides,
    },
  };
}

function makeHost(cfg: PlayerOneConfig = {} as PlayerOneConfig, options: { buttons?: boolean } = {}) {
  const host = {
    getConfig: vi.fn(() => cfg),
    channelHasButtons: vi.fn(() => options.buttons !== false),
    deliver: vi.fn(async (_params: Parameters<ExecApprovalChatHost["deliver"]>[0]) => [
      { conversationId: OWNER, messageId: "701" },
    ]),
    editMessage: vi.fn(async () => true),
    resolve: vi.fn(async () => undefined),
    isOperatorSender: vi.fn(({ senderId }: { senderId: string }) => senderId === OWNER),
    warn: vi.fn(),
  } satisfies ExecApprovalChatHost;
  configureExecApprovalChat(host);
  return host;
}

type Sent = {
  channel: string;
  to: string;
  accountId?: string;
  threadId?: number;
  text: string;
  interactive: { blocks: Array<{ buttons: Array<{ label: string; value: string }> }> };
};

/** What the host was asked to send first; fails the test when nothing was. */
function firstSend(host: ReturnType<typeof makeHost>): Sent {
  const call = host.deliver.mock.calls[0];
  if (!call) {
    throw new Error("nothing was sent");
  }
  return call[0] as unknown as Sent;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(() => {
  __testing.reset();
});
afterEach(() => {
  __testing.reset();
  vi.useRealTimers();
});

describe("the question in the operator's own chat", () => {
  it("goes into the chat the owner's turn came from, with Once, Always and No, by default", async () => {
    const host = makeHost();

    expect(presentExecApprovalInChat(request({ turnSourceThreadId: 42 }))).toBe(true);
    await flush();

    expect(host.deliver).toHaveBeenCalledTimes(1);
    const sent = firstSend(host);
    expect(sent).toMatchObject({ channel: "telegram", to: OWNER, accountId: "default", threadId: 42 });
    // The layout the operator saw on mai: the question, then the command in a
    // code block, with no `[#hash]` reference (the buttons carry the id).
    // The main agent nobody has named yet goes by its default name.
    expect(sent.text).toBe(`🔒 Can ${DEFAULT_MAIN_AGENT_NAME} use rsync?\n\n\`\`\`\nrsync -a src/ backup/\n\`\`\``);
    expect(sent.interactive.blocks[0]?.buttons.map((button) => [button.label, button.value])).toEqual([
      ["Once", `exa:allow-once:${APPROVAL_ID}`],
      ["Always", `exa:allow-always:${APPROVAL_ID}`],
      ["No", `exa:deny:${APPROVAL_ID}`],
    ]);
    expect(isExecApprovalInChat(APPROVAL_ID)).toBe(true);
  });

  it("offers no Always where it would not be kept", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request({ alwaysAllowPersists: false, command: "python3 -c 1" }));
    await flush();
    const sent = firstSend(host);
    expect(sent.interactive.blocks[0]?.buttons.map((button) => button.label)).toEqual(["Once", "No"]);
  });

  // A take-on card (agents/tools/policy/take-on-card.ts) asks the web card's
  // question about the work, with Once and No and no Always note.
  it("asks a take-on card about the work, with Once and No only", async () => {
    const host = makeHost();
    presentExecApprovalInChat(
      request({ openCommand: true, alwaysAllowPersists: false, programs: undefined, command: "Take on Ada's message" }),
    );
    await flush();
    const sent = firstSend(host);
    expect(sent.text.startsWith(`🔒 Can ${DEFAULT_MAIN_AGENT_NAME} take on this work?\n\n`)).toBe(true);
    expect(sent.text).not.toContain("Always");
    expect(sent.interactive.blocks[0]?.buttons.map((button) => button.label)).toEqual(["Once", "No"]);
  });

  it("offers Always on a confirmed recursive forced delete, saying what it keeps", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request({ recursiveForceDelete: true, programs: ["rm"], command: "rm -rf build" }));
    await flush();
    const sent = firstSend(host);
    expect(sent.interactive.blocks[0]?.buttons.map((button) => button.label)).toEqual([
      "Once",
      "Always allow rm",
      "No",
    ]);
    expect(sent.text).toContain(
      `Always lets ${DEFAULT_MAIN_AGENT_NAME} run rm in any form from now on without asking you.`,
    );
    expect(sent.text).toContain(`still needs ${DEFAULT_MAIN_AGENT_NAME}'s own confirmation`);
  });

  it("never gives buttons to a sender who is not the operator", () => {
    const host = makeHost();
    expect(presentExecApprovalInChat(request({ turnSourceOwner: undefined }))).toBe(false);
    expect(host.deliver).not.toHaveBeenCalled();
    expect(execApprovalChatWouldPresent({ channel: "telegram", accountId: "default", senderIsOwner: false })).toBe(
      false,
    );
  });

  it("stays out of a channel that shows no buttons, and out of the web chat", () => {
    const host = makeHost({} as PlayerOneConfig, { buttons: false });
    expect(presentExecApprovalInChat(request())).toBe(false);
    makeHost();
    expect(presentExecApprovalInChat(request({ turnSourceChannel: "webchat" }, "web-1"))).toBe(false);
    expect(host.deliver).not.toHaveBeenCalled();
  });

  it("is turned off by an explicit execApprovals.enabled false, for the channel or the account", () => {
    for (const cfg of [
      { channels: { telegram: { execApprovals: { enabled: false } } } },
      { channels: { telegram: { accounts: { default: { execApprovals: { enabled: false } } } } } },
    ]) {
      __testing.reset();
      const host = makeHost(cfg as unknown as PlayerOneConfig);
      expect(presentExecApprovalInChat(request())).toBe(false);
      expect(host.deliver).not.toHaveBeenCalled();
    }
  });

  it("leaves an explicitly enabled channel to its own approval client", () => {
    const host = makeHost({
      channels: { telegram: { execApprovals: { enabled: true, approvers: [OWNER] } } },
    } as unknown as PlayerOneConfig);
    expect(presentExecApprovalInChat(request())).toBe(false);
    expect(host.deliver).not.toHaveBeenCalled();
  });
});

describe("a pressed button", () => {
  it("answers as the web card does when the operator pressed it", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request());
    await flush();

    const claimed = await answerExecApprovalChoice({
      content: `exa:allow-always:${APPROVAL_ID}`,
      channel: "telegram",
      accountId: "default",
      senderId: OWNER,
      isGroup: false,
    });

    expect(claimed).toBe(true);
    expect(host.resolve).toHaveBeenCalledWith({
      approvalId: APPROVAL_ID,
      decision: "allow-always",
      resolvedBy: "telegram",
    });
  });

  it("is claimed but not taken from anyone else, in a group or a DM", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request({ turnSourceTo: "-100200300" }));
    await flush();

    for (const isGroup of [true, false]) {
      expect(
        await answerExecApprovalChoice({
          content: `exa:allow-once:${APPROVAL_ID}`,
          channel: "telegram",
          accountId: "default",
          senderId: STRANGER,
          isGroup,
        }),
      ).toBe(true);
    }
    expect(host.resolve).not.toHaveBeenCalled();
  });

  it("is not taken for a question this chat was never asked, or on another channel", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request());
    await flush();

    expect(
      await answerExecApprovalChoice({
        content: "exa:allow-once:someone-elses-approval",
        channel: "telegram",
        senderId: OWNER,
        isGroup: false,
      }),
    ).toBe(true);
    expect(
      await answerExecApprovalChoice({
        content: `exa:allow-once:${APPROVAL_ID}`,
        channel: "discord",
        senderId: OWNER,
        isGroup: false,
      }),
    ).toBe(true);
    expect(host.resolve).not.toHaveBeenCalled();
  });

  it("leaves every other message alone", async () => {
    makeHost();
    for (const content of ["hello", "/approve abc once", "opr:op_1:0", undefined]) {
      expect(await answerExecApprovalChoice({ content, channel: "telegram", senderId: OWNER, isGroup: false })).toBe(
        false,
      );
    }
    expect(parseExecApprovalChoiceValue(`  exa:deny:${APPROVAL_ID} `)).toEqual({
      approvalId: APPROVAL_ID,
      decision: "deny",
    });
  });
});

// mai, 2026-09-27: after a restart the operator pressed a button on a message
// asked by the previous process (11034). Its approval had ended with that
// process, and the press was claimed and nothing more: no answer at all.
describe("a press on a question that is no longer waiting", () => {
  it("is answered in the chat with the expired mark, once, and only for the operator", async () => {
    const host = makeHost();
    const stale = {
      content: "exa:allow-once:032778e1-a9b3-4b37-a3be-2575553f4dc7",
      channel: "telegram",
      accountId: "default",
      conversationId: OWNER,
      isGroup: false,
    };

    expect(await answerExecApprovalChoice({ ...stale, senderId: STRANGER })).toBe(true);
    await flush();
    expect(host.deliver).not.toHaveBeenCalled();

    expect(await answerExecApprovalChoice({ ...stale, senderId: OWNER })).toBe(true);
    expect(await answerExecApprovalChoice({ ...stale, senderId: OWNER })).toBe(true);
    await flush();

    expect(host.resolve).not.toHaveBeenCalled();
    expect(host.deliver).toHaveBeenCalledTimes(1);
    expect(host.deliver).toHaveBeenCalledWith({
      channel: "telegram",
      to: OWNER,
      accountId: "default",
      text: EXEC_APPROVAL_CHAT_MARKS.expired,
    });
  });

  it("is answered by the press itself where the channel can, with nothing sent to the chat", async () => {
    const host = makeHost();
    const notices: string[] = [];
    const stale = {
      content: "exa:allow-once:032778e1-a9b3-4b37-a3be-2575553f4dc7",
      channel: "telegram",
      accountId: "default",
      conversationId: OWNER,
      isGroup: false,
      answerPress: async (notice: string) => {
        notices.push(notice);
      },
    };

    expect(await answerExecApprovalChoice({ ...stale, senderId: STRANGER })).toBe(true);
    expect(await answerExecApprovalChoice({ ...stale, senderId: OWNER })).toBe(true);
    await flush();

    // Only the operator is told, and each press gets its own notice.
    expect(notices).toEqual([EXEC_APPROVAL_CHAT_MARKS.expired]);
    expect(await answerExecApprovalChoice({ ...stale, senderId: OWNER })).toBe(true);
    expect(notices).toEqual([EXEC_APPROVAL_CHAT_MARKS.expired, EXEC_APPROVAL_CHAT_MARKS.expired]);
    expect(host.resolve).not.toHaveBeenCalled();
    expect(host.deliver).not.toHaveBeenCalled();
  });

  it("is answered the same way for a question already settled here", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request());
    await flush();
    settleExecApprovalInChat(APPROVAL_ID, "allow-once");

    await answerExecApprovalChoice({
      content: `exa:deny:${APPROVAL_ID}`,
      channel: "telegram",
      accountId: "default",
      senderId: OWNER,
      conversationId: OWNER,
      isGroup: false,
    });
    await flush();

    expect(host.resolve).not.toHaveBeenCalled();
    expect(host.deliver).toHaveBeenLastCalledWith(expect.objectContaining({ text: "⌛" }));
  });
});

describe("settling the question's message", () => {
  it("edits it however it was answered: the question stays, the buttons go, a mark says how", async () => {
    const host = makeHost();
    presentExecApprovalInChat(request());
    await flush();
    const question = firstSend(host).text;

    settleExecApprovalInChat(APPROVAL_ID, "allow-once");
    await flush();

    expect(host.editMessage).toHaveBeenCalledWith({
      channel: "telegram",
      accountId: "default",
      conversationId: OWNER,
      messageId: "701",
      text: `${question}\n\n${EXEC_APPROVAL_CHAT_MARKS["allow-once"]}`,
    });
    expect(isExecApprovalInChat(APPROVAL_ID)).toBe(false);

    settleExecApprovalInChat(APPROVAL_ID, "deny");
    await flush();
    expect(host.editMessage).toHaveBeenCalledTimes(1);
  });

  it("marks a question nobody answered in time", async () => {
    vi.useFakeTimers();
    const host = makeHost();
    presentExecApprovalInChat({ ...request(), expiresAtMs: Date.now() + 1_000 });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(host.editMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: expect.stringMatching(new RegExp(`${EXEC_APPROVAL_CHAT_MARKS.expired}$`)) }),
    );
  });

  it("still edits a message that was sent after the question was answered", async () => {
    let finishSend: (value: Array<{ conversationId: string; messageId: string }>) => void = () => {};
    const host = makeHost();
    host.deliver.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSend = resolve;
        }),
    );
    presentExecApprovalInChat(request());
    settleExecApprovalInChat(APPROVAL_ID, "deny");
    finishSend([{ conversationId: OWNER, messageId: "702" }]);
    await flush();

    expect(host.editMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: "702", text: expect.stringMatching(/⛔$/) }),
    );
  });
});

describe("what the chat reads besides the question", () => {
  // The operator's rule (2026-09-16): the runtime puts no words of its own on
  // a channel. Arc is the product's name, the same in every language.
  it("has no words: the marks, and the line for a chat that gets no buttons", () => {
    for (const mark of Object.values(EXEC_APPROVAL_CHAT_MARKS)) {
      expect(mark).not.toMatch(/[A-Za-z]/);
    }
    expect(EXEC_APPROVAL_WAITING_IN_PLAYER_ONE_LINE.replace(PRODUCT_NAME, "")).not.toMatch(/[A-Za-z]/);
  });
});
