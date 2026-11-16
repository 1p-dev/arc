import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { scaleTestTimeout } from "../../../../test/helpers/timeout-scale.js";

/**
 * A session's last turn survives a gateway restart on its stored row, and a
 * run that only compacts after the restart sends the request it would have
 * sent before (private-repo/1p/plans/session-compaction-strategies/, task 4.1).
 *
 * Two real turns go to the test-harness provider through the real embedded
 * runner, on a session whose row is in a sessions database on disk. "Compact
 * now" then runs through the compaction service with this process's record of
 * the last turn, and the transcript is put back as it was. The restart drops
 * that record and closes the database; "Compact now" runs again, and must take
 * the last turn from the row, send the same request and not fall back to the
 * separate compactor.
 */

const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "compact-only-restart-"));
const previousEnv = {
  HOME: process.env.HOME,
  PLAYER_ONE_STATE_DIR: process.env.PLAYER_ONE_STATE_DIR,
  PLAYER_ONE_CONFIG_PATH: process.env.PLAYER_ONE_CONFIG_PATH,
  PLAYER_ONE_TEST_HARNESS_PROVIDER: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER,
  PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT: process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT,
};
const HARNESS_PORT = 20_000 + (process.pid % 900);
process.env.HOME = tempHome;
process.env.PLAYER_ONE_STATE_DIR = path.join(tempHome, ".1p");
delete process.env.PLAYER_ONE_CONFIG_PATH;
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER = "1";
process.env.PLAYER_ONE_TEST_HARNESS_PROVIDER_PORT = String(HARNESS_PORT);
fs.mkdirSync(process.env.PLAYER_ONE_STATE_DIR, { recursive: true });

const { TEST_HARNESS_PROVIDER_ID } = await import("../../test-harness/catalog.js");
const { ensureTestHarnessServerStarted, stopTestHarnessServer, testHarnessServerState } =
  await import("../../test-harness/registry.js");
const { runEmbeddedPiAgent } = await import("../run.js");
const { liveSessionCompactionDeps, requestSessionCompaction } = await import("../../compaction-request.js");
const { readSessionLastTurn, resetSessionLastTurnsForTests } = await import("./session-last-turn.js");
const { readStoredSessionLastTurn } = await import("./session-last-turn-store.js");
const { pickStoredLastTurnFields } = await import("./session-last-turn-fields.js");
const { loadConfig } = await import("../../../config/config.js");
const { clearSessionStoreCacheForTest, getSessionEntry, mutateSessionStoreEntry, resolveStorePath } =
  await import("../../../config/sessions.js");
const { setSessionsDbPathForTests } = await import("../../../config/sessions/sessions-db.js");
const { getDefaultConfig, writePromptConfig } = await import("../../prompt-config/config.js");
const { LEAN_TOOL_KERNEL } = await import("../../tools/policy/lean-tool-kernel.js");
const { PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER } = await import("../../compaction-prompt.js");

const AGENT_ID = "dev";
const MODEL = "chat-128k";
const SESSION_ID = "00000000-0000-4000-8000-00000000c002";
const SESSION_KEY = `agent:${AGENT_ID}:aa:compact-only-restart`;
const workspaceDir = path.join(tempHome, "workspace");
// Where every dispatcher puts them (`resolveAgentDir`, the agent's sessions
// folder): the run that only compacts takes its place from the live row and
// the configuration, and refuses a turn that names another.
const agentHome = path.join(process.env.PLAYER_ONE_STATE_DIR, "agents", AGENT_ID);
const agentDir = path.join(agentHome, "agent");
const sessionsDir = path.join(agentHome, "sessions");
const sessionFile = path.join(sessionsDir, "compact-only-restart.jsonl");
const pristineFile = path.join(sessionsDir, "compact-only-restart.before.jsonl");
const CASE_BUDGET_MS = scaleTestTimeout(300_000);
const rawConfig = { agents: { list: [{ id: AGENT_ID }], defaults: { workspace: workspaceDir } } };

type WireBody = { messages?: Array<{ role?: string; content?: unknown }>; tools?: unknown[]; model?: string };

function sentBodies(): WireBody[] {
  return (testHarnessServerState()?.getCaptures(SESSION_KEY) ?? []).map((capture) => capture.body as WireBody);
}

function isCompactionCall(body: WireBody): boolean {
  return JSON.stringify(body.messages?.at(-1)?.content ?? "").includes(PLAYER_ONE_COMPACTION_CACHE_CALL_PURPOSE_MARKER);
}

/** "Compact now" with no turn running, as chat.compact asks: the request it sends, and whether it fell back. */
async function compactNow() {
  const fallback = vi.fn(async () => ({ ok: true, compacted: false }));
  const before = sentBodies().length;
  const outcome = await requestSessionCompaction(
    { sessionKey: SESSION_KEY, sessionId: SESSION_ID, source: "user" },
    liveSessionCompactionDeps({ fallback }),
  );
  return { outcome, fallback, requests: sentBodies().slice(before) };
}

describe("a session's last turn across a gateway restart", () => {
  let storePath = "";
  let inMemoryTurn: ReturnType<typeof readSessionLastTurn>;
  let storedBeforeRestart: ReturnType<typeof readStoredSessionLastTurn>;
  let lastTurnRequest: WireBody;
  let before: Awaited<ReturnType<typeof compactNow>>;
  let recordAfterRestart: ReturnType<typeof readSessionLastTurn>;
  let after: Awaited<ReturnType<typeof compactNow>>;

  beforeAll(async () => {
    // A database on disk, so closing it is a restart and not a loss.
    setSessionsDbPathForTests(path.join(tempHome, "sessions.db"));
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(sessionsDir, { recursive: true });
    fs.writeFileSync(path.join(process.env.PLAYER_ONE_STATE_DIR ?? "", "1p.json"), JSON.stringify(rawConfig));
    const workerConfig = getDefaultConfig("worker");
    await writePromptConfig(workspaceDir, {
      ...workerConfig,
      tools: { hinted: [], ...workerConfig.tools, forceLoaded: [...LEAN_TOOL_KERNEL, "read", "exec"] },
    });
    if (!ensureTestHarnessServerStarted()) {
      throw new Error("the test harness provider did not start");
    }
    const config = loadConfig();
    storePath = resolveStorePath(config.session?.store, { agentId: AGENT_ID });
    // The row a dispatcher writes before the run starts.
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: SESSION_KEY,
      mutate: () => ({ sessionId: SESSION_ID, sessionFile, updatedAt: Date.now() }),
    });
    const turn: Omit<Parameters<typeof runEmbeddedPiAgent>[0], "prompt" | "runId"> = {
      agentId: AGENT_ID,
      trigger: "user",
      messageChannel: "webchat",
      origin: { provider: "webchat" },
      senderIsOwner: true,
      ownerAuthoritySource: "connection",
      attended: true,
      inputProvenance: { kind: "external_user", sourceChannel: "webchat" },
      workspaceDir,
      agentDir,
      config,
      provider: TEST_HARNESS_PROVIDER_ID,
      model: MODEL,
      timeoutMs: scaleTestTimeout(120_000),
      sessionId: SESSION_ID,
      sessionKey: SESSION_KEY,
      sessionFile,
    };
    const first = await runEmbeddedPiAgent({ ...turn, prompt: "first question", runId: "cr-turn-1" });
    expect(first.meta.error ?? null).toBeNull();
    const second = await runEmbeddedPiAgent({ ...turn, prompt: "second question", runId: "cr-turn-2" });
    expect(second.meta.error ?? null).toBeNull();
    lastTurnRequest = sentBodies().at(-1)!;
    inMemoryTurn = readSessionLastTurn([SESSION_KEY]);
    storedBeforeRestart = readStoredSessionLastTurn(getSessionEntry(storePath, SESSION_KEY));
    fs.copyFileSync(sessionFile, pristineFile);

    before = await compactNow();
    // The transcript as the last turn left it, for the same compaction again.
    fs.copyFileSync(pristineFile, sessionFile);

    // The restart: this process's record goes, and the database is closed.
    resetSessionLastTurnsForTests();
    clearSessionStoreCacheForTest();
    recordAfterRestart = readSessionLastTurn([SESSION_KEY]);

    after = await compactNow();
  }, CASE_BUDGET_MS);

  afterAll(async () => {
    await stopTestHarnessServer();
    setSessionsDbPathForTests(null);
    fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    for (const [name, value] of Object.entries(previousEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }, CASE_BUDGET_MS);

  it("keeps the last turn on the session's row, as this process recorded it less its place, with its measured request", () => {
    expect(storedBeforeRestart.ok).toBe(true);
    if (!storedBeforeRestart.ok) {
      return;
    }
    expect(storedBeforeRestart.fields).toEqual(
      pickStoredLastTurnFields(JSON.parse(JSON.stringify(inMemoryTurn)) as Record<string, unknown>),
    );
    // The place is never stored: it comes from the live row at a replay.
    const storedTurn = getSessionEntry(storePath, SESSION_KEY)?.lastTurn?.turn ?? {};
    for (const field of ["sessionId", "sessionKey", "agentId", "sessionFile", "workspaceDir", "agentDir"]) {
      expect(storedTurn).not.toHaveProperty(field);
    }
    expect(storedBeforeRestart.request).toMatchObject({ provider: TEST_HARNESS_PROVIDER_ID, model: MODEL });
    expect(storedBeforeRestart.request.promptTokens).toBeGreaterThan(0);
    expect(storedBeforeRestart.request.startedAt).toBeLessThanOrEqual(Date.now());
  });

  it("compacts by the new call before the restart, from this process's record", () => {
    expect(before.outcome).toMatchObject({ status: "compacted", by: "cache_call" });
    expect(before.fallback).not.toHaveBeenCalled();
    expect(before.requests).toHaveLength(1);
    const [request] = before.requests;
    expect(isCompactionCall(request)).toBe(true);
    expect(request.messages?.slice(0, -1)).toEqual(lastTurnRequest.messages);
  });

  it("after the restart takes the last turn from the row and sends the same request as before it", () => {
    expect(recordAfterRestart).toBeUndefined();
    expect(after.outcome).toMatchObject({ status: "compacted", by: "cache_call" });
    expect(after.requests).toHaveLength(1);
    const [request] = after.requests;
    const [beforeRestart] = before.requests;
    expect(request.messages).toEqual(beforeRestart.messages);
    expect(request.tools).toEqual(beforeRestart.tools);
    expect(request.model).toBe(beforeRestart.model);
  });

  it('"Compact now" after the restart does not fall back to the separate compactor', () => {
    expect(after.fallback).not.toHaveBeenCalled();
  });

  it("refuses a stored record for another transcript, and falls back as it would with none", async () => {
    await mutateSessionStoreEntry({
      storePath,
      sessionKey: SESSION_KEY,
      mutate: (existing) => (existing ? { ...existing, sessionId: "00000000-0000-4000-8000-00000000c0ff" } : undefined),
    });
    expect(readStoredSessionLastTurn(getSessionEntry(storePath, SESSION_KEY))).toEqual({
      ok: false,
      reason: "other_transcript",
    });
    const refused = await compactNow();
    expect(refused.requests).toEqual([]);
    expect(refused.fallback).toHaveBeenCalledTimes(1);
  });
});
