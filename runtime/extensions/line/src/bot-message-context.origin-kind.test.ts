/**
 * A-1127-14 review F2: a LINE group or room payload must key as a group, never as a direct chat. The turn's origin
 * reads the chat's kind from the session key, so a group message on a `direct` key would make a group member look
 * like a direct contact. These tests feed raw LINE webhook events through the real context builder.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MessageEvent } from "@line/bot-sdk";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveEntryOrigin } from "../../../src/sessions/message-origin.js";
import { deriveSessionChatType } from "../../../src/sessions/session-key-utils.js";
import { buildLineMessageContext } from "./bot-message-context.js";
import type { ResolvedLineAccount } from "./types.js";

const FAKE_LINE_KEYS = { channelAccessToken: "test-access", channelSecret: "test-signing" }; // secret-scan-ok

const account: ResolvedLineAccount = {
  accountId: "default",
  enabled: true,
  ...FAKE_LINE_KEYS,
  tokenSource: "config",
  config: {},
};

function createMessageEvent(source: MessageEvent["source"]): MessageEvent {
  return {
    type: "message",
    message: { id: "1", type: "text", text: "hello" },
    replyToken: "reply-token",
    timestamp: Date.now(),
    source,
    mode: "active",
    webhookEventId: "evt-origin",
    deliveryContext: { isRedelivery: false },
  } as MessageEvent;
}

function originOfKey(sessionKey: string) {
  return resolveEntryOrigin({ externalChannel: true, chatType: deriveSessionChatType(sessionKey) });
}

describe("LINE origin kind from the payload (A-1127-14 F2)", () => {
  let tmpDir: string;
  let cfg: PlayerOneConfig;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-line-origin-"));
    cfg = { session: { store: path.join(tmpDir, "sessions.json") } };
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  async function sessionKeyFor(source: MessageEvent["source"]): Promise<string> {
    const context = await buildLineMessageContext({
      event: createMessageEvent(source),
      allMedia: [],
      cfg,
      account,
      commandAuthorized: true,
    });
    expect(context).not.toBeNull();
    return context?.ctxPayload.SessionKey ?? "";
  }

  it.each([
    ["group", { type: "group", groupId: "group-1", userId: "user-1" }],
    ["room", { type: "room", roomId: "room-1", userId: "user-1" }],
  ] as const)("keys a %s message as a group chat, not a direct one", async (_kind, source) => {
    const sessionKey = await sessionKeyFor(source);

    expect(sessionKey).toContain(":group:");
    expect(sessionKey).not.toContain(":direct:");
    expect(deriveSessionChatType(sessionKey)).toBe("group");
    expect(originOfKey(sessionKey)).toBe("group");
  });

  it("keys a one-to-one user message as a direct chat", async () => {
    const sessionKey = await sessionKeyFor({ type: "user", userId: "user-1" });

    expect(sessionKey).toContain(":direct:");
    expect(deriveSessionChatType(sessionKey)).toBe("direct");
    expect(originOfKey(sessionKey)).toBe("direct");
  });
});
