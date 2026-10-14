import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../runtime-api.js";

const mocks = vi.hoisted(() => ({
  sendMessageMSTeams: vi.fn(),
  sendPollMSTeams: vi.fn(),
  sendAdaptiveCardMSTeams: vi.fn(),
  createPoll: vi.fn(),
}));

vi.mock("./send.js", () => ({
  sendMessageMSTeams: mocks.sendMessageMSTeams,
  sendPollMSTeams: mocks.sendPollMSTeams,
  sendAdaptiveCardMSTeams: mocks.sendAdaptiveCardMSTeams,
}));

vi.mock("./polls.js", () => ({
  createMSTeamsPollStoreFs: () => ({
    createPoll: mocks.createPoll,
  }),
}));

vi.mock("./runtime.js", () => ({
  getMSTeamsRuntime: () => ({
    channel: {
      text: {
        chunkMarkdownText: (text: string) => [text],
      },
    },
  }),
}));

import { resolveMSTeamsCardPressText } from "./card-press.js";
import { msteamsOutbound } from "./outbound.js";

describe("msteamsOutbound cfg threading", () => {
  beforeEach(() => {
    mocks.sendMessageMSTeams.mockReset();
    mocks.sendPollMSTeams.mockReset();
    mocks.createPoll.mockReset();
    mocks.sendMessageMSTeams.mockResolvedValue({
      messageId: "msg-1",
      conversationId: "conv-1",
    });
    mocks.sendPollMSTeams.mockResolvedValue({
      pollId: "poll-1",
      messageId: "msg-poll-1",
      conversationId: "conv-1",
    });
    mocks.createPoll.mockResolvedValue(undefined);
  });

  it("passes resolved cfg to sendMessageMSTeams for text sends", async () => {
    const cfg = {
      channels: {
        msteams: {
          appId: "resolved-app-id",
        },
      },
    } as PlayerOneConfig;

    await msteamsOutbound.sendText!({
      cfg,
      to: "conversation:abc",
      text: "hello",
    });

    expect(mocks.sendMessageMSTeams).toHaveBeenCalledWith({
      cfg,
      to: "conversation:abc",
      text: "hello",
    });
  });

  it("passes resolved cfg and media roots for media sends", async () => {
    const cfg = {
      channels: {
        msteams: {
          appId: "resolved-app-id",
        },
      },
    } as PlayerOneConfig;

    await msteamsOutbound.sendMedia!({
      cfg,
      to: "conversation:abc",
      text: "photo",
      mediaUrl: "file:///tmp/photo.png",
      mediaLocalRoots: ["/tmp"],
    });

    expect(mocks.sendMessageMSTeams).toHaveBeenCalledWith({
      cfg,
      to: "conversation:abc",
      text: "photo",
      mediaUrl: "file:///tmp/photo.png",
      mediaLocalRoots: ["/tmp"],
    });
  });

  it("passes resolved cfg to sendPollMSTeams and stores poll metadata", async () => {
    const cfg = {
      channels: {
        msteams: {
          appId: "resolved-app-id",
        },
      },
    } as PlayerOneConfig;

    await msteamsOutbound.sendPoll!({
      cfg,
      to: "conversation:abc",
      poll: {
        question: "Snack?",
        options: ["Pizza", "Sushi"],
      },
    });

    expect(mocks.sendPollMSTeams).toHaveBeenCalledWith({
      cfg,
      to: "conversation:abc",
      question: "Snack?",
      options: ["Pizza", "Sushi"],
      maxSelections: 1,
    });
    expect(mocks.createPoll).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "poll-1",
        question: "Snack?",
        options: ["Pizza", "Sushi"],
      }),
    );
  });

  describe("a payload with buttons", () => {
    const cfg = { channels: { msteams: { appId: "app" } } } as PlayerOneConfig;

    beforeEach(() => {
      mocks.sendAdaptiveCardMSTeams.mockReset();
      mocks.sendAdaptiveCardMSTeams.mockResolvedValue({ messageId: "card-1", conversationId: "conv-1" });
    });

    it("goes out as one Adaptive Card whose buttons hand back their values, in the thread it was sent to", async () => {
      const result = await msteamsOutbound.sendPayload!({
        cfg,
        to: "conversation:19:room@thread.tacv2",
        text: "",
        threadId: "1700000000001",
        payload: {
          text: "Deploy now?",
          interactive: {
            blocks: [
              {
                type: "buttons",
                buttons: [
                  { label: "Yes", value: "opr:req-1:0", style: "primary" },
                  { label: "No", value: "opr:req-1:1", style: "danger" },
                ],
              },
            ],
          },
        },
      });

      expect(result).toEqual({ channel: "msteams", messageId: "card-1", conversationId: "conv-1" });
      expect(mocks.sendMessageMSTeams).not.toHaveBeenCalled();
      const sent = mocks.sendAdaptiveCardMSTeams.mock.calls[0]?.[0] as {
        to: string;
        threadId?: string;
        card: { body: Array<{ text: string }>; actions: Array<{ title: string; data: Record<string, string> }> };
      };
      expect(sent.to).toBe("conversation:19:room@thread.tacv2");
      expect(sent.threadId).toBe("1700000000001");
      expect(sent.card.body.map((block) => block.text)).toEqual(["Deploy now?"]);
      expect(sent.card.actions.map((action) => [action.title, resolveMSTeamsCardPressText(action.data)])).toEqual([
        ["Yes", "opr:req-1:0"],
        ["No", "opr:req-1:1"],
      ]);
    });

    it("sends a payload without buttons as text", async () => {
      await msteamsOutbound.sendPayload!({
        cfg,
        to: "conversation:abc",
        text: "",
        payload: { text: "just words" },
      });

      expect(mocks.sendAdaptiveCardMSTeams).not.toHaveBeenCalled();
      expect(mocks.sendMessageMSTeams).toHaveBeenCalledWith(
        expect.objectContaining({ to: "conversation:abc", text: "just words" }),
      );
    });
  });
});
