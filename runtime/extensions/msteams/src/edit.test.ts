import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayerOneConfig } from "../runtime-api.js";

// The `edit` action replaces one of the bot's own messages, the way an
// answered question or approval settles its buttons (the gateway settles
// through the channel's `edit`).

const state = vi.hoisted(() => ({
  updateActivity: vi.fn(async () => undefined),
  references: [] as unknown[],
}));

vi.mock("./send-context.js", () => ({
  resolveMSTeamsSendContext: vi.fn(async () => ({
    adapter: {
      continueConversation: async (_appId: string, reference: unknown, logic: (ctx: unknown) => Promise<void>) => {
        state.references.push(reference);
        await logic({ updateActivity: state.updateActivity, sendActivity: vi.fn() });
      },
    },
    appId: "app",
    conversationId: "a:dm",
    ref: {
      activityId: "last-inbound",
      user: { id: "u" },
      agent: { id: "bot" },
      conversation: { id: "a:dm", conversationType: "personal" },
      channelId: "msteams",
    },
    log: { info: vi.fn(), debug: vi.fn() },
  })),
}));

vi.mock("./runtime.js", () => ({
  getMSTeamsRuntime: () => ({
    channel: { text: { resolveMarkdownTableMode: () => "off", convertMarkdownTables: (text: string) => text } },
  }),
}));

import { msteamsPlugin } from "./channel.js";
import { editMessageMSTeams } from "./send.js";

const CONFIGURED = {
  channels: { msteams: { appId: "a", appPassword: "p", tenantId: "t" } },
} as unknown as PlayerOneConfig;

describe("msteams edit", () => {
  beforeEach(() => {
    state.updateActivity.mockClear();
    state.references.length = 0;
  });

  it("replaces the message with the text alone, so a card's buttons go with it", async () => {
    await editMessageMSTeams({ cfg: CONFIGURED, to: "user:u", messageId: "card-1", text: "Deploy now?\n\n✅ Yes" });

    expect(state.updateActivity).toHaveBeenCalledWith({
      type: "message",
      id: "card-1",
      text: "Deploy now?\n\n✅ Yes",
      attachments: [],
    });
    expect((state.references[0] as { activityId?: string }).activityId).toBeUndefined();
  });

  it("refuses an edit with no message id", async () => {
    await expect(editMessageMSTeams({ cfg: CONFIGURED, to: "user:u", messageId: " ", text: "x" })).rejects.toThrow(
      /id of the message/,
    );
    expect(state.updateActivity).not.toHaveBeenCalled();
  });

  it("offers edit and buttons once Teams is set up, so questions and approvals get buttons and settle", () => {
    const discovery = msteamsPlugin.actions?.describeMessageTool?.({ cfg: CONFIGURED } as never);
    expect(discovery?.actions).toContain("edit");
    expect(discovery?.capabilities).toEqual(expect.arrayContaining(["buttons", "interactive"]));
    const unconfigured = msteamsPlugin.actions?.describeMessageTool?.({ cfg: {} as PlayerOneConfig } as never);
    expect(unconfigured?.capabilities ?? []).not.toContain("buttons");
  });

  it("answers an edit missing its message id with an error, not a throw", async () => {
    const result = (await msteamsPlugin.actions?.handleAction?.({
      action: "edit",
      cfg: CONFIGURED,
      params: { to: "user:u", message: "x" },
    } as never)) as { isError?: boolean } | null;
    expect(result?.isError).toBe(true);
    expect(state.updateActivity).not.toHaveBeenCalled();
  });
});
