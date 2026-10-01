import { describe, expect, it, vi } from "vitest";
import { slackOutbound } from "../../../../test/channel-outbounds.js";
import type { ReplyPayload } from "../../../auto-reply/types.js";
import { primeChannelOutboundSendMock } from "../contracts/suites.js";

function createHarness(params: { payload: ReplyPayload; sendResults?: Array<{ messageId: string }> }) {
  const sendSlack = vi.fn();
  primeChannelOutboundSendMock(
    sendSlack,
    { messageId: "sl-1", channelId: "C12345", ts: "1234.5678" },
    params.sendResults,
  );
  const ctx = {
    cfg: {},
    to: "C12345",
    text: "",
    payload: params.payload,
    deps: {
      sendSlack,
    },
  };
  return {
    run: async () => await slackOutbound.sendPayload!(ctx),
    sendMock: sendSlack,
    to: ctx.to,
  };
}

describe("slackOutbound sendPayload", () => {
  it("forwards Slack blocks from channelData", async () => {
    const { run, sendMock, to } = createHarness({
      payload: {
        text: "Fallback summary",
        channelData: {
          slack: {
            blocks: [{ type: "divider" }],
          },
        },
      },
    });

    const result = await run();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      to,
      "Fallback summary",
      expect.objectContaining({
        blocks: [{ type: "divider" }],
      }),
    );
    expect(result).toMatchObject({ channel: "slack", messageId: "sl-1" });
  });

  it("accepts blocks encoded as JSON strings in Slack channelData", async () => {
    const { run, sendMock, to } = createHarness({
      payload: {
        channelData: {
          slack: {
            blocks: '[{"type":"section","text":{"type":"mrkdwn","text":"hello"}}]',
          },
        },
      },
    });

    await run();

    expect(sendMock).toHaveBeenCalledWith(
      to,
      "",
      expect.objectContaining({
        blocks: [{ type: "section", text: { type: "mrkdwn", text: "hello" } }],
      }),
    );
  });

  it("rejects invalid Slack blocks from channelData", async () => {
    const { run, sendMock } = createHarness({
      payload: {
        channelData: {
          slack: {
            blocks: {},
          },
        },
      },
    });

    await expect(run()).rejects.toThrow(/blocks must be an array/i);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it("sends media before a separate interactive blocks message", async () => {
    const { run, sendMock, to } = createHarness({
      payload: {
        text: "Approval required",
        mediaUrl: "https://example.com/image.png",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Allow", value: "pluginbind:approval-123:o" }],
            },
          ],
        },
      },
      sendResults: [{ messageId: "sl-media" }, { messageId: "sl-controls" }],
    });

    const result = await run();

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock).toHaveBeenNthCalledWith(
      1,
      to,
      "",
      expect.objectContaining({
        mediaUrl: "https://example.com/image.png",
      }),
    );
    expect(sendMock.mock.calls[0]?.[2]).not.toHaveProperty("blocks");
    expect(sendMock).toHaveBeenNthCalledWith(
      2,
      to,
      "Approval required",
      expect.objectContaining({
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "Approval required" } },
          expect.objectContaining({
            type: "actions",
          }),
        ],
      }),
    );
    expect(result).toMatchObject({ channel: "slack", messageId: "sl-controls" });
  });

  // Slack renders a message's blocks and not its text once it has any (#904):
  // an operator question with choices, or an exec approval's Once, Always and
  // No, arrived as bare buttons with the question only in the notification.
  it("leads buttons sent with text by that text, as Slack would not show it", async () => {
    const { run, sendMock, to } = createHarness({
      payload: {
        text: "Ship the **release**?",
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [
                { label: "Ship it", value: "opr:op_1:0" },
                { label: "Hold", value: "opr:op_1:1" },
              ],
            },
          ],
        },
      },
    });

    await run();

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith(
      to,
      "Ship the **release**?",
      expect.objectContaining({
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "Ship the *release*?" } },
          expect.objectContaining({
            type: "actions",
            elements: [
              expect.objectContaining({ value: "opr:op_1:0" }),
              expect.objectContaining({ value: "opr:op_1:1" }),
            ],
          }),
        ],
      }),
    );
  });

  it("leaves interactive content that carries its own text as it is", async () => {
    const { run, sendMock, to } = createHarness({
      payload: {
        text: "Pick one",
        interactive: {
          blocks: [
            { type: "text", text: "Pick one" },
            { type: "buttons", buttons: [{ label: "A", value: "a" }] },
          ],
        },
      },
    });

    await run();

    expect(sendMock).toHaveBeenCalledWith(
      to,
      "Pick one",
      expect.objectContaining({
        blocks: [
          { type: "section", text: { type: "mrkdwn", text: "Pick one" } },
          expect.objectContaining({ type: "actions" }),
        ],
      }),
    );
  });

  it("does not add the text beside a sender's own Slack blocks", async () => {
    const { run, sendMock, to } = createHarness({
      payload: {
        text: "Fallback summary",
        channelData: { slack: { blocks: [{ type: "divider" }] } },
        interactive: { blocks: [{ type: "buttons", buttons: [{ label: "A", value: "a" }] }] },
      },
    });

    await run();

    expect(sendMock).toHaveBeenCalledWith(
      to,
      "Fallback summary",
      expect.objectContaining({
        blocks: [{ type: "divider" }, expect.objectContaining({ type: "actions" })],
      }),
    );
  });

  it("fails when merged Slack blocks exceed the platform limit", async () => {
    const { run, sendMock } = createHarness({
      payload: {
        channelData: {
          slack: {
            blocks: Array.from({ length: 50 }, () => ({ type: "divider" })),
          },
        },
        interactive: {
          blocks: [
            {
              type: "buttons",
              buttons: [{ label: "Allow", value: "pluginbind:approval-123:o" }],
            },
          ],
        },
      },
    });

    await expect(run()).rejects.toThrow(/Slack blocks cannot exceed 50 items/i);
    expect(sendMock).not.toHaveBeenCalled();
  });
});
