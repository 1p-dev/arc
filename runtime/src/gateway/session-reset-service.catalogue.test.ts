import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent/core/session-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A reset chat can be moved to Trash (roll 120, mai).
 *
 * `sessions.reset` gives a chat a new session id. Only the passthrough reset
 * moved the chat's catalogue row with it; every other chat's row kept the old
 * id until the chat's next model call caught it up (the usage self-heal on
 * `llm_output`). A coding-harness chat makes no such call, so its row stayed
 * on the old id for good, through any number of turns, and `trash.move`
 * refused it: "The chat changed while the operation was running"
 * (`trash_generation_conflict`). Three closed harness chats in mai's test
 * project were left that way.
 *
 * Real here: the reset, the session store, the chat catalogue and Trash, each
 * in a temp state directory, and the `trash.move` handler. Doubled: only the
 * harness runtime the reset and the Trash ask to stop, which has nothing
 * running.
 */

const acp = vi.hoisted(() => ({
  cancelSession: vi.fn(async (_params: Record<string, unknown>) => {}),
  closeSession: vi.fn(async (_params: Record<string, unknown>) => {}),
  endSessionWork: vi.fn((_sessionKey: string, _why: string) => {}),
}));

vi.mock("../acp/control-plane/manager.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../acp/control-plane/manager.js")>()),
  getAcpSessionManager: () => acp,
}));

import { sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { createEndpoint, getEndpointById } from "../infra/webhook-endpoints.js";
import { closeOrchestrationDb, setOrchestrationDbPathForTests } from "../player-one-db/orchestration-store.js";
import { insertSeatKeyRow } from "../seat-keys/store.js";
import { ensureAppendableSession } from "../sessions/chat-append-session.js";
import { writeSessionTarget } from "../sessions/session-target-store.js";
import { createSessionTarget } from "../sessions/session-target.js";
import { getTrashItem } from "../trash/store.js";
import { forgetStickyAccountsForTests, rememberStickyAccount, stickyAccountOf } from "./harness-pool/sticky.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import { trashHandlers } from "./server-methods/trash.js";
import { performGatewaySessionReset } from "./session-reset-service.js";
import { loadSessionEntry } from "./session-utils.lookup.js";

const HARNESS_CHAT = "agent:claude:acp:a9378f60-7578-4a9f-8906-1146cfb7d6e1";

let tempRoot = "";
let previousStateDir: string | undefined;

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-reset-trash-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  setOrchestrationDbPathForTests(path.join(stateDir, "orchestration.db"));
  clearConfigCache();
  acp.cancelSession.mockClear();
  acp.closeSession.mockClear();
  acp.endSessionWork.mockClear();
});

afterEach(() => {
  forgetStickyAccountsForTests();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

function catalogueSessionId(sessionKey: string): string | undefined {
  const row = getChatCatalogDb().prepare("SELECT sessionId FROM session_index WHERE sessionKey = ?").get(sessionKey) as
    | { sessionId: string }
    | undefined;
  return row?.sessionId;
}

function storedSessionId(sessionKey: string): string | undefined {
  return loadSessionEntry(sessionKey).entry?.sessionId;
}

/** A harness chat as a start leaves it: its session, its transcript, and a catalogue row naming that generation. */
async function startHarnessChat(sessionKey: string): Promise<string> {
  const { sessionId } = await ensureAppendableSession(sessionKey);
  const { storePath } = loadSessionEntry(sessionKey);
  await SessionStore.mutate(storePath, sessionKey, (existing) =>
    existing
      ? {
          ...existing,
          acp: {
            backend: "acpx",
            agent: "claude",
            runtimeSessionName: "runtime:roll120",
            mode: "persistent",
            state: "idle",
            lastActivityAt: Date.now(),
          },
        }
      : undefined,
  );
  sessionIndexOnStart({ sessionKey, sessionId, agentId: "claude" });
  return sessionId;
}

/** One harness turn: its rows go into the transcript, and nothing of it runs a model hook. */
async function harnessTurn(sessionKey: string, text: string): Promise<void> {
  const { filePath } = await ensureAppendableSession(sessionKey);
  const manager = SessionManager.open(filePath);
  manager.appendMessage({ role: "user", content: text, timestamp: Date.now() } as never);
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "ready" }],
    api: "anthropic-messages",
    provider: "claude-code",
    model: "default",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    stopReason: "stop",
    timestamp: Date.now(),
  } as never);
}

async function reset(sessionKey: string): Promise<string> {
  const result = await performGatewaySessionReset({ key: sessionKey, reason: "reset", commandSource: "test" });
  if (!result.ok) {
    throw new Error(`reset refused: ${JSON.stringify(result.error)}`);
  }
  return result.entry.sessionId;
}

async function trashCall(method: "trash.move" | "trash.restore", sessionKey: string) {
  let response: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
  await (trashHandlers[method] as (options: Record<string, unknown>) => Promise<void>)({
    params: { type: "chat", key: sessionKey },
    respond(ok: boolean, payload?: unknown, error?: unknown) {
      response = { ok, payload, error };
    },
  });
  return response;
}

async function moveToTrash(sessionKey: string) {
  return await trashCall("trash.move", sessionKey);
}

describe("a reset chat and Trash (roll 120)", () => {
  it("moves its catalogue row with the reset, so after a turn trash.move takes it", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "say ready");

    const next = await reset(HARNESS_CHAT);
    expect(next).not.toBe(first);
    expect(storedSessionId(HARNESS_CHAT)).toBe(next);
    // Before the fix the row still named `first` here, and after the turn below.
    expect(catalogueSessionId(HARNESS_CHAT)).toBe(next);
    expect(acp.closeSession).toHaveBeenCalledWith(expect.objectContaining({ sessionKey: HARNESS_CHAT }));

    await harnessTurn(HARNESS_CHAT, "say ready again");
    expect(catalogueSessionId(HARNESS_CHAT)).toBe(next);

    const moved = await moveToTrash(HARNESS_CHAT);
    // Before the fix: `trash_generation_conflict`.
    expect(JSON.stringify(moved)).not.toContain("trash_generation_conflict");
    expect(moved).toMatchObject({ ok: true, payload: { moved: true } });
    expect(getTrashItem("chat", HARNESS_CHAT)?.snapshot).toMatchObject({ currentSessionId: next });
  });

  it("mends a row an earlier reset left behind, which is how mai's stuck chats clear", async () => {
    await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "say ready");
    // The state roll 120 left: the store moved on, the row did not.
    getChatCatalogDb()
      .prepare("UPDATE session_index SET sessionId = ? WHERE sessionKey = ?")
      .run("left-behind-generation", HARNESS_CHAT);
    expect(JSON.stringify(await moveToTrash(HARNESS_CHAT))).toContain("trash_generation_conflict");

    const next = await reset(HARNESS_CHAT);
    expect(catalogueSessionId(HARNESS_CHAT)).toBe(next);
    // The new generation has no turn yet, so no transcript: Trash answers with
    // the already-absent route, which the sidebar's Delete finishes
    // (`ui/src/lib/chat-trash.ts`), not with the conflict.
    const moved = await moveToTrash(HARNESS_CHAT);
    expect(JSON.stringify(moved)).not.toContain("trash_generation_conflict");
    expect(moved).toMatchObject({
      ok: true,
      payload: { moved: false, alreadyAbsent: true, alreadyAbsentKeys: [HARNESS_CHAT] },
    });
  });
});

/**
 * A reset of a chat in the Trash is refused, on every reset path (`trash/chat-in-trash.ts`). It used to go through: the
 * Trash kept the chat hidden, but the store moved to a new generation and the trashed one was archived, so the chat
 * could never be restored (`trash_restore_runtime_generation_conflict`; found by the roll 120 fix lane, 40cf5b4b76).
 */
describe("a reset of a chat in the Trash", () => {
  function clearHarnessCalls(): void {
    acp.cancelSession.mockClear();
    acp.closeSession.mockClear();
    acp.endSessionWork.mockClear();
  }

  function expectRefused(result: Awaited<ReturnType<typeof performGatewaySessionReset>>): void {
    expect(result).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: "INVALID_REQUEST",
        message: expect.stringContaining("Restore the chat from the Trash first"),
        details: { code: "chat_in_trash" },
      }),
    });
  }

  it("is refused with the way out before anything runs, and the chat restores and then resets", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "say ready");
    expect(await moveToTrash(HARNESS_CHAT)).toMatchObject({ ok: true, payload: { moved: true } });
    clearHarnessCalls();

    expectRefused(await performGatewaySessionReset({ key: HARNESS_CHAT, reason: "reset", commandSource: "test" }));
    // Nothing ran: no harness cleanup, and the store and the Trash still name the trashed generation.
    expect(acp.cancelSession).not.toHaveBeenCalled();
    expect(acp.closeSession).not.toHaveBeenCalled();
    expect(storedSessionId(HARNESS_CHAT)).toBe(first);
    expect(getTrashItem("chat", HARNESS_CHAT)?.snapshot).toMatchObject({ currentSessionId: first });

    expect(await trashCall("trash.restore", HARNESS_CHAT)).toMatchObject({ ok: true, payload: { restored: true } });
    const next = await reset(HARNESS_CHAT);
    expect(next).not.toBe(first);
    expect(catalogueSessionId(HARNESS_CHAT)).toBe(next);
  });

  it("is refused under the store's lock when the chat goes to the Trash while the reset's cleanup runs", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "say ready");
    acp.cancelSession.mockImplementationOnce(async () => {
      expect(await moveToTrash(HARNESS_CHAT)).toMatchObject({ ok: true, payload: { moved: true } });
    });

    expectRefused(await performGatewaySessionReset({ key: HARNESS_CHAT, reason: "reset", commandSource: "test" }));
    expect(storedSessionId(HARNESS_CHAT)).toBe(first);
    expect(await trashCall("trash.restore", HARNESS_CHAT)).toMatchObject({ ok: true, payload: { restored: true } });
  });

  it("resets a newer chat on the same key, which is not the one the Trash holds", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "say ready");
    expect(await moveToTrash(HARNESS_CHAT)).toMatchObject({ ok: true, payload: { moved: true } });
    // As an import after the old chat went to the Trash leaves it: the key's store names a generation of its own.
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    await SessionStore.mutate(storePath, HARNESS_CHAT, (existing) =>
      existing ? { ...existing, sessionId: "imported-generation" } : undefined,
    );

    const next = await reset(HARNESS_CHAT);
    expect(next).not.toBe("imported-generation");
    expect(getTrashItem("chat", HARNESS_CHAT)?.snapshot).toMatchObject({ currentSessionId: first });
  });
});

describe("a reset harness chat's account pin", () => {
  it("drops harnessAccounts and forgets in-memory sticky accounts while preserving harnessKeys across performGatewaySessionReset", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    const keys = [{ itemId: "item-1", env: "P1_KEY_FILE_DEPLOY_TOKEN", label: "Deploy token" }];
    const pin = { anthropic: { profileId: "anthropic:d4", at: Date.now() } };
    await SessionStore.update(storePath, HARNESS_CHAT, async () => ({
      harnessKeys: keys,
      harnessAccounts: pin,
    }));
    const now = Date.now();
    await insertSeatKeyRow({
      keyId: "ak_reset_session",
      claimId: "claim-reset-session",
      resource: "harness:claude",
      sessionKey: HARNESS_CHAT,
      agentId: "claude",
      projectId: "proj-1",
      vaultItemId: "vault-1",
      createdAt: now,
      expiresAt: now + 60_000,
    });
    rememberStickyAccount("ak_reset_session", "anthropic", "anthropic:d4");
    rememberStickyAccount("ak_reset_session", "anthropic", "anthropic:d4", "conv-old");
    rememberStickyAccount("ak_other_session", "anthropic", "anthropic:d2");
    expect(loadSessionEntry(HARNESS_CHAT).entry?.harnessAccounts).toEqual(pin);

    const next = await reset(HARNESS_CHAT);
    expect(next).not.toBe(first);
    const after = loadSessionEntry(HARNESS_CHAT).entry;
    expect(after?.harnessAccounts).toBeUndefined();
    expect(after?.harnessKeys).toEqual(keys);
    expect(stickyAccountOf("ak_reset_session", "anthropic")).toBeUndefined();
    expect(stickyAccountOf("ak_reset_session", "anthropic", "conv-old")).toBeUndefined();
    expect(stickyAccountOf("ak_other_session", "anthropic")).toBe("anthropic:d2");
  });
});

describe("pending run_notice endpoints on reset and Trash", () => {
  function mintNotice(sessionKey: string) {
    return createEndpoint({
      kind: "session_notice",
      target: { sessionKey },
      source: "agent",
      owner: "claude",
      creator: "claude",
      auth: { mode: "path" },
      oneShot: true,
      contentTypes: ["application/json"],
      maxBytes: 4096,
      expiresAt: Date.now() + 6 * 60 * 60_000,
    });
  }

  it("revokes pending run_notice endpoints as run_terminated when a chat is reset", async () => {
    await startHarnessChat(HARNESS_CHAT);
    const own1 = mintNotice(HARNESS_CHAT);
    const own2 = mintNotice(HARNESS_CHAT);
    const other = mintNotice("agent:claude:acp:other-session");

    await reset(HARNESS_CHAT);

    expect(getEndpointById(own1.id)).toMatchObject({ revokedReason: "run_terminated" });
    expect(getEndpointById(own2.id)).toMatchObject({ revokedReason: "run_terminated" });
    expect(getEndpointById(other.id)?.revokedAt).toBeNull();
  });

  it("revokes pending run_notice endpoints as run_terminated when a chat is moved to Trash", async () => {
    await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "say ready");
    const own = mintNotice(HARNESS_CHAT);
    const other = mintNotice("agent:claude:acp:other-session");

    expect(await moveToTrash(HARNESS_CHAT)).toMatchObject({ ok: true, payload: { moved: true } });

    expect(getEndpointById(own.id)).toMatchObject({ revokedReason: "run_terminated" });
    expect(getEndpointById(other.id)?.revokedAt).toBeNull();
  });
});

describe("session target preservation across reset and repoint", () => {
  const NATIVE_CHAT = "agent:main:chat:bound-native-reset";

  function mustTarget(input: Parameters<typeof createSessionTarget>[0]) {
    const result = createSessionTarget(input);
    if (!result.ok) {
      throw new Error(`Expected valid session target: ${result.code} (${result.error})`);
    }
    return result.target;
  }

  async function callRepoint(params: Record<string, unknown>) {
    let outcome: { ok: boolean; payload?: unknown; error?: unknown } | undefined;
    await sessionsHandlers["sessions.repoint"]({
      req: { id: "repoint-test" } as never,
      params,
      respond: (ok, payload, error) => {
        outcome = { ok, payload, error };
      },
      context: { broadcast: () => {}, getSessionEventSubscriberConnIds: () => new Set() } as never,
      client: null,
      isWebchatConnect: () => false,
    });
    return outcome;
  }

  it("preserves verified sessionTarget and ACP metadata across performGatewaySessionReset while rejecting stale generation writes", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    const target = mustTarget({
      sessionKey: HARNESS_CHAT,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 100,
    });
    expect(
      await writeSessionTarget({
        sessionKey: HARNESS_CHAT,
        expectedSessionId: first,
        target,
        storePath,
      }),
    ).toEqual({ ok: true, target, created: true });

    const next = await reset(HARNESS_CHAT);
    expect(next).not.toBe(first);
    const after = loadSessionEntry(HARNESS_CHAT).entry;
    expect(after?.sessionTarget).toEqual(target);
    expect(after?.acp?.agent).toBe("claude");

    // Late writer holding the pre-reset sessionId is still refused by CAS.
    expect(
      await writeSessionTarget({
        sessionKey: HARNESS_CHAT,
        expectedSessionId: first,
        target,
        storePath,
      }),
    ).toMatchObject({ ok: false, code: "session_id_mismatch" });
  });

  it("preserves verified native sessionTarget on reset and keeps legacy absent sessions absent", async () => {
    const { sessionId: nativeFirst } = await ensureAppendableSession(NATIVE_CHAT);
    const { storePath } = loadSessionEntry(NATIVE_CHAT);
    const nativeTarget = mustTarget({ sessionKey: NATIVE_CHAT, kind: "native", recordedAt: 120 });
    expect(
      await writeSessionTarget({
        sessionKey: NATIVE_CHAT,
        expectedSessionId: nativeFirst,
        target: nativeTarget,
        storePath,
      }),
    ).toEqual({ ok: true, target: nativeTarget, created: true });

    const nativeNext = await reset(NATIVE_CHAT);
    expect(nativeNext).not.toBe(nativeFirst);
    expect(loadSessionEntry(NATIVE_CHAT).entry?.sessionTarget).toEqual(nativeTarget);

    // Legacy chat with absent sessionTarget stays absent after reset.
    const legacyKey = "agent:main:chat:legacy-absent-reset";
    await ensureAppendableSession(legacyKey);
    await reset(legacyKey);
    expect(loadSessionEntry(legacyKey).entry?.sessionTarget).toBeUndefined();
  });

  it("refuses performGatewaySessionReset when stored sessionTarget is corrupt instead of clearing it", async () => {
    const first = await startHarnessChat(HARNESS_CHAT);
    await harnessTurn(HARNESS_CHAT, "keep my history");
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    await SessionStore.update(storePath, HARNESS_CHAT, async () => ({
      sessionTarget: { version: 99, kind: "harness" } as never,
    }));

    const result = await performGatewaySessionReset({
      key: HARNESS_CHAT,
      reason: "reset",
      commandSource: "test",
    });
    expect(result.ok).toBe(false);
    expect(storedSessionId(HARNESS_CHAT)).toBe(first);
    expect(loadSessionEntry(HARNESS_CHAT).entry?.sessionTarget).toEqual({ version: 99, kind: "harness" });
  });

  it("preserves target on same-conversation sessions.repoint, refuses cross-conversation repoint of a bound session, and leaves legacy repoint untouched", async () => {
    const { sessionId: boundId, filePath: boundFile } = await ensureAppendableSession(NATIVE_CHAT);
    const { storePath } = loadSessionEntry(NATIVE_CHAT);
    const nativeTarget = mustTarget({ sessionKey: NATIVE_CHAT, kind: "native", recordedAt: 200 });
    await writeSessionTarget({
      sessionKey: NATIVE_CHAT,
      expectedSessionId: boundId,
      target: nativeTarget,
      storePath,
    });

    // Same-conversation repoint keeps the target intact.
    const sameRes = await callRepoint({ key: NATIVE_CHAT, sessionId: boundId });
    expect(sameRes?.ok).toBe(true);
    expect(loadSessionEntry(NATIVE_CHAT).entry?.sessionTarget).toEqual(nativeTarget);

    // Create another transcript file under main's sessions dir.
    const otherId = "22222222-3333-4444-5555-666666666666";
    const otherFile = path.join(path.dirname(boundFile), `${otherId}.jsonl`);
    fs.writeFileSync(
      otherFile,
      `${JSON.stringify({ type: "session", version: 3, id: otherId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );

    // Cross-conversation repoint on a bound session must fail closed.
    const crossRes = await callRepoint({ key: NATIVE_CHAT, sessionId: otherId });
    expect(crossRes?.ok).toBe(false);
    expect(loadSessionEntry(NATIVE_CHAT).entry?.sessionId).toBe(boundId);
    expect(loadSessionEntry(NATIVE_CHAT).entry?.sessionTarget).toEqual(nativeTarget);

    // Legacy session with absent sessionTarget can still repoint across transcripts unchanged.
    const legacyKey = "agent:main:chat:legacy-repoint";
    await ensureAppendableSession(legacyKey);
    const legacyRes = await callRepoint({ key: legacyKey, sessionId: otherId });
    expect(legacyRes?.ok).toBe(true);
    expect(loadSessionEntry(legacyKey).entry?.sessionId).toBe(otherId);
    expect(loadSessionEntry(legacyKey).entry?.sessionTarget).toBeUndefined();
  });
});
