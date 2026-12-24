/**
 * The first message of a WhatsApp chat nobody has written in yet, through the real handler, dispatch and session store.
 * Only the model's reply and the phone's connection are stood in for.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initSessionState } from "../../../../../src/auto-reply/reply/session.js";
import {
  clearRuntimeConfigSnapshot,
  type PlayerOneConfig,
  setRuntimeConfigSnapshot,
} from "../../../../../src/config/config.js";
import { getSessionEntry } from "../../../../../src/config/sessions.js";
import { buildMentionConfig } from "../mentions.js";
import { createEchoTracker } from "./echo.js";
import { awaitBackgroundTasks } from "./last-route.js";
import { createWebOnMessageHandler } from "./on-message.js";

/** How the two writes interleave is the scheduler's, so each chat is one more chance for them to meet. */
const CHATS = 20;
const PERSON = "+15550001111";

/** Every message has an id of its own: a repeated one is dropped as a duplicate. */
let messages = 0;
let dir = "";
let storePath = "";

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), "whatsapp-new-chat-"));
  storePath = path.join(dir, "sessions.json");
});

afterEach(async () => {
  clearRuntimeConfigSnapshot();
  await fs.rm(dir, { recursive: true, force: true });
});

function whatsApp(extra: Partial<PlayerOneConfig> = {}) {
  const cfg: PlayerOneConfig = {
    channels: { whatsapp: { allowFrom: ["*"], groupPolicy: "open", groups: { "*": { requireMention: true } } } },
    messages: { groupChat: { mentionPatterns: ["@arc"] } },
    session: { store: storePath },
    ...extra,
  };
  setRuntimeConfigSnapshot(cfg);
  const opened: Awaited<ReturnType<typeof initSessionState>>[] = [];
  const refused: string[] = [];
  const backgroundTasks = new Set<Promise<unknown>>();
  // What the real reply does first: open the chat the message is in.
  const replyResolver = async (ctx: Parameters<typeof initSessionState>[0]["ctx"]) => {
    try {
      opened.push(await initSessionState({ ctx, cfg, commandAuthorized: true }));
    } catch (error) {
      refused.push(String(error));
    }
    return undefined;
  };
  const quiet = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const handler = createWebOnMessageHandler({
    cfg,
    verbose: false,
    connectionId: "test",
    maxMediaBytes: 1024,
    groupHistoryLimit: 3,
    groupHistories: new Map(),
    groupMemberNames: new Map(),
    echoTracker: createEchoTracker({ maxItems: 10 }),
    backgroundTasks,
    replyResolver: replyResolver as never,
    replyLogger: quiet as never,
    baseMentionConfig: buildMentionConfig(cfg),
    account: {},
  });
  const receive = async (chat: string, body: string) => {
    messages += 1;
    const group = chat.endsWith("@g.us");
    await handler({
      id: `m${messages}`,
      from: chat,
      conversationId: chat,
      chatId: chat,
      chatType: group ? "group" : "direct",
      to: "+15550002222",
      selfE164: "+15550002222",
      accountId: "default",
      body,
      timestamp: Date.now(),
      senderE164: PERSON,
      senderName: "Robin",
      ...(group ? { groupSubject: "Garden club" } : {}),
      sendComposing: async () => {},
      reply: async () => {},
      sendMedia: async () => {},
    });
    await awaitBackgroundTasks(backgroundTasks);
  };
  return { receive, opened, refused };
}

describe("the first message of a new WhatsApp chat", () => {
  it("opens a new group's chat, and the next message joins it", async () => {
    const { receive, opened, refused } = whatsApp();
    for (let chat = 1; chat <= CHATS; chat += 1) {
      await receive(`12036300000000${100 + chat}@g.us`, "@arc hello");
    }
    expect({ refused, opened: opened.length }).toEqual({ refused: [], opened: CHATS });
    expect(opened.every((chat) => chat.isGroup)).toBe(true);

    await receive("12036300000000101@g.us", "@arc and again");
    expect(opened.at(-1)?.sessionId).toBe(opened[0]?.sessionId);
  });

  it("lists a new group from a first message that mentions nobody, and answers the mention after it", async () => {
    const { receive, opened, refused } = whatsApp();
    const group = "12036300000000901@g.us";
    await receive(group, "hello everyone");
    expect(opened).toEqual([]);
    const listed = getSessionEntry(storePath, `agent:main:whatsapp:group:${group}`);
    expect(listed).toMatchObject({ chatType: "group", subject: "Garden club", lastChannel: "whatsapp", lastTo: group });

    await receive(group, "@arc hello");
    expect(refused).toEqual([]);
    expect(opened.map((chat) => chat.sessionId)).toEqual([listed?.sessionId]);
  });

  it("opens the main chat for a direct message linked to it, on an install that has none yet", async () => {
    for (let install = 1; install <= CHATS; install += 1) {
      storePath = path.join(dir, `install-${install}`, "sessions.json");
      await fs.mkdir(path.dirname(storePath), { recursive: true });
      const { receive, opened, refused } = whatsApp({
        bindings: [
          {
            type: "delivery",
            sessionKey: "agent:main:main",
            destination: { channel: "whatsapp", accountId: "default", to: PERSON },
          },
        ],
      } as Partial<PlayerOneConfig>);
      await receive(PERSON, "hello");
      expect({ install, refused, chats: opened.map((chat) => chat.sessionKey) }).toEqual({
        install,
        refused: [],
        chats: ["agent:main:main"],
      });
    }
  });
});
