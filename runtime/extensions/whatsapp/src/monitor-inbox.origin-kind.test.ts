/**
 * A-1127-14 review F2: a WhatsApp group payload must key as a group, never as a direct chat. The turn's origin reads
 * the chat's kind from the session key, so a group message on a `direct` key would make a group member look like a
 * direct contact. Each test feeds a raw Baileys upsert through the real inbox monitor (a `@g.us` JID is a group) and
 * hands the message it emits to the real on-message handler, which routes it. Only what comes after routing is
 * stubbed: reply processing, group mention gating and the last-route write.
 */
import "./monitor-inbox.test-harness.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resolveEntryOrigin } from "../../../src/sessions/message-origin.js";
import { deriveSessionChatType } from "../../../src/sessions/session-key-utils.js";
import {
  DEFAULT_WEB_INBOX_CONFIG,
  type InboxOnMessage,
  buildNotifyMessageUpsert,
  installWebMonitorInboxUnitTestHooks,
  mockLoadConfig,
  startInboxMonitor,
  waitForMessageCalls,
} from "./monitor-inbox.test-harness.js";

const { processMessageMock } = vi.hoisted(() => ({
  processMessageMock: vi.fn(async (_params: unknown) => true),
}));

vi.mock("./auto-reply/monitor/process-message.js", () => ({
  processMessage: (params: unknown) => processMessageMock(params),
}));

vi.mock("./auto-reply/monitor/group-gating.js", () => ({
  applyGroupGating: () => ({ shouldProcess: true }),
}));

vi.mock("./auto-reply/monitor/last-route.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./auto-reply/monitor/last-route.js")>();
  return {
    ...actual,
    updateLastRouteInBackground: () => undefined,
  };
});

const OPEN_GROUPS_CONFIG = {
  ...DEFAULT_WEB_INBOX_CONFIG,
  channels: { whatsapp: { allowFrom: ["*"], groupPolicy: "open" } },
};

function originOfKey(sessionKey: string) {
  return resolveEntryOrigin({ externalChannel: true, chatType: deriveSessionChatType(sessionKey) });
}

/** Feeds one raw upsert through the inbox monitor and the on-message handler, and returns the routed session key. */
async function routeRawUpsert(upsert: ReturnType<typeof buildNotifyMessageUpsert>): Promise<string> {
  const onInbound = vi.fn();
  const { listener, sock } = await startInboxMonitor(onInbound as InboxOnMessage);
  sock.ev.emit("messages.upsert", upsert);
  await waitForMessageCalls(onInbound, 1);
  await listener.close();

  const { buildMentionConfig } = await import("./auto-reply/mentions.js");
  const { createEchoTracker } = await import("./auto-reply/monitor/echo.js");
  const { createWebOnMessageHandler } = await import("./auto-reply/monitor/on-message.js");
  const cfg = mockLoadConfig();
  const handler = createWebOnMessageHandler({
    cfg,
    verbose: false,
    connectionId: "test",
    maxMediaBytes: 1024,
    groupHistoryLimit: 3,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    echoTracker: createEchoTracker({ maxItems: 10 }),
    backgroundTasks: new Set(),
    replyResolver: vi.fn() as never,
    replyLogger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() } as never,
    baseMentionConfig: buildMentionConfig(cfg),
    account: {},
  });
  await handler(onInbound.mock.calls[0][0]);

  expect(processMessageMock).toHaveBeenCalledTimes(1);
  const params = processMessageMock.mock.calls[0][0] as { route: { sessionKey: string } };
  return params.route.sessionKey;
}

describe("WhatsApp origin kind from the payload (A-1127-14 F2)", () => {
  installWebMonitorInboxUnitTestHooks();

  beforeEach(() => {
    processMessageMock.mockClear();
    mockLoadConfig.mockReturnValue(OPEN_GROUPS_CONFIG);
  });

  it("keys a message from a group JID as a group chat, not a direct one", async () => {
    const sessionKey = await routeRawUpsert(
      buildNotifyMessageUpsert({
        id: "origin-group-1",
        remoteJid: "11111@g.us",
        participant: "999@s.whatsapp.net",
        text: "hello everyone",
        timestamp: Math.floor(Date.now() / 1000),
      }),
    );

    expect(sessionKey).toContain(":group:");
    expect(sessionKey).not.toContain(":direct:");
    expect(deriveSessionChatType(sessionKey)).toBe("group");
    expect(originOfKey(sessionKey)).toBe("group");
  });

  it("keys a message from a personal JID as a direct chat", async () => {
    const sessionKey = await routeRawUpsert(
      buildNotifyMessageUpsert({
        id: "origin-direct-1",
        remoteJid: "999@s.whatsapp.net",
        text: "hello",
        timestamp: Math.floor(Date.now() / 1000),
      }),
    );

    expect(sessionKey).toContain(":direct:");
    expect(deriveSessionChatType(sessionKey)).toBe("direct");
    expect(originOfKey(sessionKey)).toBe("direct");
  });
});
