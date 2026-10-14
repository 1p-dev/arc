import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPluginRuntimeMock } from "../../../test/helpers/extensions/plugin-runtime-mock.js";
import type { PlayerOneConfig, PluginRuntime, RuntimeEnv } from "../runtime-api.js";
import { MSTeamsFileNotSentError } from "./graph-upload.js";
import type { MSTeamsRenderedMessage } from "./messenger.js";
import { createMSTeamsReplyDispatcher } from "./reply-dispatcher.js";
import { setMSTeamsRuntime } from "./runtime.js";

// A reply is sent after the turn, when the agent is no longer listening, so a
// block Teams did not receive used to reach only the log. The agent now learns
// it on its next turn, as a system event naming the file and the reason.

const sendState = vi.hoisted(() => ({
  send: vi.fn<(messages: MSTeamsRenderedMessage[]) => Promise<string[]>>(),
}));

vi.mock("./messenger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./messenger.js")>()),
  sendMSTeamsMessages: (params: { messages: MSTeamsRenderedMessage[] }) => sendState.send(params.messages),
}));

function setup() {
  let deliver: ((payload: { text?: string; mediaUrl?: string }) => Promise<void>) | undefined;
  const enqueueSystemEvent = vi.fn();
  setMSTeamsRuntime(
    createPluginRuntimeMock({
      system: { enqueueSystemEvent },
      channel: {
        text: {
          resolveChunkMode: () => "length",
          resolveMarkdownTableMode: () => "code",
          chunkMarkdownTextWithMode: (text: string) => [text],
        },
        reply: {
          resolveHumanDelayConfig: () => undefined,
          createReplyDispatcherWithTyping: ((options: { deliver: typeof deliver }) => {
            deliver = options.deliver;
            return { dispatcher: {}, replyOptions: {}, markDispatchIdle: () => undefined };
          }) as unknown as PluginRuntime["channel"]["reply"]["createReplyDispatcherWithTyping"],
        },
      },
    } as unknown as Parameters<typeof createPluginRuntimeMock>[0]),
  );
  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const created = createMSTeamsReplyDispatcher({
    cfg: {} as PlayerOneConfig,
    agentId: "main",
    runtime: { error: vi.fn() } as unknown as RuntimeEnv,
    log: log as never,
    adapter: {} as never,
    appId: "app",
    conversationRef: {
      conversation: { id: "19:room@thread.tacv2", conversationType: "channel" },
      user: { id: "u" },
      agent: { id: "bot" },
    } as never,
    context: { sendActivity: vi.fn() } as never,
    replyStyle: "thread",
    textLimit: 4000,
    sessionKey: "agent:main:msteams:channel:19:room@thread.tacv2",
  });
  return { created, deliver: (payload: { text?: string; mediaUrl?: string }) => deliver!(payload), enqueueSystemEvent };
}

describe("msteams reply dispatcher, when Teams does not receive part of a reply", () => {
  beforeEach(() => {
    sendState.send.mockReset();
  });

  it("tells the agent which file was not sent and why, on its next turn", async () => {
    const { created, deliver, enqueueSystemEvent } = setup();
    sendState.send.mockImplementation(async (messages) => {
      if (messages.some((message) => message.mediaUrl)) {
        throw new MSTeamsFileNotSentError("report.pdf", "no SharePoint site is set.");
      }
      return messages.map((_, index) => `id-${index}`);
    });

    await deliver({ text: "Here is the report", mediaUrl: "/tmp/report.pdf" });
    await deliver({ text: "Anything else?" });
    await created.markDispatchIdle();

    expect(enqueueSystemEvent).toHaveBeenCalledTimes(1);
    const [text, options] = enqueueSystemEvent.mock.calls[0] ?? [];
    expect(options).toMatchObject({ sessionKey: "agent:main:msteams:channel:19:room@thread.tacv2" });
    expect(text).toContain('The file "report.pdf" was not sent to Teams: no SharePoint site is set.');
    // The block that did arrive is not reported.
    expect(text).not.toContain("Anything else");
  });

  it("says nothing when every block arrived", async () => {
    const { created, deliver, enqueueSystemEvent } = setup();
    sendState.send.mockImplementation(async (messages) => messages.map((_, index) => `id-${index}`));

    await deliver({ text: "All good" });
    await created.markDispatchIdle();

    expect(sendState.send).toHaveBeenCalled();
    expect(enqueueSystemEvent).not.toHaveBeenCalled();
  });
});
