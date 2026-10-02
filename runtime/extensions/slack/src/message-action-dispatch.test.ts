import { describe, expect, it, vi } from "vitest";
import { handleSlackMessageAction } from "./message-action-dispatch.js";

function createInvokeSpy() {
  return vi.fn(async (action: Record<string, unknown>) => ({
    ok: true,
    content: action,
  }));
}

describe("handleSlackMessageAction", () => {
  // Slack does not show a message's text once it carries blocks: an agent's
  // question sent with buttons through the message tool arrived as bare
  // buttons (#904).
  it("sends interactive buttons with the message's text above them", async () => {
    const invoke = createInvokeSpy();

    await handleSlackMessageAction({
      providerId: "slack",
      ctx: {
        action: "send",
        cfg: {},
        params: {
          to: "user:U0123OPERAT",
          message: "Mark the email read?",
          interactive: {
            blocks: [{ type: "buttons", buttons: [{ label: "Mark read", value: "triage_yes" }] }],
          },
        },
      } as never,
      invoke: invoke as never,
    });

    expect(invoke.mock.calls[0]?.[0]).toMatchObject({
      action: "sendMessage",
      content: "Mark the email read?",
      blocks: [
        { type: "section", text: { type: "mrkdwn", text: "Mark the email read?" } },
        { type: "actions", elements: [{ value: "triage_yes" }] },
      ],
    });
  });

  it("maps download-file to the internal downloadFile action", async () => {
    const invoke = createInvokeSpy();

    await handleSlackMessageAction({
      providerId: "slack",
      ctx: {
        action: "download-file",
        cfg: {},
        params: {
          channelId: "C1",
          fileId: "F123",
          threadId: "111.222",
        },
      } as never,
      invoke: invoke as never,
    });

    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "downloadFile",
        fileId: "F123",
        channelId: "C1",
        threadId: "111.222",
      }),
      expect.any(Object),
    );
  });

  it("maps download-file target aliases to scope fields", async () => {
    const invoke = createInvokeSpy();

    await handleSlackMessageAction({
      providerId: "slack",
      ctx: {
        action: "download-file",
        cfg: {},
        params: {
          to: "channel:C2",
          fileId: "F999",
          replyTo: "333.444",
        },
      } as never,
      invoke: invoke as never,
    });

    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "downloadFile",
        fileId: "F999",
        channelId: "channel:C2",
        threadId: "333.444",
      }),
      expect.any(Object),
    );
  });
});
