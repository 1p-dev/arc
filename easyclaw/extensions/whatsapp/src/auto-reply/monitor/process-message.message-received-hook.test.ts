import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getGlobalHookRunner, dispatchReplyMock } = vi.hoisted(() => ({
  getGlobalHookRunner: vi.fn(),
  dispatchReplyMock: vi.fn(async () => ({ queuedFinal: false })),
}));

// Preserve every other plugin-runtime export; only the hook runner is faked so
// the test controls whether `message_received` hooks are present.
vi.mock("openclaw/plugin-sdk/plugin-runtime", async (importActual) => {
  const actual = await importActual<typeof import("openclaw/plugin-sdk/plugin-runtime")>();
  return { ...actual, getGlobalHookRunner };
});

vi.mock("../../../../../src/auto-reply/reply/provider-dispatcher.js", () => ({
  dispatchReplyWithBufferedBlockDispatcher: dispatchReplyMock,
}));

vi.mock("./last-route.js", () => ({
  trackBackgroundTask: (tasks: Set<Promise<unknown>>, task: Promise<unknown>) => {
    tasks.add(task);
    void task.finally(() => {
      tasks.delete(task);
    });
  },
  updateLastRouteInBackground: vi.fn(),
}));

vi.mock("../deliver-reply.js", () => ({
  deliverWebReply: vi.fn(async () => {}),
}));

const defaultReplyLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
};

let processMessage: typeof import("./process-message.js").processMessage;
let sessionDir: string | undefined;
let sessionStorePath: string;
let backgroundTasks: Set<Promise<unknown>>;

function makeDirectArgs(msg: Record<string, unknown>) {
  return {
    cfg: {
      messages: {},
      session: { store: sessionStorePath },
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any,
    // oxlint-disable-next-line typescript/no-explicit-any
    msg: msg as any,
    route: {
      agentId: "main",
      accountId: "default",
      sessionKey: "agent:main:whatsapp:direct:+1555",
      // oxlint-disable-next-line typescript/no-explicit-any
    } as any,
    groupHistoryKey: "+1555",
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    connectionId: "conn",
    verbose: false,
    maxMediaBytes: 1,
    // oxlint-disable-next-line typescript/no-explicit-any
    replyResolver: (async () => undefined) as any,
    // oxlint-disable-next-line typescript/no-explicit-any
    replyLogger: defaultReplyLogger as any,
    backgroundTasks,
    rememberSentText: () => {},
    echoHas: () => false,
    echoForget: () => {},
    buildCombinedEchoKey: () => "echo",
    // oxlint-disable-next-line typescript/no-explicit-any
  } as any;
}

const directMsg = {
  id: "msg1",
  from: "+1555",
  to: "+2000",
  chatType: "direct",
  body: "hi",
  senderE164: "+1555",
  senderName: "Alice",
};

describe("whatsapp processMessage message_received hook", () => {
  beforeEach(async () => {
    vi.resetModules();
    getGlobalHookRunner.mockReset();
    getGlobalHookRunner.mockReturnValue(null);
    dispatchReplyMock.mockClear();
    dispatchReplyMock.mockResolvedValue({ queuedFinal: false });
    backgroundTasks = new Set();
    sessionDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-wa-hook-"));
    sessionStorePath = path.join(sessionDir, "sessions.json");
    ({ processMessage } = await import("./process-message.js"));
  });

  afterEach(async () => {
    await Promise.allSettled(Array.from(backgroundTasks));
    if (sessionDir) {
      await fs.rm(sessionDir, { recursive: true, force: true });
      sessionDir = undefined;
    }
  });

  it("emits the canonical whatsapp message_received event before dispatch", async () => {
    const runMessageReceived = vi.fn(async () => undefined);
    const hasHooks = vi.fn((hookName: string) => hookName === "message_received");
    getGlobalHookRunner.mockReturnValue({ hasHooks, runMessageReceived });

    await processMessage(makeDirectArgs(directMsg));

    expect(runMessageReceived).toHaveBeenCalledTimes(1);
    expect(runMessageReceived).toHaveBeenCalledWith(
      expect.objectContaining({
        from: "+1555",
        content: "hi",
        metadata: expect.objectContaining({
          provider: "whatsapp",
          surface: "whatsapp",
          originatingChannel: "whatsapp",
          accountId: "default",
          conversationId: "+1555",
          chatId: "+1555",
          isGroup: false,
          messageId: "msg1",
        }),
      }),
      expect.objectContaining({
        channelId: "whatsapp",
        accountId: "default",
        conversationId: "+1555",
      }),
    );
    // The hook must fire before the reply pipeline runs, mirroring Telegram.
    expect(runMessageReceived.mock.invocationCallOrder[0]).toBeLessThan(
      dispatchReplyMock.mock.invocationCallOrder[0],
    );
  });

  it("does not emit when no message_received hooks are registered", async () => {
    const runMessageReceived = vi.fn(async () => undefined);
    const hasHooks = vi.fn(() => false);
    getGlobalHookRunner.mockReturnValue({ hasHooks, runMessageReceived });

    await processMessage(makeDirectArgs(directMsg));

    expect(runMessageReceived).not.toHaveBeenCalled();
  });

  it("does not emit when there is no global hook runner", async () => {
    getGlobalHookRunner.mockReturnValue(null);

    await expect(processMessage(makeDirectArgs(directMsg))).resolves.toBe(false);
  });
});
