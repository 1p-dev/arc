import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HaltedInput } from "../../agents/halted-inputs.js";
import { setResumedInputDelivery } from "../../agents/session-input/resumed-inputs.js";
import type { DeliverSessionInputParams } from "../../agents/session-input/types.js";
import type { MsgContext } from "../../auto-reply/templating.js";
import { getSessionEntry, mutateSessionStoreEntry } from "../../config/sessions/store.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { setPlayerOneDbPathForTests } from "../../player-one-db/database.js";
import { ADMIN_SCOPE, WRITE_SCOPE } from "../method-scopes.js";
import { liftSessionHalt } from "../session-lifecycle-state.js";
import type { GatewayRequestContext } from "./types.js";

/**
 * Arc lane F review, re-check 2: a halt was lifted only by a teammate message
 * from the session's own manager that started its turn. The operator's own
 * message in the halted session's chat left it marked, so the resumed session
 * read as ended to the label takeover whenever it was idle. The operator's
 * message lifts it at `chat.send`'s door, the one place the sender is known to
 * be the operator; a manager's message steered into a running turn lifts it
 * too, unless that manager is itself halted.
 */

const state = vi.hoisted(() => ({
  sessionId: "session-halt-lift",
  transcriptPath: "",
  storePath: "",
  /** Holds the operator's dispatch open while set, as a turn that is still running does. */
  dispatchGate: undefined as Promise<void> | undefined,
}));

vi.mock("../../chat-catalog/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat-catalog/store.js")>()),
  recordExternalUserActivity: vi.fn(),
}));

vi.mock("../session-utils.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../session-utils.js")>();
  const store = await import("../../config/sessions/store.js");
  return {
    ...original,
    // The row as the store on disk holds it, so the halt is read and lifted for real.
    loadSessionEntry: (rawKey: string) => ({
      cfg: { session: { mainKey: "main" } },
      storePath: state.storePath,
      entry: store.getSessionEntry(state.storePath, rawKey),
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
      params.replyOptions?.onAgentRunStart?.(params.replyOptions.runId ?? "run-1");
      await state.dispatchGate;
      params.dispatcher.sendFinalReply({ text: "ok" });
      params.dispatcher.markComplete();
      await params.dispatcher.waitForIdle();
      return { ok: true };
    },
  ),
}));

const { chatHandlers } = await import("./chat.js");

const MAIN = "agent:main:main";
const LEAD = "agent:main:subagent:lead";
const WORKER = "agent:main:subagent:worker";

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

async function sendChatTurn(params: { sessionKey: string; idempotencyKey: string; scopes: string[] }) {
  const context = createContext();
  await chatHandlers["chat.send"]({
    params: { sessionKey: params.sessionKey, message: "Please carry on.", idempotencyKey: params.idempotencyKey },
    respond: vi.fn() as never,
    req: { type: "req", id: params.idempotencyKey, method: "chat.send" },
    client: { connect: { scopes: params.scopes } } as never,
    isWebchatConnect: () => false,
    context,
  });
  await vi.waitFor(() => {
    expect(context.dedupe.has(`chat:${params.idempotencyKey}`)).toBe(true);
  });
}

async function seedRow(sessionKey: string, fields: Partial<SessionEntry>): Promise<void> {
  await mutateSessionStoreEntry({
    storePath: state.storePath,
    sessionKey,
    mutate: () => ({
      sessionId: `${state.sessionId}-${sessionKey}`,
      sessionFile: state.transcriptPath,
      updatedAt: 1,
      ...fields,
    }),
  });
}

const haltedAtOf = (sessionKey: string) => getSessionEntry(state.storePath, sessionKey)?.haltedAt;

describe("a halt is lifted", () => {
  let fixtureDir = "";

  beforeEach(async () => {
    setPlayerOneDbPathForTests(":memory:");
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-halt-lift-"));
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
    await seedRow(MAIN, {});
    await seedRow(LEAD, { spawnedBy: MAIN });
    await seedRow(WORKER, { spawnedBy: LEAD, status: "killed", haltedAt: 900, haltedBy: MAIN });
  });

  afterEach(() => {
    setPlayerOneDbPathForTests(null);
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("by the operator's own message in the halted session's chat, though another session stopped it", async () => {
    await sendChatTurn({ sessionKey: WORKER, idempotencyKey: "operator-1", scopes: [ADMIN_SCOPE] });
    await vi.waitFor(() => {
      expect(haltedAtOf(WORKER)).toBeUndefined();
    });
    expect(getSessionEntry(state.storePath, WORKER)?.haltedBy).toBeUndefined();
  });

  // Hostile: every internal re-entry shares a write-scoped connection, and is
  // not the operator.
  it("not by a message on a write-scoped connection", async () => {
    await sendChatTurn({ sessionKey: WORKER, idempotencyKey: "internal-1", scopes: [WRITE_SCOPE] });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(haltedAtOf(WORKER)).toBe(900);
  });

  it("by its own manager's message steered into its running turn", async () => {
    await expect(liftSessionHalt({ sessionKey: WORKER, from: { sessionKey: LEAD } })).resolves.toBe(true);
    expect(haltedAtOf(WORKER)).toBeUndefined();
  });

  it("not by its own manager's message while that manager is itself halted", async () => {
    await seedRow(LEAD, { spawnedBy: MAIN, haltedAt: 900, haltedBy: MAIN });
    await expect(liftSessionHalt({ sessionKey: WORKER, from: { sessionKey: LEAD } })).resolves.toBe(false);
    expect(haltedAtOf(WORKER)).toBe(900);
  });

  it("not by the stopper above, which is not its own manager", async () => {
    await expect(liftSessionHalt({ sessionKey: WORKER, from: { sessionKey: MAIN } })).resolves.toBe(false);
    expect(haltedAtOf(WORKER)).toBe(900);
  });
});

// A-1125-49, the Arc lead: what others wrote while a session was halted comes after the operator's own message that
// resumes it, never before. The operator's message is dispatched at `chat.send`'s door, outside the queue the held
// messages go back on, so they are queued only once its dispatch has ended.
describe("messages held while halted, when the operator resumes the session", () => {
  let fixtureDir = "";
  let delivered: DeliverSessionInputParams[] = [];
  let unset: (() => void) | undefined;
  const held: HaltedInput = {
    idempotencyKey: "ops-1",
    queuedAt: 950,
    from: "agent:ops:main",
    preview: "Status?",
    input: { text: "Status?" },
    afterHalt: true,
  };

  beforeEach(async () => {
    setPlayerOneDbPathForTests(":memory:");
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-chat-halt-held-"));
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
    await seedRow(MAIN, {});
    await seedRow(LEAD, { spawnedBy: MAIN });
    await seedRow(WORKER, { spawnedBy: LEAD, haltedAt: 900, haltedBy: LEAD, haltedInputs: [held] });
    delivered = [];
    unset = setResumedInputDelivery(async (params) => {
      delivered.push(params);
      return { deliveryId: "d-1", status: "queued" };
    });
  });

  afterEach(() => {
    unset?.();
    state.dispatchGate = undefined;
    setPlayerOneDbPathForTests(null);
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  });

  it("are queued only after the operator's message has been dispatched, never before it", async () => {
    let endTurn!: () => void;
    state.dispatchGate = new Promise<void>((resolve) => {
      endTurn = resolve;
    });
    const context = createContext();
    await chatHandlers["chat.send"]({
      params: { sessionKey: WORKER, message: "Carry on.", idempotencyKey: "operator-held-1" },
      respond: vi.fn() as never,
      req: { type: "req", id: "operator-held-1", method: "chat.send" },
      client: { connect: { scopes: [ADMIN_SCOPE] } } as never,
      isWebchatConnect: () => false,
      context,
    });

    // The halt is lifted at the door, while the operator's turn is still running: nothing is queued yet.
    await vi.waitFor(() => {
      expect(haltedAtOf(WORKER)).toBeUndefined();
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(delivered).toEqual([]);
    // Kept on the row meanwhile, not only in memory: a restart during the operator's turn loses nothing.
    expect(getSessionEntry(state.storePath, WORKER)?.haltedInputs?.map((item) => item.idempotencyKey)).toEqual([
      "ops-1",
    ]);

    endTurn();
    await vi.waitFor(() => {
      expect(delivered.map((params) => params.idempotencyKey)).toEqual([`resumed:${WORKER}:ops-1`]);
    });
    expect(delivered[0]).toMatchObject({ sessionKey: WORKER, steerMode: "defer", input: { text: "Status?" } });
    await vi.waitFor(() => {
      expect(getSessionEntry(state.storePath, WORKER)?.haltedInputs).toBeUndefined();
    });
  });
});
