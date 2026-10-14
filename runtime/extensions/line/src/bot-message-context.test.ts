import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { MessageEvent, PostbackEvent } from "@line/bot-sdk";
import type { PlayerOneConfig } from "player-one/plugin-sdk/config-runtime";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { captureVerboseLogs } from "../../../test/helpers/extensions/log-capture.js";
import { buildLineMessageContext, buildLinePostbackContext } from "./bot-message-context.js";
import type { ResolvedLineAccount } from "./types.js";

describe("buildLineMessageContext", () => {
  let tmpDir: string;
  let storePath: string;
  let cfg: PlayerOneConfig;
  const account: ResolvedLineAccount = {
    accountId: "default",
    enabled: true,
    channelAccessToken: "token",
    channelSecret: "secret",
    tokenSource: "config",
    config: {},
  };

  const createMessageEvent = (source: MessageEvent["source"], overrides?: Partial<MessageEvent>): MessageEvent =>
    ({
      type: "message",
      message: { id: "1", type: "text", text: "hello" },
      replyToken: "reply-token",
      timestamp: Date.now(),
      source,
      mode: "active",
      webhookEventId: "evt-1",
      deliveryContext: { isRedelivery: false },
      ...overrides,
    }) as MessageEvent;

  const createPostbackEvent = (source: PostbackEvent["source"], overrides?: Partial<PostbackEvent>): PostbackEvent =>
    ({
      type: "postback",
      postback: { data: "action=select" },
      replyToken: "reply-token",
      timestamp: Date.now(),
      source,
      mode: "active",
      webhookEventId: "evt-2",
      deliveryContext: { isRedelivery: false },
      ...overrides,
    }) as PostbackEvent;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-line-context-"));
    storePath = path.join(tmpDir, "sessions.json");
    cfg = { session: { store: storePath } };
  });

  afterEach(async () => {
    await fs.rm(tmpDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  });

  it("routes group message replies to the group id", async () => {
    const event = createMessageEvent({ type: "group", groupId: "group-1", userId: "user-1" });

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg,
      account,
      commandAuthorized: true,
    });
    expect(context).not.toBeNull();
    if (!context) {
      throw new Error("context missing");
    }

    expect(context.ctxPayload.OriginatingTo).toBe("line:group:group-1");
    expect(context.ctxPayload.To).toBe("line:group:group-1");
  });

  it("never logs message or postback content with verbose logging on", async () => {
    const SENTINEL = "SENTINEL-line-content";
    const capture = captureVerboseLogs();
    try {
      const messageContext = await buildLineMessageContext({
        event: createMessageEvent(
          { type: "user", userId: "user-9" },
          { message: { id: "9", type: "text", text: `${SENTINEL} body`, quoteToken: "q" } as MessageEvent["message"] },
        ),
        allMedia: [],
        cfg,
        account,
        commandAuthorized: true,
      });
      const postbackContext = await buildLinePostbackContext({
        event: createPostbackEvent(
          { type: "user", userId: "user-9" },
          { postback: { data: `${SENTINEL}=choice` } as PostbackEvent["postback"] },
        ),
        cfg,
        account,
        commandAuthorized: true,
      });

      expect(messageContext).not.toBeNull();
      expect(postbackContext).not.toBeNull();
      const logged = capture.text();
      // Controls: both lines were written, so the absence below means something.
      expect(logged).toContain("line inbound: from=");
      expect(logged).toContain("line postback: from=");
      expect(logged).not.toContain(SENTINEL);
    } finally {
      capture.restore();
    }
  });

  it("routes group postback replies to the group id", async () => {
    const event = createPostbackEvent({ type: "group", groupId: "group-2", userId: "user-2" });

    const context = await buildLinePostbackContext({
      event,
      cfg,
      account,
      commandAuthorized: true,
    });

    expect(context?.ctxPayload.OriginatingTo).toBe("line:group:group-2");
    expect(context?.ctxPayload.To).toBe("line:group:group-2");
  });

  it("routes room postback replies to the room id", async () => {
    const event = createPostbackEvent({ type: "room", roomId: "room-1", userId: "user-3" });

    const context = await buildLinePostbackContext({
      event,
      cfg,
      account,
      commandAuthorized: true,
    });

    expect(context?.ctxPayload.OriginatingTo).toBe("line:room:room-1");
    expect(context?.ctxPayload.To).toBe("line:room:room-1");
  });

  it("resolves prefixed-only group config through the inbound message context", async () => {
    const event = createMessageEvent({ type: "group", groupId: "group-1", userId: "user-1" });

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg,
      account: {
        ...account,
        config: {
          groups: {
            "group:group-1": {
              systemPrompt: "Use the prefixed group config",
            },
          },
        },
      },
      commandAuthorized: true,
    });

    expect(context?.ctxPayload.GroupSystemPrompt).toBe("Use the prefixed group config");
  });

  it("resolves prefixed-only room config through the inbound message context", async () => {
    const event = createMessageEvent({ type: "room", roomId: "room-1", userId: "user-1" });

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg,
      account: {
        ...account,
        config: {
          groups: {
            "room:room-1": {
              systemPrompt: "Use the prefixed room config",
            },
          },
        },
      },
      commandAuthorized: true,
    });

    expect(context?.ctxPayload.GroupSystemPrompt).toBe("Use the prefixed room config");
  });

  it("keeps non-text message contexts fail-closed for command auth", async () => {
    const event = createMessageEvent(
      { type: "user", userId: "user-audio" },
      {
        message: { id: "audio-1", type: "audio", duration: 1000 } as MessageEvent["message"],
      },
    );

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg,
      account,
      commandAuthorized: false,
    });

    expect(context).not.toBeNull();
    expect(context?.ctxPayload.CommandAuthorized).toBe(false);
  });

  it("sets CommandAuthorized=true when authorized", async () => {
    const event = createMessageEvent({ type: "user", userId: "user-auth" });

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg,
      account,
      commandAuthorized: true,
    });

    expect(context?.ctxPayload.CommandAuthorized).toBe(true);
  });

  it("sets CommandAuthorized=false when not authorized", async () => {
    const event = createMessageEvent({ type: "user", userId: "user-noauth" });

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg,
      account,
      commandAuthorized: false,
    });

    expect(context?.ctxPayload.CommandAuthorized).toBe(false);
  });

  it("sets CommandAuthorized on postback context", async () => {
    const event = createPostbackEvent({ type: "user", userId: "user-pb" });

    const context = await buildLinePostbackContext({
      event,
      cfg,
      account,
      commandAuthorized: true,
    });

    expect(context?.ctxPayload.CommandAuthorized).toBe(true);
  });

  it("isolates direct sessions by provider user id and receiving account", async () => {
    const first = await buildLineMessageContext({
      event: createMessageEvent({ type: "user", userId: "user-a" }),
      allMedia: [],
      cfg,
      account,
      commandAuthorized: true,
    });
    const firstAgain = await buildLineMessageContext({
      event: createMessageEvent(
        { type: "user", userId: "user-a" },
        { message: { id: "2", type: "text", text: "again", quoteToken: "quote-token" } },
      ),
      allMedia: [],
      cfg,
      account,
      commandAuthorized: true,
    });
    const second = await buildLineMessageContext({
      event: createMessageEvent({ type: "user", userId: "user-b" }),
      allMedia: [],
      cfg,
      account,
      commandAuthorized: true,
    });
    const otherAccount = await buildLineMessageContext({
      event: createMessageEvent({ type: "user", userId: "user-a" }),
      allMedia: [],
      cfg,
      account: { ...account, accountId: "work" },
      commandAuthorized: true,
    });

    expect(first?.route.sessionKey).toBe("agent:main:line:default:direct:user-a");
    expect(firstAgain?.route.sessionKey).toBe(first?.route.sessionKey);
    expect(second?.route.sessionKey).toBe("agent:main:line:default:direct:user-b");
    expect(otherAccount?.route.sessionKey).toBe("agent:main:line:work:direct:user-a");
  });

  it("uses a fresh unidentified peer whenever LINE omits the direct sender", async () => {
    const missingSource = { type: "user" } as MessageEvent["source"];
    const buildMissing = async (messageId: string) =>
      await buildLineMessageContext({
        event: createMessageEvent(missingSource, {
          message: { id: messageId, type: "text", text: "hello", quoteToken: "quote-token" },
        }),
        allMedia: [],
        cfg,
        account,
        commandAuthorized: true,
      });

    const first = await buildMissing("missing-1");
    const second = await buildMissing("missing-1");
    const third = await buildMissing("missing-2");
    expect(first?.route.sessionKey).toMatch(/^agent:main:line:default:direct:unidentified-[0-9a-f-]{36}$/);
    expect(second?.route.sessionKey).not.toBe(first?.route.sessionKey);
    expect(third?.route.sessionKey).not.toBe(first?.route.sessionKey);
    expect(first?.route.sessionKey).not.toContain(":unknown");
  });

  it("group peer binding matches raw groupId without prefix (#21907)", async () => {
    const groupId = "Cc7e3bece1234567890abcdef"; // pragma: allowlist secret
    const bindingCfg: PlayerOneConfig = {
      session: { store: storePath },
      agents: {
        list: [{ id: "main" }, { id: "line-group-agent" }],
      },
      bindings: [
        {
          agentId: "line-group-agent",
          match: { channel: "line", peer: { kind: "group", id: groupId } },
        },
      ],
    };

    const event = {
      type: "message",
      message: { id: "msg-1", type: "text", text: "hello" },
      replyToken: "reply-token",
      timestamp: Date.now(),
      source: { type: "group", groupId, userId: "user-1" },
      mode: "active",
      webhookEventId: "evt-1",
      deliveryContext: { isRedelivery: false },
    } as MessageEvent;

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg: bindingCfg,
      account,
      commandAuthorized: true,
    });
    expect(context).not.toBeNull();
    expect(context!.route.agentId).toBe("line-group-agent");
    expect(context!.route.matchedBy).toBe("binding.peer");
  });

  it("room peer binding matches raw roomId without prefix (#21907)", async () => {
    const roomId = "Rr1234567890abcdef";
    const bindingCfg: PlayerOneConfig = {
      session: { store: storePath },
      agents: {
        list: [{ id: "main" }, { id: "line-room-agent" }],
      },
      bindings: [
        {
          agentId: "line-room-agent",
          match: { channel: "line", peer: { kind: "group", id: roomId } },
        },
      ],
    };

    const event = {
      type: "message",
      message: { id: "msg-2", type: "text", text: "hello" },
      replyToken: "reply-token",
      timestamp: Date.now(),
      source: { type: "room", roomId, userId: "user-2" },
      mode: "active",
      webhookEventId: "evt-2",
      deliveryContext: { isRedelivery: false },
    } as MessageEvent;

    const context = await buildLineMessageContext({
      event,
      allMedia: [],
      cfg: bindingCfg,
      account,
      commandAuthorized: true,
    });
    expect(context).not.toBeNull();
    expect(context!.route.agentId).toBe("line-room-agent");
    expect(context!.route.matchedBy).toBe("binding.peer");
  });
});
