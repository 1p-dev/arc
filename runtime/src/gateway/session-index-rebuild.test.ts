import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sessionIndexGet, sessionIndexStats } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import { clearConfigCache } from "../config/config.js";
import { type SessionEntry, SessionStore } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { isLineageBackfillDone } from "../sessions/session-lineage-backfill.js";
import { rebuildSessionIndexFromStore } from "./session-index-rebuild.js";
import * as transcriptReaders from "./session-utils.fs.js";
import { SESSIONS_LIST_MAX_LIMIT } from "./sessions-list-paging.js";

/**
 * `session_index.reindex` rebuilds the chat catalogue on the gateway, from the
 * session store, a page at a time. It used to need the browser to fetch every
 * session with an unbounded `sessions.list {}` and post the array back.
 */

const loadedConfig = vi.hoisted(() => ({ current: {} as PlayerOneConfig }));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => loadedConfig.current,
}));

const { sessionIndexHandlers } = await import("./server-methods/session-index.js");

const AGENTS = ["main", "codex"] as const;
const PER_AGENT = 617;
const SESSION_COUNT = PER_AGENT * AGENTS.length;

let tempRoot: string;
let stateDir: string;
let cfg: PlayerOneConfig;
let previousStateDir: string | undefined;

function storePathFor(agentId: string): string {
  return path.join(stateDir, "agents", agentId, "sessions", "sessions.json");
}

/** A store larger than two pages, each session with a transcript it must not read. */
function seedStore(): void {
  for (const [agentIndex, agentId] of AGENTS.entries()) {
    const dir = path.dirname(storePathFor(agentId));
    fs.mkdirSync(dir, { recursive: true });
    const store: Record<string, SessionEntry> = {};
    for (let i = 0; i < PER_AGENT; i++) {
      const n = agentIndex * PER_AGENT + i;
      const sessionId = `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
      store[`agent:${agentId}:sess-${n}`] = {
        sessionId,
        // No stored usage, so a listing with the fallback on would parse this
        // session's transcript.
        updatedAt: 1_700_000_000_000 + n * 1_000,
      } as SessionEntry;
      fs.writeFileSync(
        path.join(dir, `${sessionId}.jsonl`),
        [
          JSON.stringify({ type: "session", version: 1, id: sessionId }),
          JSON.stringify({ message: { role: "user", content: `hello ${n}` } }),
          JSON.stringify({ message: { role: "assistant", usage: { input: 10, output: 5 } } }),
        ].join("\n"),
      );
    }
    fs.writeFileSync(storePathFor(agentId), JSON.stringify(store), "utf8");
  }
}

function catalogueRowCount(): number {
  const row = getChatCatalogDb().prepare("SELECT count(*) AS n FROM session_index").get() as { n: number };
  return Number(row.n);
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-index-rebuild-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  transcriptReaders.clearSessionUsageCacheForTests();
  seedStore();
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: AGENTS.map((id, i) => ({ id, default: i === 0 })) },
  } as PlayerOneConfig;
  loadedConfig.current = cfg;
});

afterEach(async () => {
  // The rebuild re-arms the lineage sweep and starts it off the request; let it
  // finish before its databases close under it.
  await vi.waitFor(() => expect(isLineageBackfillDone()).toBe(true), { timeout: 10_000 });
  vi.restoreAllMocks();
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("the session index rebuild", () => {
  test("rebuilds a store larger than one page, in pages, reading no transcript", async () => {
    expect(SESSION_COUNT).toBeGreaterThan(2 * SESSIONS_LIST_MAX_LIMIT);
    const usage = vi.spyOn(transcriptReaders, "readLatestSessionUsageFromTranscript");
    const titles = vi.spyOn(transcriptReaders, "readSessionTitleFieldsFromTranscript");
    const progress: number[] = [];
    // A saved title lives in the store's title authority, written through it.
    await SessionStore.setTitle(storePathFor("codex"), "agent:codex:sess-1230", "Saved title", "user");

    const result = await rebuildSessionIndexFromStore({ cfg, onProgress: (p) => progress.push(p.scanned) });

    expect(result).toMatchObject({ pages: 3, scanned: SESSION_COUNT, processed: SESSION_COUNT, skipped: 0 });
    expect(progress).toEqual([SESSIONS_LIST_MAX_LIMIT, 2 * SESSIONS_LIST_MAX_LIMIT, SESSION_COUNT]);
    expect(catalogueRowCount()).toBe(SESSION_COUNT);
    expect(usage).not.toHaveBeenCalled();
    expect(titles).not.toHaveBeenCalled();
    // The saved title is the authority the catalogue copies; nothing derived.
    expect(sessionIndexGet("agent:codex:sess-1230")).toMatchObject({ title: "Saved title", titleSource: "user" });
    expect(sessionIndexGet("agent:main:sess-1")?.title ?? null).toBeNull();
  });

  test("the RPC rebuilds with no session list from the browser and answers with a summary", async () => {
    const respond = vi.fn();
    await sessionIndexHandlers["session_index.reindex"]({
      req: { type: "req", id: "1", method: "session_index.reindex", params: {} },
      params: {},
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ ok: true, processed: SESSION_COUNT, created: SESSION_COUNT, scanned: SESSION_COUNT }),
    );
    expect(catalogueRowCount()).toBe(SESSION_COUNT);
    expect(sessionIndexStats()).toBeTruthy();
  });

  test("a session array from an older UI bundle is ignored, and the store is still rebuilt in full", async () => {
    const respond = vi.fn();
    const params = { sessions: [{ key: "agent:main:from-the-browser", sessionId: "browser-1" }] };
    await sessionIndexHandlers["session_index.reindex"]({
      req: { type: "req", id: "1", method: "session_index.reindex", params },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true, processed: SESSION_COUNT }));
    expect(sessionIndexGet("agent:main:from-the-browser")).toBeFalsy();
  });

  test("a second request while one runs joins it rather than starting another", async () => {
    const call = () => {
      const respond = vi.fn();
      const done = sessionIndexHandlers["session_index.reindex"]({
        req: { type: "req", id: "1", method: "session_index.reindex", params: {} },
        params: {},
        client: null,
        isWebchatConnect: () => false,
        respond,
        context: {} as never,
      });
      return { respond, done };
    };
    const first = call();
    const second = call();
    await Promise.all([first.done, second.done]);
    expect(first.respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ alreadyRunning: false, created: SESSION_COUNT }),
    );
    // Joined, so it reports the same run: every row created once, none updated by a second pass.
    expect(second.respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ alreadyRunning: true, created: SESSION_COUNT, updated: 0 }),
    );
  });
});
