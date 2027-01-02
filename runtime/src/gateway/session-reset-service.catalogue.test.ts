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

import {
  clearLiveHarnessSteps,
  readLiveHarnessSteps,
  recordLiveHarnessSteps,
} from "../acp/harness-client/harness-steps.js";
import { setInheritedOperatorPoolProver } from "../agents/routing/session-pool-rule.js";
import { createSessionsAdoptTool } from "../agents/tools/sessions/session-recovery.js";
import { ANTIGRAVITY_HARNESS } from "../canon/harnesses/index.js";
import { sessionIndexOnStart } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import { SessionStore, type SessionEntry } from "../config/sessions.js";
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

  it.each([
    {
      what: "it inherited from the operator's pick",
      pool: { poolAssignedBy: "inherited", poolInheritedFromOperator: true },
    },
    { what: "it inherited, with when", pool: { poolAssignedBy: "inherited", poolInheritedAt: 5, importedAt: 4 } },
    { what: "an agent set", pool: { poolAssignedBy: "agent" } },
    { what: "nobody is recorded as having set", pool: {} },
  ] as Array<{ what: string; pool: Partial<SessionEntry> }>)("keeps a pool $what, as it was set", async ({ pool }) => {
    await startHarnessChat(HARNESS_CHAT);
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    const before = { poolId: "pool-client", ...pool };
    await SessionStore.update(storePath, HARNESS_CHAT, async () => before);

    await reset(HARNESS_CHAT);
    const after = loadSessionEntry(HARNESS_CHAT).entry;
    expect(after).toMatchObject(before);
    expect(after?.poolAssignedBy).toBe(pool.poolAssignedBy);
    expect(after?.poolInheritedFromOperator).toBe(pool.poolInheritedFromOperator);
  });

  it.each([
    {
      what: "writes down that an inherited pool was the operator's choice",
      proof: { kind: "proven" as const },
      mark: true,
    },
    {
      what: "leaves an inherited pool nobody can vouch for unmarked",
      proof: { kind: "unproven" as const, cause: "parent_gone" as const },
      mark: undefined,
    },
  ])("$what, before the chat that started this one is no longer named", async ({ proof, mark }) => {
    const child = "agent:main:chat:inherited-pool-reset";
    await ensureAppendableSession(child);
    const { storePath } = loadSessionEntry(child);
    await SessionStore.update(storePath, child, async () => ({
      poolId: "pool-client",
      poolAssignedBy: "inherited" as const,
      spawnedBy: "agent:main:chat:starter",
    }));
    const prove = vi.fn(() => proof);
    setInheritedOperatorPoolProver({ prove });
    try {
      await reset(child);
    } finally {
      setInheritedOperatorPoolProver(undefined);
    }

    expect(prove).toHaveBeenCalledWith(
      expect.objectContaining({ spawnedBy: "agent:main:chat:starter" }),
      // A cached proof may be out of date, and this one is stored for good.
      { fresh: true },
    );
    const after = loadSessionEntry(child).entry;
    expect(after).toMatchObject({ poolId: "pool-client", poolAssignedBy: "inherited" });
    expect(after?.poolInheritedFromOperator).toBe(mark);
  });

  it("keeps the pool a person picked for the chat, and whether it covers the chats it starts", async () => {
    await startHarnessChat(HARNESS_CHAT);
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    const picked = { poolId: "pool-client", poolAssignedBy: "operator" as const, poolCoversChildren: false };
    await SessionStore.update(storePath, HARNESS_CHAT, async () => picked);

    await reset(HARNESS_CHAT);
    expect(loadSessionEntry(HARNESS_CHAT).entry).toMatchObject(picked);
  });

  it.each([
    {
      what: "beside its model",
      picked: {
        providerOverride: "anthropic",
        modelOverride: "claude-opus-5-5",
        authProfileOverride: "anthropic:work",
        authProfileOverrideSource: "user" as const,
      },
    },
    {
      what: "in its model",
      picked: { providerOverride: "anthropic", modelOverride: "claude-opus-5-5@anthropic:work" },
    },
  ])("keeps the account a person picked for the chat, written $what", async ({ picked }) => {
    await startHarnessChat(HARNESS_CHAT);
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    await SessionStore.update(storePath, HARNESS_CHAT, async () => picked);

    await reset(HARNESS_CHAT);
    expect(loadSessionEntry(HARNESS_CHAT).entry).toMatchObject(picked);
  });

  it.each([
    { what: "Arc placed the chat on", chosen: { authProfileOverrideSource: "auto" as const } },
    {
      what: "an agent named",
      chosen: { authProfileOverrideSource: "user" as const, modelInitiatedBy: "agent" as const },
    },
  ])("drops an account $what", async ({ chosen }) => {
    await startHarnessChat(HARNESS_CHAT);
    const { storePath } = loadSessionEntry(HARNESS_CHAT);
    await SessionStore.update(storePath, HARNESS_CHAT, async () => ({
      providerOverride: "anthropic",
      modelOverride: "claude-opus-5-5",
      authProfileOverride: "anthropic:work",
      ...chosen,
    }));

    await reset(HARNESS_CHAT);
    const after = loadSessionEntry(HARNESS_CHAT).entry;
    expect(after?.authProfileOverride).toBeUndefined();
    expect(after?.modelOverride).toBeUndefined();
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
        harnessChosenBy: { by: "you" },
        storePath,
      }),
    ).toEqual({ ok: true, target, created: true });

    const next = await reset(HARNESS_CHAT);
    expect(next).not.toBe(first);
    const after = loadSessionEntry(HARNESS_CHAT).entry;
    expect(after?.sessionTarget).toEqual(target);
    expect(after?.harnessChosenBy).toEqual({ by: "you" });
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

  it("allows native target repoint across transcripts while refusing harness-bound and invalid targets, and leaving absent targets unchanged", async () => {
    const { sessionId: boundId, filePath: boundFile } = await ensureAppendableSession(NATIVE_CHAT);
    const { storePath } = loadSessionEntry(NATIVE_CHAT);
    const nativeTarget = mustTarget({ sessionKey: NATIVE_CHAT, kind: "native", recordedAt: 200 });
    await writeSessionTarget({
      sessionKey: NATIVE_CHAT,
      expectedSessionId: boundId,
      target: nativeTarget,
      storePath,
    });

    // Create another transcript file under main's sessions dir.
    const otherId = "22222222-3333-4444-5555-666666666666";
    const otherFile = path.join(path.dirname(boundFile), `${otherId}.jsonl`);
    fs.writeFileSync(
      otherFile,
      `${JSON.stringify({ type: "session", version: 3, id: otherId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );

    // Native target + changed transcript succeeds and keeps the native target.
    const nativeRepointRes = await callRepoint({ key: NATIVE_CHAT, sessionId: otherId });
    expect(nativeRepointRes?.ok).toBe(true);
    expect(loadSessionEntry(NATIVE_CHAT).entry?.sessionId).toBe(otherId);
    expect(loadSessionEntry(NATIVE_CHAT).entry?.sessionTarget).toEqual(nativeTarget);

    // Harness target + changed transcript must refuse while same-conversation repoint stays allowed.
    const harnessId = await startHarnessChat(HARNESS_CHAT);
    const { storePath: harnessStorePath, entry: harnessEntry } = loadSessionEntry(HARNESS_CHAT);
    const harnessTarget = mustTarget({
      sessionKey: HARNESS_CHAT,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 210,
    });
    await writeSessionTarget({
      sessionKey: HARNESS_CHAT,
      expectedSessionId: harnessId,
      target: harnessTarget,
      storePath: harnessStorePath,
    });

    const otherHarnessId = "33333333-3333-4444-5555-666666666666";
    const otherHarnessFile = path.join(
      path.dirname(harnessEntry?.sessionFile ?? harnessStorePath),
      `${otherHarnessId}.jsonl`,
    );
    fs.writeFileSync(
      otherHarnessFile,
      `${JSON.stringify({ type: "session", version: 3, id: otherHarnessId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );

    const sameHarnessRes = await callRepoint({ key: HARNESS_CHAT, sessionId: harnessId });
    expect(sameHarnessRes?.ok).toBe(true);
    expect(loadSessionEntry(HARNESS_CHAT).entry?.sessionTarget).toEqual(harnessTarget);

    const crossHarnessRes = await callRepoint({ key: HARNESS_CHAT, sessionId: otherHarnessId });
    expect(crossHarnessRes?.ok).toBe(false);
    expect(loadSessionEntry(HARNESS_CHAT).entry?.sessionId).toBe(harnessId);
    expect(loadSessionEntry(HARNESS_CHAT).entry?.sessionTarget).toEqual(harnessTarget);

    // Corrupt target refuses repoint.
    const corruptKey = "agent:main:chat:corrupt-repoint";
    const { sessionId: corruptId } = await ensureAppendableSession(corruptKey);
    const { storePath: corruptStorePath } = loadSessionEntry(corruptKey);
    await SessionStore.update(corruptStorePath, corruptKey, async () => ({
      sessionTarget: { version: 99, kind: "native" } as never,
    }));
    const corruptRes = await callRepoint({ key: corruptKey, sessionId: otherId });
    expect(corruptRes?.ok).toBe(false);
    expect(loadSessionEntry(corruptKey).entry?.sessionId).toBe(corruptId);

    // Legacy session with absent sessionTarget can still repoint across transcripts unchanged.
    const legacyKey = "agent:main:chat:legacy-repoint";
    await ensureAppendableSession(legacyKey);
    const legacyRes = await callRepoint({ key: legacyKey, sessionId: otherId });
    expect(legacyRes?.ok).toBe(true);
    expect(loadSessionEntry(legacyKey).entry?.sessionId).toBe(otherId);
    expect(loadSessionEntry(legacyKey).entry?.sessionTarget).toBeUndefined();
  });

  it("allows native target adoptSession on changed transcript while refusing harness-bound target and keeping absent target unchanged", async () => {
    const adoptTool = createSessionsAdoptTool({
      agentId: "main",
      sessionKey: "agent:main:main",
      operatorDeviceTurn: {
        sessionKey: "agent:main:main",
        agentId: "main",
        origin: { origin: "operator", passedOn: false },
      },
    });

    // Native target + genuinely different transcript file on disk (`transcriptIdentityChanged === true`) succeeds and keeps target.
    const nativeAdoptKey = "agent:main:chat:native-adopt";
    const { sessionId: nativeId, filePath: nativeFile } = await ensureAppendableSession(nativeAdoptKey);
    const { storePath: nativeStorePath } = loadSessionEntry(nativeAdoptKey);
    const nativeTarget = mustTarget({ sessionKey: nativeAdoptKey, kind: "native", recordedAt: 300 });
    await writeSessionTarget({
      sessionKey: nativeAdoptKey,
      expectedSessionId: nativeId,
      target: nativeTarget,
      storePath: nativeStorePath,
    });
    fs.writeFileSync(
      nativeFile,
      `${JSON.stringify({ type: "session", version: 3, id: nativeId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );
    const oldNativeFile = path.join(path.dirname(nativeFile), "old-native-transcript.jsonl");
    fs.writeFileSync(
      oldNativeFile,
      `${JSON.stringify({ type: "session", version: 3, id: nativeId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );
    await SessionStore.update(nativeStorePath, nativeAdoptKey, async () => ({
      sessionFile: oldNativeFile,
    }));

    const nativeAdopted = await adoptTool.execute("adopt-native", { key: nativeAdoptKey, sessionId: nativeId });
    expect(nativeAdopted).toMatchObject({ status: "ok", key: nativeAdoptKey, sessionId: nativeId });
    expect(loadSessionEntry(nativeAdoptKey).entry?.sessionTarget).toEqual(nativeTarget);
    expect(loadSessionEntry(nativeAdoptKey).entry?.sessionFile).toBeUndefined();

    // Harness target + genuinely different transcript file on disk (`transcriptIdentityChanged === true`) refuses and keeps existing entry intact.
    const harnessAdoptKey = "agent:claude:acp:44444444-3333-4444-5555-666666666666";
    const harnessId = await startHarnessChat(harnessAdoptKey);
    const { storePath: harnessStorePath, entry: harnessBefore } = loadSessionEntry(harnessAdoptKey);
    const harnessTarget = mustTarget({
      sessionKey: harnessAdoptKey,
      kind: "harness",
      harness: "claude",
      place: { kind: "gateway" },
      recordedAt: 310,
    });
    await writeSessionTarget({
      sessionKey: harnessAdoptKey,
      expectedSessionId: harnessId,
      target: harnessTarget,
      storePath: harnessStorePath,
    });
    const harnessTranscriptFile = path.join(
      path.dirname(harnessBefore?.sessionFile ?? harnessStorePath),
      `${harnessId}.jsonl`,
    );
    fs.writeFileSync(
      harnessTranscriptFile,
      `${JSON.stringify({ type: "session", version: 3, id: harnessId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );
    const oldHarnessFile = path.join(path.dirname(harnessTranscriptFile), "old-harness-transcript.jsonl");
    fs.writeFileSync(
      oldHarnessFile,
      `${JSON.stringify({ type: "session", version: 3, id: harnessId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );
    await SessionStore.update(harnessStorePath, harnessAdoptKey, async () => ({
      sessionFile: oldHarnessFile,
    }));

    const harnessAdopted = await adoptTool.execute("adopt-harness", { key: harnessAdoptKey, sessionId: harnessId });
    expect(harnessAdopted).toMatchObject({ status: "error", error: "gateway_error" });
    expect((harnessAdopted as { message?: string }).message).toMatch(/harness-bound session/i);
    expect(loadSessionEntry(harnessAdoptKey).entry?.sessionTarget).toEqual(harnessTarget);
    expect(loadSessionEntry(harnessAdoptKey).entry?.sessionFile).toBe(oldHarnessFile);

    // Absent target + genuinely different transcript file on disk still succeeds unchanged.
    const legacyAdoptKey = "agent:main:chat:legacy-adopt";
    const { sessionId: legacyId, filePath: legacyFile } = await ensureAppendableSession(legacyAdoptKey);
    const { storePath: legacyStorePath } = loadSessionEntry(legacyAdoptKey);
    fs.writeFileSync(
      legacyFile,
      `${JSON.stringify({ type: "session", version: 3, id: legacyId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );
    const oldLegacyFile = path.join(path.dirname(legacyFile), "old-legacy-transcript.jsonl");
    fs.writeFileSync(
      oldLegacyFile,
      `${JSON.stringify({ type: "session", version: 3, id: legacyId, timestamp: new Date().toISOString(), cwd: tempRoot })}\n`,
    );
    await SessionStore.update(legacyStorePath, legacyAdoptKey, async () => ({
      sessionFile: oldLegacyFile,
    }));

    const legacyAdopted = await adoptTool.execute("adopt-legacy", { key: legacyAdoptKey, sessionId: legacyId });
    expect(legacyAdopted).toMatchObject({ status: "ok", key: legacyAdoptKey, sessionId: legacyId });
    expect(loadSessionEntry(legacyAdoptKey).entry?.sessionTarget).toBeUndefined();
  });

  it("clears live Antigravity harness steps on session reset", async () => {
    const key = "agent:agy:acp:reset-clears-steps";
    await startHarnessChat(key);
    await recordLiveHarnessSteps(
      { sessionKey: key, definition: ANTIGRAVITY_HARNESS },
      {
        sessionUpdate: "tool_call",
        title: "Run update_steps",
        rawInput: { steps: [{ title: "In-flight step", status: "in_progress" }] },
      },
      async () => [],
      () => 1_798_300_000_000,
    );
    expect(readLiveHarnessSteps(key)).toBeDefined();

    try {
      await reset(key);
      expect(readLiveHarnessSteps(key)).toBeUndefined();
    } finally {
      clearLiveHarnessSteps(key);
    }
  });
});
