import { describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../../../src/config/config.js";
import { nameAgentsForTests, useAgentCardStoreForTests } from "../../../test/helpers/agent-cards.js";
import { TelegramExecApprovalHandler } from "./exec-approvals-handler.js";

const baseRequest = {
  id: "9f1c7d5d-b1fb-46ef-ac45-662723b65bb7",
  request: {
    command: "npm view diver name version description",
    resolvedPath: "/usr/bin/npm",
    agentId: "main",
    sessionKey: "agent:main:telegram:group:-1003841603622:topic:928",
    turnSourceChannel: "telegram",
    turnSourceTo: "-1003841603622",
    turnSourceThreadId: "928",
    turnSourceAccountId: "default",
  },
  createdAtMs: 1000,
  expiresAtMs: 61_000,
};

function createHandler(cfg: PlayerOneConfig) {
  const sendTyping = vi.fn().mockResolvedValue({ ok: true });
  const sendMessage = vi
    .fn()
    .mockResolvedValueOnce({ messageId: "m1", chatId: "-1003841603622" })
    .mockResolvedValue({ messageId: "m2", chatId: "8460800771" });
  const editReplyMarkup = vi.fn().mockResolvedValue({ ok: true });
  const handler = new TelegramExecApprovalHandler(
    {
      token: "tg-token",
      accountId: "default",
      cfg,
    },
    {
      nowMs: () => 1000,
      sendTyping,
      sendMessage,
      editReplyMarkup,
    },
  );
  return { handler, sendTyping, sendMessage, editReplyMarkup };
}

useAgentCardStoreForTests();

describe("TelegramExecApprovalHandler", () => {
  it("sends approval prompts to the originating telegram topic when target=channel", async () => {
    nameAgentsForTests({ main: "Nova" });
    const cfg = {
      agents: { list: [{ id: "main" }] },
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["8460800771"],
            target: "channel",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, sendTyping, sendMessage } = createHandler(cfg);

    await handler.handleRequested(baseRequest);

    expect(sendTyping).toHaveBeenCalledWith(
      "-1003841603622",
      expect.objectContaining({
        accountId: "default",
        messageThreadId: 928,
      }),
    );
    // The question the web card asks, and Once, Always and No on one row.
    expect(sendMessage).toHaveBeenCalledWith(
      "-1003841603622",
      expect.stringContaining("Can Nova use npm?"),
      expect.objectContaining({
        accountId: "default",
        messageThreadId: 928,
        buttons: [
          [
            { text: "Once", callback_data: "/approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 allow-once" },
            { text: "Always", callback_data: "/approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 allow-always" },
            { text: "No", callback_data: "/approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 deny" },
          ],
        ],
      }),
    );
    expect(sendMessage.mock.calls[0]?.[1]).toContain(
      "Or reply /approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 once, always or no.",
    );
  });

  /**
   * A recursive forced delete is asked about as a delete, and Always is never
   * offered for it: it would switch the protection off for good
   * (private-repo/1p/plans/exec-approvals/sections/01-the-modes.md, section 4).
   */
  // Operator ruling 2026-10-20: a card for an rm -rf the agent has confirmed
  // offers Always like any other command.
  it("asks a recursive forced delete as a delete, with an Always that says what it keeps", async () => {
    nameAgentsForTests({ main: "Nova" });
    const cfg = {
      agents: { list: [{ id: "main" }] },
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["8460800771"],
            target: "channel",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, sendMessage } = createHandler(cfg);

    await handler.handleRequested({
      ...baseRequest,
      request: {
        ...baseRequest.request,
        command: "rm -rf build/",
        programs: ["rm"],
        recursiveForceDelete: true,
        deleteTargets: ["build/"],
        alwaysAllowPersists: true,
      },
    });

    const [, text, options] = sendMessage.mock.calls[0] ?? [];
    expect(text).toContain("Can Nova delete build/?");
    expect(text).toContain("Or reply /approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 once, always or no.");
    expect(text).toContain(
      "Always lets Nova run rm in any form from now on without asking you. A recursive forced delete still needs Nova's own confirmation, and the protected places can never be deleted.",
    );
    expect(options).toEqual(
      expect.objectContaining({
        buttons: [
          [
            { text: "Once", callback_data: "/approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 allow-once" },
            { text: "Always allow rm", callback_data: "/approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 allow-always" },
            { text: "No", callback_data: "/approve 9f1c7d5d-b1fb-46ef-ac45-662723b65bb7 deny" },
          ],
        ],
      }),
    );
  });

  it("falls back to approver DMs when channel routing is unavailable", async () => {
    const cfg = {
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["111", "222"],
            target: "channel",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, sendMessage } = createHandler(cfg);

    await handler.handleRequested({
      ...baseRequest,
      request: {
        ...baseRequest.request,
        turnSourceChannel: "slack",
        turnSourceTo: "U1",
        turnSourceAccountId: null,
        turnSourceThreadId: null,
      },
    });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls.map((call) => call[0])).toEqual(["111", "222"]);
  });

  it("clears buttons from tracked approval messages when resolved", async () => {
    const cfg = {
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["8460800771"],
            target: "both",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, editReplyMarkup } = createHandler(cfg);

    await handler.handleRequested(baseRequest);
    await handler.handleResolved({
      id: baseRequest.id,
      decision: "allow-once",
      resolvedBy: "telegram:8460800771",
      ts: 2000,
    });

    expect(editReplyMarkup).toHaveBeenCalled();
    expect(editReplyMarkup).toHaveBeenCalledWith(
      "-1003841603622",
      "m1",
      [],
      expect.objectContaining({
        accountId: "default",
      }),
    );
  });

  it("sends operatorOnly approval requests only to the operator DM and never to non-operator approvers or groups", async () => {
    const cfg = {
      commands: { ownerAllowFrom: ["telegram:8460800771"] },
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["8460800771", "999999"],
            target: "both",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, sendMessage } = createHandler(cfg);

    const operatorOnlyRequest = {
      ...baseRequest,
      request: { ...baseRequest.request, openCommand: true, operatorOnly: true },
    };
    expect(handler.shouldHandle(operatorOnlyRequest)).toBe(true);
    await handler.handleRequested(operatorOnlyRequest);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0]?.[0]).toBe("8460800771");
  });

  it("sends operatorOnly approval requests to the operator's own direct chat when target=channel", async () => {
    const cfg = {
      commands: { ownerAllowFrom: ["telegram:8460800771"] },
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["8460800771", "999999"],
            target: "channel",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, sendMessage } = createHandler(cfg);

    const operatorDmRequest = {
      ...baseRequest,
      request: {
        ...baseRequest.request,
        sessionKey: "agent:main:telegram:direct:8460800771",
        turnSourceTo: "8460800771",
        turnSourceThreadId: "42",
        openCommand: true,
        operatorOnly: true,
      },
    };
    expect(handler.shouldHandle(operatorDmRequest)).toBe(true);
    await handler.handleRequested(operatorDmRequest);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledWith(
      "8460800771",
      expect.any(String),
      expect.objectContaining({ messageThreadId: 42 }),
    );
  });

  it("ignores operatorOnly approval requests when no configured Telegram approver is the operator", async () => {
    const cfg = {
      commands: { ownerAllowFrom: ["telegram:8460800771"] },
      channels: {
        telegram: {
          execApprovals: {
            enabled: true,
            approvers: ["999999"],
            target: "both",
          },
        },
      },
    } as PlayerOneConfig;
    const { handler, sendMessage } = createHandler(cfg);

    const operatorOnlyRequest = {
      ...baseRequest,
      request: { ...baseRequest.request, openCommand: true, operatorOnly: true },
    };
    expect(handler.shouldHandle(operatorOnlyRequest)).toBe(false);
    await handler.handleRequested(operatorOnlyRequest);
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
