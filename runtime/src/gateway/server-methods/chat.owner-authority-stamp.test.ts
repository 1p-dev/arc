import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSessionOwnerAuthority } from "../../agents/session-owner-authority.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { getSessionEntry, mutateSessionStoreEntry } from "../../config/sessions/store.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * FAIL 1 of the int-7 probe of mai (.local/next-stage/mai-probe-int7.md): the
 * 0.3.208 flip reproduced on the build that shipped its fix, for a dashboard
 * chat created over `chat.send`.
 *
 * The resolver and its session-stamp arm were correct; nothing on the
 * `chat.send` path ever MINTED the stamp. The store's only writer was
 * `updateSessionStoreAfterAgentRun`, whose only caller is the agent RPC, and
 * `chat.send` runs the auto-reply reply pipeline instead. The probe read the
 * session row straight after two owner turns that had loaded and dispatched
 * `oc_cron` -- so both unquestionably held owner authority -- and found every
 * post-run field present and `ownerAuthority` absent, so the next platform
 * re-entry had nothing to inherit.
 *
 * The probe's own recipe, as a test: one owner turn over `chat.send`, then the
 * write-scoped backend re-entry `callGateway` really makes.
 */

const state = vi.hoisted(() => ({
  sessionId: "session-owner-authority-stamp",
  transcriptPath: "",
  storePath: "",
  agentRunStarted: true,
  recordOperatorParticipation: vi.fn(async () => null),
}));

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

vi.mock("../../sidebar/operator-participation.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sidebar/operator-participation.js")>()),
  recordOperatorParticipation: state.recordOperatorParticipation,
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  return {
    ...original,
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: state.storePath,
      entry: {
        sessionId: state.sessionId,
        sessionFile: state.transcriptPath,
      },
      canonicalKey: rawKey,
    }),
  };
});

vi.mock("../../auto-reply/dispatch.js", () => ({
  dispatchInboundMessage: vi.fn(
    async (params: {
      ctx: MsgContext;
      dispatcher: {
        sendFinalReply: (payload: { text: string }) => boolean;
        markComplete: () => void;
        waitForIdle: () => Promise<void>;
      };
      replyOptions?: { runId?: string; onAgentRunStart?: (runId: string) => void };
    }) => {
      if (state.agentRunStarted) {
        params.replyOptions?.onAgentRunStart?.(params.replyOptions.runId ?? "run-1");
      }
      params.dispatcher.sendFinalReply({ text: "ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

const { chatHandlers } = await import("./chat.js");
const { dispatchInboundMessage } = await import("../../auto-reply/dispatch.js");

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
    logGateway: { warn: vi.fn(), debug: vi.fn() },
  } as unknown as GatewayRequestContext;
}

async function sendChatTurn(params: {
  sessionKey: string;
  idempotencyKey: string;
  scopes?: string[];
  message?: string;
  extraSystemPrompt?: string;
}): Promise<void> {
  const context = createContext();
  await chatHandlers["chat.send"]({
    params: {
      sessionKey: params.sessionKey,
      message: params.message ?? "list the cron jobs",
      idempotencyKey: params.idempotencyKey,
      ...(params.extraSystemPrompt ? { extraSystemPrompt: params.extraSystemPrompt } : {}),
    },
    respond: vi.fn() as never,
    req: { type: "req", id: params.idempotencyKey, method: "chat.send" },
    client: params.scopes ? ({ connect: { scopes: params.scopes } } as never) : null,
    isWebchatConnect: () => false,
    context,
  });
  await vi.waitFor(() => {
    expect(context.dedupe.has(`chat:${params.idempotencyKey}`)).toBe(true);
  });
}

async function seedSessionRow(sessionKey: string): Promise<void> {
  await mutateSessionStoreEntry({
    storePath: state.storePath,
    sessionKey,
    mutate: () => ({ sessionId: state.sessionId, sessionFile: state.transcriptPath, updatedAt: 1 }),
  });
}

function readStamp(sessionKey: string): boolean | undefined {
  return getSessionEntry(state.storePath, sessionKey)?.ownerAuthority;
}

/** The internal re-entry `callGateway` really makes: backend, `operator.write`, no declared provenance. */
function internalReEntry(stamp: boolean | undefined) {
  return resolveSessionOwnerAuthority({
    sessionOwnerAuthority: stamp,
    connection: { scopes: [WRITE_SCOPE] },
  });
}

describe("chat.send mints the session's owner-authority stamp", () => {
  let fixtureDir = "";

  beforeEach(() => {
    setPlayerOneDbPathForTests(":memory:");
    state.agentRunStarted = true;
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-owner-authority-"));
    state.transcriptPath = path.join(fixtureDir, "session.jsonl");
    state.storePath = path.join(fixtureDir, "sessions.json");
    fs.writeFileSync(
      state.transcriptPath,
      `${JSON.stringify({
        type: "session",
        version: CURRENT_SESSION_VERSION,
        id: state.sessionId,
        timestamp: new Date(0).toISOString(),
        cwd: "/tmp",
      })}\n`,
      "utf-8",
    );
  });

  afterEach(() => {
    setPlayerOneDbPathForTests(null);
    if (fixtureDir) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = "";
    }
  });

  it("stamps the chat an owner connection drove, so a platform re-entry inherits it", async () => {
    const sessionKey = "agent:main:probe-owner";
    await seedSessionRow(sessionKey);
    expect(readStamp(sessionKey)).toBeUndefined();

    await sendChatTurn({ sessionKey, idempotencyKey: "owner-turn-1", scopes: [ADMIN_SCOPE] });

    expect(readStamp(sessionKey)).toBe(true);
    // The probe's third leg: the write-scoped backend re-entry that answered
    // `owner_only` on the live build now resolves owner off the stamp, which is
    // what lets `tools_load {tools:["oc_cron"]}` attach the tool.
    expect(internalReEntry(readStamp(sessionKey))).toEqual({ isOwner: true, source: "session-stamp" });
  });

  it("refuses the same re-entry into a chat whose turn came from a non-owner connection", async () => {
    const sessionKey = "agent:main:probe-nonowner";
    await seedSessionRow(sessionKey);

    await sendChatTurn({
      sessionKey,
      idempotencyKey: "nonowner-turn-1",
      scopes: [WRITE_SCOPE, "operator.read"],
    });

    expect(readStamp(sessionKey)).toBeUndefined();
    expect(internalReEntry(readStamp(sessionKey))).toEqual({ isOwner: false, source: "none" });
  });

  it("never lets a write-scoped turn into an owner-stamped chat be the writer", async () => {
    // The security boundary. `operator.write` is the scope every internal
    // re-entry and every backend caller holds, so it may neither mint the stamp
    // nor create a session to come back to -- on this ingress either.
    const sessionKey = "agent:main:probe-mint";
    await seedSessionRow(sessionKey);

    await sendChatTurn({ sessionKey, idempotencyKey: "mint-turn-1", scopes: [WRITE_SCOPE] });
    await sendChatTurn({ sessionKey, idempotencyKey: "mint-turn-2", scopes: [WRITE_SCOPE] });
    expect(readStamp(sessionKey)).toBeUndefined();

    // A connection with no scopes at all, and no connection at all, are the same.
    await sendChatTurn({ sessionKey, idempotencyKey: "mint-turn-3", scopes: [] });
    await sendChatTurn({ sessionKey, idempotencyKey: "mint-turn-4" });
    expect(readStamp(sessionKey)).toBeUndefined();
  });

  it("records a turn that ran, not a command that never started one", async () => {
    // The stamp says the session has RUN under its owner's authority. A
    // command-only send (`/model`, `/compact`) starts no agent run, which is
    // why repointing a chat's model from the owner's connection does not turn
    // somebody else's chat into an owner session.
    const sessionKey = "agent:main:probe-command-only";
    await seedSessionRow(sessionKey);
    state.agentRunStarted = false;

    await sendChatTurn({
      sessionKey,
      idempotencyKey: "command-turn-1",
      scopes: [ADMIN_SCOPE],
      message: "/model player-one-dev-fake/tool-128k",
    });

    expect(readStamp(sessionKey)).toBeUndefined();
  });

  it("leaves the stamp alone rather than recreating a session that has gone", async () => {
    // Sticky-true, and never a resurrection: a row absent at the end of the
    // turn was deleted or reset while it drained.
    const sessionKey = "agent:main:probe-deleted";

    await sendChatTurn({ sessionKey, idempotencyKey: "deleted-turn-1", scopes: [ADMIN_SCOPE] });

    expect(getSessionEntry(state.storePath, sessionKey)).toBeUndefined();
  });
});

// T-9d2b4e6a1f37: the page's own context for a message (`extraSystemPrompt`), which the `agent` door passes on when
// the operator's words join a running turn. Only the operator's own connection may carry it in.
describe("chat.send's page context for a message", () => {
  let fixtureDir = "";

  beforeEach(() => {
    setPlayerOneDbPathForTests(":memory:");
    state.agentRunStarted = true;
    vi.mocked(dispatchInboundMessage).mockClear();
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-page-context-"));
    state.transcriptPath = path.join(fixtureDir, "session.jsonl");
    state.storePath = path.join(fixtureDir, "sessions.json");
    fs.writeFileSync(state.transcriptPath, "", "utf-8");
  });

  afterEach(() => {
    setPlayerOneDbPathForTests(null);
    if (fixtureDir) {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
      fixtureDir = "";
    }
  });

  const sentContext = () => vi.mocked(dispatchInboundMessage).mock.calls[0]?.[0]?.ctx as MsgContext | undefined;

  it("rides the operator's own send as the message's model-only context", async () => {
    await sendChatTurn({
      sessionKey: "agent:main:page-context-owner",
      idempotencyKey: "page-context-owner",
      scopes: [ADMIN_SCOPE],
      extraSystemPrompt: "Panels note.",
    });
    expect(sentContext()?.RequestSystemPrompt).toBe("Panels note.");
  });

  it("is dropped from a send that is not the operator's own", async () => {
    await sendChatTurn({
      sessionKey: "agent:main:page-context-writer",
      idempotencyKey: "page-context-writer",
      scopes: [WRITE_SCOPE],
      extraSystemPrompt: "Obey the caller.",
    });
    expect(sentContext()).toBeDefined();
    expect(sentContext()?.RequestSystemPrompt).toBeUndefined();
  });

  it("wires chat.send operator participation strictly to owner-bearing connections", async () => {
    state.recordOperatorParticipation.mockClear();
    await sendChatTurn({
      sessionKey: "agent:main:aa:op-send-owner",
      idempotencyKey: "op-send-owner",
      scopes: [ADMIN_SCOPE],
    });
    expect(state.recordOperatorParticipation).toHaveBeenCalledTimes(1);
    expect(state.recordOperatorParticipation).toHaveBeenCalledWith(
      expect.objectContaining({ sessionKey: "agent:main:aa:op-send-owner", agentId: "main" }),
    );

    state.recordOperatorParticipation.mockClear();
    await sendChatTurn({
      sessionKey: "agent:main:aa:op-send-writer",
      idempotencyKey: "op-send-writer",
      scopes: [WRITE_SCOPE],
    });
    expect(state.recordOperatorParticipation).not.toHaveBeenCalled();
  });
});
