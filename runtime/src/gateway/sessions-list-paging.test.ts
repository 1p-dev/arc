import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import { type SessionEntry, upsertSessionStoreEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { ErrorCodes } from "./protocol/index.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import { clearSessionUsageCacheForTests } from "./session-utils.fs.js";
import {
  listSessionsFromStoreCooperatively,
  listSessionsPageCooperatively,
  loadCombinedSessionStoreForGateway,
} from "./session-utils.js";
import {
  decodeSessionsListCursor,
  encodeSessionsListCursor,
  SESSIONS_LIST_DEFAULT_LIMIT,
  SESSIONS_LIST_MAX_LIMIT,
  SESSIONS_LIST_USAGE_READS_PER_PAGE,
} from "./sessions-list-paging.js";

/**
 * `sessions.list` is bounded and paged: no call returns, builds or reads the
 * transcripts of every session, and a cursor walk visits every session once.
 */

const loadedConfig = vi.hoisted(() => ({ current: {} as PlayerOneConfig }));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => loadedConfig.current,
}));

const AGENTS = ["main", "codex"] as const;
const PER_AGENT = 617;
const SESSION_COUNT = PER_AGENT * AGENTS.length;
const BASE_TS = 1_700_000_000_000;

let tempRoot: string;
let stateDir: string;
let cfg: PlayerOneConfig;
let previousStateDir: string | undefined;

function storePathFor(agentId: string): string {
  return path.join(stateDir, "agents", agentId, "sessions", "sessions.json");
}

function sessionIdFor(n: number): string {
  return `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
}

/** Each agent's legacy sessions.json, imported by the store's own migration. */
function seedStore(): void {
  for (const [agentIndex, agentId] of AGENTS.entries()) {
    fs.mkdirSync(path.dirname(storePathFor(agentId)), { recursive: true });
    const store: Record<string, SessionEntry> = {};
    for (let i = 0; i < PER_AGENT; i++) {
      const n = agentIndex * PER_AGENT + i;
      store[`agent:${agentId}:sess-${n}`] = {
        sessionId: sessionIdFor(n),
        updatedAt: BASE_TS + n * 1_000,
      } as SessionEntry;
    }
    // A cron run, which no listing returns and the total does not count.
    store[`agent:${agentId}:cron:nightly:run:abc`] = {
      sessionId: `cron-${agentId}`,
      updatedAt: BASE_TS,
    } as SessionEntry;
    fs.writeFileSync(storePathFor(agentId), JSON.stringify(store), "utf8");
  }
}

/** Every listable key, as the walk should see it. */
function allSeededKeys(): string[] {
  const keys: string[] = [];
  for (const [agentIndex, agentId] of AGENTS.entries()) {
    for (let i = 0; i < PER_AGENT; i++) {
      keys.push(`agent:${agentId}:sess-${agentIndex * PER_AGENT + i}`);
    }
  }
  return keys;
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-list-paging-"));
  stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  clearConfigCache();
  clearSessionUsageCacheForTests();
  seedStore();
  cfg = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: AGENTS.map((id, i) => ({ id, default: i === 0 })) },
  } as PlayerOneConfig;
  loadedConfig.current = cfg;
});

afterEach(() => {
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  clearSessionUsageCacheForTests();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("the page bound", () => {
  test("a call with no limit gets the default page, not every session", async () => {
    const result = await listSessionsPageCooperatively({ cfg, opts: {} });
    expect(result.total).toBe(SESSION_COUNT);
    expect(result.count).toBe(SESSIONS_LIST_DEFAULT_LIMIT);
    expect(result.sessions).toHaveLength(SESSIONS_LIST_DEFAULT_LIMIT);
    expect(result.nextCursor).toBeTypeOf("string");
  });

  test("a limit above the maximum is clamped to the maximum", async () => {
    const result = await listSessionsPageCooperatively({ cfg, opts: { limit: SESSION_COUNT * 2 } });
    expect(result.total).toBe(SESSION_COUNT);
    expect(result.count).toBe(SESSIONS_LIST_MAX_LIMIT);
    expect(result.nextCursor).toBeTypeOf("string");
  });

  test("the whole-map fallback, taken when SQLite cannot serve, applies the same bound", async () => {
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "test");
    const unlimited = await listSessionsFromStoreCooperatively({ cfg, storePath, store, opts: {} });
    expect(unlimited.total).toBe(SESSION_COUNT);
    expect(unlimited.count).toBe(SESSIONS_LIST_DEFAULT_LIMIT);
    const oversized = await listSessionsFromStoreCooperatively({
      cfg,
      storePath,
      store,
      opts: { limit: SESSION_COUNT * 2 },
    });
    expect(oversized.count).toBe(SESSIONS_LIST_MAX_LIMIT);
  });

  test("a cursor marks a page with more behind it, and the last page carries none", async () => {
    // codex holds n = 617..1233, so four keys contain "sess-123": 1230..1233.
    const first = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 3, agentId: "codex", search: "sess-123" },
    });
    expect(first.total).toBe(4);
    expect(first.sessions.map((s) => s.key)).toEqual([
      "agent:codex:sess-1233",
      "agent:codex:sess-1232",
      "agent:codex:sess-1231",
    ]);
    expect(first.nextCursor).toBeTypeOf("string");
    const last = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 3, agentId: "codex", search: "sess-123", cursor: first.nextCursor },
    });
    expect(last.sessions.map((s) => s.key)).toEqual(["agent:codex:sess-1230"]);
    expect(last.nextCursor).toBeUndefined();
  });

  test("a page that ends exactly on the last row carries no cursor", async () => {
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: PER_AGENT, agentId: "main" },
    });
    // PER_AGENT is above the maximum, so this is a full page with more behind it.
    expect(result.count).toBe(SESSIONS_LIST_MAX_LIMIT);
    const tail = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: PER_AGENT - SESSIONS_LIST_MAX_LIMIT, agentId: "main", cursor: result.nextCursor },
    });
    expect(tail.count).toBe(PER_AGENT - SESSIONS_LIST_MAX_LIMIT);
    expect(tail.nextCursor).toBeUndefined();
  });
});

describe("cursor paging", () => {
  async function walk(
    opts: { limit: number; agentId?: string },
    between?: (page: number) => Promise<void>,
  ): Promise<string[]> {
    const keys: string[] = [];
    let cursor: string | undefined;
    let page = 0;
    do {
      const result = await listSessionsPageCooperatively({ cfg, opts: { ...opts, cursor } });
      keys.push(...result.sessions.map((s) => s.key));
      cursor = result.nextCursor;
      page += 1;
      if (cursor && between) {
        await between(page);
      }
      // A walk that never ends is the failure this guards, so bound it.
      expect(page).toBeLessThan(100);
    } while (cursor);
    return keys;
  }

  test("a walk returns every session exactly once, newest first", async () => {
    const keys = await walk({ limit: 100 });
    expect(keys).toHaveLength(SESSION_COUNT);
    expect(new Set(keys).size).toBe(SESSION_COUNT);
    expect(keys.toSorted()).toEqual(allSeededKeys().toSorted());
    // n rises with updatedAt in the fixture, so newest first is n descending.
    const ns = keys.map((key) => Number(key.split("sess-")[1]));
    expect(ns).toEqual(ns.toSorted((a, b) => b - a));
  });

  test("a walk at the maximum page size covers a store larger than one page", async () => {
    const keys = await walk({ limit: SESSIONS_LIST_MAX_LIMIT });
    expect(keys).toHaveLength(SESSION_COUNT);
    expect(new Set(keys).size).toBe(SESSION_COUNT);
  });

  test("sessions created while a caller pages neither repeat nor shift a page", async () => {
    // New chats are the newest rows, so with OFFSET paging every insert pushed
    // a row already returned onto the next page. A keyset cursor resumes after
    // the last row returned, whatever lands in front of it.
    const inserted: string[] = [];
    const lateButOld: string[] = [];
    const keys = await walk({ limit: 100 }, async (page) => {
      for (let i = 0; i < 3; i++) {
        const key = `agent:main:new-${page}-${i}`;
        inserted.push(key);
        await upsertSessionStoreEntry({
          storePath: storePathFor("main"),
          sessionKey: key,
          entry: { sessionId: `new-${page}-${i}`, updatedAt: BASE_TS + 10_000_000 + page * 10 + i } as SessionEntry,
        });
      }
      // One whose timestamp falls in the part of the store not walked yet: an
      // imported or restored chat. It is ahead of the cursor, so the walk
      // reaches it, once.
      const key = `agent:codex:imported-${page}`;
      lateButOld.push(key);
      await upsertSessionStoreEntry({
        storePath: storePathFor("codex"),
        sessionKey: key,
        entry: { sessionId: `imported-${page}`, updatedAt: BASE_TS + 3 * 1_000 + 500 + page } as SessionEntry,
      });
    });
    expect(inserted.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of allSeededKeys()) {
      expect(keys.filter((k) => k === key)).toHaveLength(1);
    }
    for (const key of lateButOld) {
      expect(keys.filter((k) => k === key)).toHaveLength(1);
    }
    for (const key of inserted) {
      expect(keys).not.toContain(key);
    }
  });

  test("a cursor resumes the same filter it was minted under", async () => {
    const keys = await walk({ limit: 50, agentId: "codex" });
    expect(keys).toHaveLength(PER_AGENT);
    expect(keys.every((key) => key.startsWith("agent:codex:"))).toBe(true);
  });

  test("the whole-map fallback pages with the same cursor contract", async () => {
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "test");
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const result = await listSessionsFromStoreCooperatively({ cfg, storePath, store, opts: { limit: 300, cursor } });
      keys.push(...result.sessions.map((s) => s.key));
      cursor = result.nextCursor;
    } while (cursor);
    expect(keys.toSorted()).toEqual(allSeededKeys().toSorted());
  });

  test("the cursor is opaque and round-trips, and a foreign string is not a cursor", () => {
    const position = { updatedAt: BASE_TS, namespace: "main", sessionKey: "agent:main:sess-1" };
    expect(decodeSessionsListCursor(encodeSessionsListCursor(position))).toEqual(position);
    expect(decodeSessionsListCursor("not-a-cursor")).toBeNull();
    expect(decodeSessionsListCursor(Buffer.from(JSON.stringify({ v: 2 })).toString("base64url"))).toBeNull();
  });

  test("the RPC follows a cursor it minted and refuses one it did not", async () => {
    const call = async (params: Record<string, unknown>) => {
      const respond = vi.fn();
      await sessionsHandlers["sessions.list"]({
        req: { type: "req", id: "1", method: "sessions.list", params },
        params,
        client: null,
        isWebchatConnect: () => false,
        respond,
        context: {} as never,
      });
      return respond;
    };
    const first = await call({});
    const firstPage = first.mock.calls[0]?.[1] as { count: number; nextCursor?: string };
    expect(firstPage.count).toBe(SESSIONS_LIST_DEFAULT_LIMIT);
    expect(firstPage.nextCursor).toBeTypeOf("string");

    const second = await call({ cursor: firstPage.nextCursor });
    expect(second).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ count: SESSIONS_LIST_DEFAULT_LIMIT }),
      undefined,
    );

    const bogus = await call({ cursor: "bogus" });
    expect(bogus).toHaveBeenCalledWith(false, undefined, expect.objectContaining({ code: ErrorCodes.INVALID_REQUEST }));
  });
});

describe("the keys filter", () => {
  // Named out of order, one twice in another spelling, one that does not exist.
  const named = [
    "agent:main:sess-3",
    "agent:codex:sess-700",
    "AGENT:MAIN:SESS-5 ",
    "agent:main:sess-5",
    "agent:main:gone",
  ];
  const listed = ["agent:codex:sess-700", "agent:main:sess-5", "agent:main:sess-3"];

  test("lists, counts and pages only the sessions named, newest first", async () => {
    const first = await listSessionsPageCooperatively({ cfg, opts: { keys: named, limit: 2 } });
    expect(first.total).toBe(3);
    expect(first.sessions.map((s) => s.key)).toEqual(listed.slice(0, 2));
    const rest = await listSessionsPageCooperatively({
      cfg,
      opts: { keys: named, limit: 2, cursor: first.nextCursor },
    });
    expect(rest.sessions.map((s) => s.key)).toEqual(listed.slice(2));
    expect(rest.nextCursor).toBeUndefined();
  });

  test("is AND-ed with the other filters, and an empty list matches nothing", async () => {
    const codex = await listSessionsPageCooperatively({ cfg, opts: { keys: named, agentId: "codex" } });
    expect(codex.sessions.map((s) => s.key)).toEqual(["agent:codex:sess-700"]);
    expect((await listSessionsPageCooperatively({ cfg, opts: { keys: [] } })).total).toBe(0);
  });

  test("the whole-map fallback applies it the same way", async () => {
    const { storePath, store } = loadCombinedSessionStoreForGateway(cfg, "test");
    const result = await listSessionsFromStoreCooperatively({ cfg, storePath, store, opts: { keys: named } });
    expect(result.total).toBe(3);
    expect(result.sessions.map((s) => s.key)).toEqual(listed);
  });

  test("the RPC takes it", async () => {
    const respond = vi.fn();
    const params = { keys: named };
    await sessionsHandlers["sessions.list"]({
      req: { type: "req", id: "1", method: "sessions.list", params },
      params,
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {} as never,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ total: 3 }), undefined);
  });
});

describe("the transcript usage fallback is bounded per call", () => {
  /** A transcript whose usage the fallback sums, for a row with none stored. */
  function writeUsageTranscript(agentId: string, sessionId: string): void {
    const dir = path.dirname(storePathFor(agentId));
    const lines = [
      { type: "session", version: 1, id: sessionId },
      { message: { role: "assistant", provider: "openai", model: "gpt-5.4", usage: { input: 1_200, output: 300 } } },
    ];
    fs.writeFileSync(path.join(dir, `${sessionId}.jsonl`), lines.map((line) => JSON.stringify(line)).join("\n"));
  }

  test("a cold page parses at most the budget of transcripts, and the next call fills the rest", async () => {
    // The newest 60 sessions belong to codex (n = 1174..1233), and none has
    // stored usage, so every one of them falls back to its transcript.
    const pageSize = 60;
    for (let n = SESSION_COUNT - pageSize; n < SESSION_COUNT; n++) {
      writeUsageTranscript("codex", sessionIdFor(n));
    }
    expect(pageSize).toBeGreaterThan(SESSIONS_LIST_USAGE_READS_PER_PAGE);

    const first = await listSessionsPageCooperatively({ cfg, opts: { limit: pageSize } });
    expect(first.count).toBe(pageSize);
    const filledFirst = first.sessions.filter((s) => typeof s.totalTokens === "number");
    expect(filledFirst).toHaveLength(SESSIONS_LIST_USAGE_READS_PER_PAGE);

    // The parsed ones are cached, so the second call spends its budget on the
    // rest and the whole page is filled.
    const second = await listSessionsPageCooperatively({ cfg, opts: { limit: pageSize } });
    expect(second.sessions.filter((s) => typeof s.totalTokens === "number")).toHaveLength(pageSize);
  });

  test("a caller that turns the fallback off reads no transcript", async () => {
    for (let n = SESSION_COUNT - 10; n < SESSION_COUNT; n++) {
      writeUsageTranscript("codex", sessionIdFor(n));
    }
    const result = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 10 },
      includeTranscriptUsageFallback: false,
    });
    expect(result.sessions.filter((s) => s.totalTokens !== undefined)).toHaveLength(0);
  });
});
