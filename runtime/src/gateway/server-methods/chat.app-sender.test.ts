import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MsgContext } from "../../auto-reply/templating.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { appConnectionMark } from "../server/ws-connection/app-credential-connect.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * `chat.send` from an Arc app's own connection is never the owner's message, and never a command, even where the
 * tenant names every sender an owner (`commands.ownerAllowFrom: ["*"]`). The reply pipeline's command check resolves
 * owner authority again from the context `chat.send` builds, so the REAL handler builds it here from a real app
 * client, and the REAL command check reads it. Only the reply pipeline itself is stubbed, to hand that context over.
 */

const state = vi.hoisted(() => ({
  transcriptPath: "",
  storePath: "",
  contexts: [] as MsgContext[],
  replyOptions: [] as Array<Record<string, unknown> | undefined>,
}));

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

// A chat the owner has run in, so the session's stamp is there to be lent.
vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: state.storePath,
      entry: { sessionId: "session-app-sender", sessionFile: state.transcriptPath, ownerAuthority: true },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: vi.fn(
    async (params: {
      ctx: MsgContext;
      replyOptions?: Record<string, unknown>;
      dispatcher: {
        sendFinalReply: (p: { text: string }) => boolean;
        markComplete: () => void;
        waitForIdle: () => Promise<void>;
      };
    }) => {
      state.contexts.push(params.ctx);
      state.replyOptions.push(params.replyOptions);
      params.dispatcher.sendFinalReply({ text: "ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

const { getAppCredentialStore } = await import("../../apps/app-credential.js");
const { resolveCommandAuthorization } = await import("../../auto-reply/command-auth.js");
const { chatHandlers } = await import("./chat.js");

const WILDCARD_OWNERS = { commands: { ownerAllowFrom: ["*"] } } as PlayerOneConfig;

function createContext(): GatewayRequestContext {
  return {
    broadcast: vi.fn(),
    nodeSendToSession: vi.fn(),
    agentRunSeq: new Map(),
    chatAbortControllers: new Map(),
    chatRunBuffers: new Map(),
    chatDeltaSentAt: new Map(),
    chatAbortedRuns: new Map(),
    removeChatRun: vi.fn(),
    dedupe: new Map(),
    registerToolEventRecipient: vi.fn(),
    logGateway: { warn: vi.fn(), debug: vi.fn(), info: vi.fn() },
  } as unknown as GatewayRequestContext;
}

function appClient() {
  const record = getAppCredentialStore().mint({
    ref: { source: "arc", name: "arc-live" },
    title: "Live arc",
    mintedByOwner: true,
  });
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: "player-one-app", mode: "app", displayName: "Live arc", version: "1", platform: "web" },
    },
    connId: "app-conn",
    // The mark the connect handler sets, from the credential an owner's device minted.
    internal: { app: appConnectionMark(record) },
  };
}

function pageClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.admin", "operator.read", "operator.write"],
      client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
    },
    connId: "page-conn",
  };
}

function writeOnlyDeviceClient() {
  return {
    connect: {
      minProtocol: 3,
      maxProtocol: 3,
      role: "operator",
      scopes: ["operator.read", "operator.write"],
      client: { id: "player-one-control-ui", mode: "ui", version: "1", platform: "web" },
    },
    connId: "write-only-conn",
  };
}

async function send(client: unknown, idempotencyKey: string, message: string): Promise<MsgContext> {
  const context = createContext();
  await chatHandlers["chat.send"]({
    params: { sessionKey: "agent:main:app-sender", message, idempotencyKey },
    respond: vi.fn() as never,
    req: { type: "req", id: idempotencyKey, method: "chat.send" },
    client: client as never,
    isWebchatConnect: () => false,
    context,
  });
  await vi.waitFor(() => {
    expect(state.contexts.length).toBeGreaterThan(0);
  });
  const ctx = state.contexts.at(-1);
  if (!ctx) {
    throw new Error("chat.send built no context");
  }
  return ctx;
}

describe("chat.send from an Arc app's connection", () => {
  let dir = "";

  beforeEach(() => {
    state.contexts.length = 0;
    state.replyOptions.length = 0;
    setPlayerOneDbPathForTests(":memory:");
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-app-sender-"));
    state.transcriptPath = path.join(dir, "session.jsonl");
    state.storePath = path.join(dir, "sessions.json");
    fs.writeFileSync(
      state.transcriptPath,
      `${JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: "session-app-sender", timestamp: new Date(0).toISOString(), cwd: "/tmp" })}\n`,
      "utf-8",
    );
  });

  afterEach(() => {
    setPlayerOneDbPathForTests(null);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // An app on this installation is the operator (Frank, 24 Nov 2026, 23:02-23:03): its chat.send is the owner's, and
  // its text may be a command, exactly as the person's own page's is (the control below).
  // So for a harness agent's "Let my agents use it" switch (A-1127-11) an app's send is a person's own chat too: an
  // install's own apps are its owner's and trusted like his own hand (Frank, 26 Nov 2026; `isPersonsOwnChatTurn`).
  it("is the owner's, and its text may command, as the person's own page is", async () => {
    const ctx = await send(appClient(), "app-send-1", "/config set gateway.mode open");
    expect(ctx.SenderIsApp).toBeUndefined();
    expect(ctx.SessionOwnerAuthority).toBe(true);
    expect(ctx.CommandAuthorized).toBe(true);
    expect(resolveCommandAuthorization({ ctx, cfg: WILDCARD_OWNERS, commandAuthorized: true }).senderIsOwner).toBe(
      true,
    );
    expect(ctx.InputProvenance).toMatchObject({ origin: "operator" });
    expect(state.replyOptions.at(-1)?.midTurnSteer).toBeDefined();
  });

  it("is the control: the person's own page, on the same chat and the same owner list, is the owner", async () => {
    const ctx = await send(pageClient(), "page-send-1", "/config set gateway.mode open");
    expect(ctx.SenderIsApp).toBeUndefined();
    expect(ctx.SessionOwnerAuthority).toBe(true);
    expect(ctx.CommandAuthorized).toBe(true);
    expect(state.replyOptions.at(-1)?.midTurnSteer).toBeDefined();
    expect(resolveCommandAuthorization({ ctx, cfg: WILDCARD_OWNERS, commandAuthorized: true }).senderIsOwner).toBe(
      true,
    );
  });

  it("keeps a write-only device connection non-owner and stamped api on an owner-stamped chat", async () => {
    const ctx = await send(writeOnlyDeviceClient(), "write-only-send-1", "/config set gateway.mode open");
    expect(ctx.SessionOwnerAuthority).toBeUndefined();
    expect(ctx.SenderIsExternalUser).toBe(true);
    expect(ctx.CommandAuthorized).toBe(false);
    expect(ctx.InputProvenance).toMatchObject({ kind: "external_user", sourceChannel: "webchat", origin: "api" });
    const auth = resolveCommandAuthorization({ ctx, cfg: WILDCARD_OWNERS, commandAuthorized: false });
    expect(auth.senderIsOwner).toBe(false);
    expect(auth.ownerAuthoritySource).toBe("none");
    expect(auth.isAuthorizedSender).toBe(false);
  });
});
