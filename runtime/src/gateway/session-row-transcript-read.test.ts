import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { clearConfigCache, type PlayerOneConfig } from "../config/config.js";
import { type SessionEntry, upsertSessionStoreEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { applyModelOverrideToSessionEntry } from "../sessions/model-overrides.js";
import { sessionsHandlers } from "./server-methods/sessions.js";
import { clearSessionUsageCacheForTests } from "./session-utils.fs.js";
import { listSessionsPageCooperatively, loadGatewaySessionRow } from "./session-utils.js";
import { resolveSessionKeyFromResolveParams } from "./sessions-resolve.js";

/**
 * Building a session row never reads a transcript whole on the event loop. A
 * model switch clears the chat's stored context size, which used to send every
 * row built for it (each `sessions.changed`, each listing) through the whole
 * file: 4 to 7 s a time at 250 MB.
 *
 * Counted in bytes read synchronously, not in time, so a slow machine cannot
 * fail it.
 */

const loadedConfig = vi.hoisted(() => ({ current: {} as PlayerOneConfig }));
vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => loadedConfig.current,
}));

const TRANSCRIPT_MB = 16;
const KEY = "agent:main:big-chat";
const SESSION_ID = "00000001-0000-4000-8000-000000000000";
/** One bounded read, and room for the title, preview and anchor reads beside it. */
const ROW_READ_LIMIT = 400 * 1024;

let tempRoot: string;
let storePath: string;
let transcript: string;
let previousStateDir: string | undefined;
let syncBytes: number;
let asyncOpens: number;
let turnCount: number;

function turnLine(input: number): string {
  return JSON.stringify({
    message: {
      role: "assistant",
      provider: "anthropic",
      model: "claude-opus-5-5",
      content: "done",
      usage: { input, output: 10, cost: { total: 0.01 } },
    },
  });
}

function toolLine(bytes: number): string {
  return JSON.stringify({ message: { role: "toolResult", content: "x".repeat(bytes) } });
}

/** Turns spread through tool output, ending on a turn. */
function writeBigTranscript(): void {
  const fd = fs.openSync(transcript, "w");
  fs.writeSync(fd, `${JSON.stringify({ type: "session", version: 1, id: SESSION_ID })}\n`);
  const block = `${toolLine(32 * 1024)}\n${turnLine(1_000)}\n`;
  turnCount = Math.ceil((TRANSCRIPT_MB * 1024 * 1024) / block.length);
  for (let n = 0; n < turnCount; n++) {
    fs.writeSync(fd, block);
  }
  fs.closeSync(fd);
}

const STORED: SessionEntry = {
  sessionId: SESSION_ID,
  updatedAt: 1_700_000_000_000,
  modelProvider: "anthropic",
  model: "claude-opus-5-5",
  inputTokens: 5,
  outputTokens: 10,
  totalTokens: 744_071,
  totalTokensFresh: true,
  contextTokens: 1_000_000,
  estimatedCostUsd: 3.7,
};

/** The stored row of a chat whose model was just switched, as the switch leaves it. */
function justSwitched(): SessionEntry {
  const entry = { ...STORED };
  applyModelOverrideToSessionEntry({ entry, selection: { provider: "anthropic", model: "claude-opus-5-6" } });
  expect(entry.contextTokens).toBeUndefined();
  return entry;
}

async function store(entry: SessionEntry): Promise<void> {
  await upsertSessionStoreEntry({ storePath, sessionKey: KEY, entry });
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "session-row-read-"));
  const stateDir = path.join(tempRoot, "state");
  storePath = path.join(stateDir, "agents", "main", "sessions", "sessions.json");
  transcript = path.join(path.dirname(storePath), `${SESSION_ID}.jsonl`);
  fs.mkdirSync(path.dirname(storePath), { recursive: true });
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  clearConfigCache();
  clearSessionUsageCacheForTests();
  loadedConfig.current = {
    session: { mainKey: "main", store: path.join(stateDir, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }] },
  } as PlayerOneConfig;
  writeBigTranscript();

  syncBytes = 0;
  asyncOpens = 0;
  // Only descriptors opened on the transcript count: other files are read too.
  const transcriptFds = new Set<unknown>();
  const openSync = fs.openSync;
  vi.spyOn(fs, "openSync").mockImplementation((...args) => {
    const fd = openSync(...args);
    if (String(args[0]) === transcript) {
      transcriptFds.add(fd);
    } else {
      transcriptFds.delete(fd);
    }
    return fd;
  });
  const readSync = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementation(((...args: Parameters<typeof fs.readSync>) => {
    const bytesRead = readSync(...args);
    if (transcriptFds.has(args[0])) {
      syncBytes += bytesRead;
    }
    return bytesRead;
  }) as typeof fs.readSync);
  const readFileSync = fs.readFileSync;
  vi.spyOn(fs, "readFileSync").mockImplementation(((...args: Parameters<typeof fs.readFileSync>) => {
    const content = readFileSync(...args);
    if (transcriptFds.has(args[0]) || String(args[0]) === transcript) {
      syncBytes += content.length;
    }
    return content;
  }) as typeof fs.readFileSync);
  const open = fs.promises.open;
  vi.spyOn(fs.promises, "open").mockImplementation(async (...args) => {
    if (String(args[0]) === transcript) {
      asyncOpens += 1;
    }
    return await open(...args);
  });
});

afterEach(() => {
  vi.restoreAllMocks();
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

async function listedRow() {
  const result = await listSessionsPageCooperatively({ cfg: loadedConfig.current, opts: { key: KEY } });
  return result.sessions[0];
}

function turnsOfTheLoop(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (left: number) => (left === 0 ? resolve() : setImmediate(() => step(left - 1)));
    step(count);
  });
}

describe("a chat whose model was just switched", () => {
  test("keeps its stored total and cost, from a bounded read", async () => {
    await store(justSwitched());
    const row = loadGatewaySessionRow(KEY);
    expect(row?.totalTokens).toBe(744_071);
    expect(row?.totalTokensFresh).toBe(true);
    expect(row?.estimatedCostUsd).toBe(3.7);
    // The model that ran last, as before: the pick shows beside it.
    expect(row?.model).toBe("claude-opus-5-5");
    expect(row?.requestedModel).toBeDefined();
    expect(syncBytes).toBeLessThan(ROW_READ_LIMIT);
  });

  test("is listed without its transcript being summed, since its cost is stored", async () => {
    await store(justSwitched());
    const row = await listedRow();
    expect(row?.estimatedCostUsd).toBe(3.7);
    await turnsOfTheLoop(20);
    expect(asyncOpens).toBe(0);
    expect(syncBytes).toBeLessThan(ROW_READ_LIMIT);
  });

  test("with every figure stored, its transcript is not read at all", async () => {
    await store(STORED);
    loadGatewaySessionRow(KEY);
    await listedRow();
    await turnsOfTheLoop(20);
    expect(syncBytes).toBe(0);
    expect(asyncOpens).toBe(0);
  });
});

describe("a chat with no stored figures", () => {
  const BARE = { sessionId: SESSION_ID, updatedAt: 1_700_000_000_000 } as SessionEntry;

  test("a listing shows the latest total at once and the cost once it is summed off the loop", async () => {
    await store(BARE);
    const first = await listedRow();
    expect(syncBytes).toBeLessThan(ROW_READ_LIMIT);
    expect(first?.totalTokens).toBe(1_000);
    expect(first?.model).toBe("claude-opus-5-5");
    expect(first?.estimatedCostUsd).toBeUndefined();

    // The loop keeps turning while the file is summed.
    let turns = 0;
    let summing = true;
    const count = () => {
      turns += 1;
      if (summing) {
        setImmediate(count);
      }
    };
    setImmediate(count);
    await vi.waitFor(async () => expect((await listedRow())?.estimatedCostUsd).toBeDefined(), {
      timeout: 60_000,
      interval: 20,
    });
    summing = false;
    expect((await listedRow())?.estimatedCostUsd).toBeCloseTo(turnCount * 0.01, 4);
    expect(turns).toBeGreaterThan(50);
    expect(asyncOpens).toBe(1);

    // One more turn costs one short read, and is in the next row.
    fs.appendFileSync(transcript, `${turnLine(2_000)}\n`);
    syncBytes = 0;
    const next = await listedRow();
    expect(next?.totalTokens).toBe(2_000);
    expect(next?.estimatedCostUsd).toBeCloseTo((turnCount + 1) * 0.01, 4);
    expect(syncBytes).toBeLessThan(4 * 1024);
    expect(asyncOpens).toBe(1);
  }, 90_000);

  test("a figure out of the read's reach is left out, never fetched from the whole file", async () => {
    fs.appendFileSync(transcript, `${toolLine(2 * 1024 * 1024)}\n`);
    await store({ ...BARE, estimatedCostUsd: 3.7 });
    const row = loadGatewaySessionRow(KEY);
    expect(row?.totalTokens).toBeUndefined();
    expect(row?.estimatedCostUsd).toBe(3.7);
    await listedRow();
    await turnsOfTheLoop(20);
    expect(syncBytes).toBeLessThan(ROW_READ_LIMIT);
    expect(asyncOpens).toBe(0);
  });

  test("a burst of patches broadcasts each change and never starts a full read", async () => {
    await store(BARE);
    const broadcastToConnIds = vi.fn();
    const respond = vi.fn();
    const patches = 25;
    for (let n = 0; n < patches; n++) {
      // A live chat: the file has a new size for every broadcast.
      fs.appendFileSync(transcript, `${turnLine(3_000 + n)}\n`);
      const params = { key: KEY, label: `label ${n}` };
      await sessionsHandlers["sessions.patch"]({
        req: { type: "req", id: String(n), method: "sessions.patch", params },
        params,
        client: null,
        isWebchatConnect: () => false,
        respond,
        context: {
          broadcastToConnIds,
          getSessionEventSubscriberConnIds: () => new Set(["conn-1"]),
          loadGatewayModelCatalog: async () => [],
        } as never,
      });
    }
    await turnsOfTheLoop(20);
    expect(respond.mock.calls.map(([ok]) => ok)).toEqual(Array.from({ length: patches }, () => true));
    const totals = broadcastToConnIds.mock.calls
      .filter(([event]) => event === "sessions.changed")
      .map(([, payload]) => (payload as { totalTokens?: number }).totalTokens);
    expect(totals).toEqual(Array.from({ length: patches }, (_, n) => 3_000 + n));
    expect(asyncOpens).toBe(0);
    expect(syncBytes).toBeLessThan(patches * ROW_READ_LIMIT);
  });

  test("resolving its key reads nothing of its transcript", async () => {
    await store({ ...BARE, label: "big one" });
    for (const p of [{ label: "big one" }, { sessionId: SESSION_ID }]) {
      const resolved = await resolveSessionKeyFromResolveParams({ cfg: loadedConfig.current, p });
      expect(resolved).toMatchObject({ ok: true, key: KEY });
    }
    await turnsOfTheLoop(20);
    expect(syncBytes).toBe(0);
    expect(asyncOpens).toBe(0);
  });
});
