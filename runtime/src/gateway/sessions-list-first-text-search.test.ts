import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { sessionIndexOnMessage } from "../chat-catalog/session-index.js";
import { closeChatCatalogDbForTests, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import { clearConfigCache } from "../config/config.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { resolveStorePath } from "../config/sessions/paths.js";
import { SessionStore } from "../config/sessions/session-store.js";
import { closeSessionsDb, dbExplainForTests, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { setAuthoritativeSessionTitle } from "../sessions/session-title-authority.js";
import { listSessionsPageCooperatively, resolveGatewaySessionStoreTargets } from "./session-utils.js";

/**
 * #734: `sessions.list`'s search finds a chat by its first message.
 *
 * Since #727 the search matches stored fields in SQL and reads no transcript,
 * so a chat was findable by its first message only while its title still
 * quoted it. The derived title is the first line cut at 200 characters, and
 * the gateway's auto-title replaces it with a short summary once the first run
 * ends, so an ordinary chat lost it within a turn; a chat with no stored title
 * never had it. The chat catalogue keeps the first message's opening lines
 * (`session_index.firstText`), and the search now reads that column too, in
 * 1p.db, with no transcript read.
 *
 * Real here: the session store and the chat catalogue (each in a temp state
 * directory), the catalogue's own first-message writer, the title authority and
 * the listing.
 */

const AGENT_ID = "main";
const UNTITLED = "agent:main:aa:untitled-734";
const AUTO_TITLED = "agent:main:aa:auto-titled-734";
const OTHER = "agent:main:aa:other-734";

let tempRoot = "";
let previousStateDir: string | undefined;
let cfg: PlayerOneConfig;

async function seedChat(params: {
  sessionKey: string;
  updatedAt: number;
  firstMessage: string;
  title?: string;
  transcript?: string;
}): Promise<string> {
  const storePath = resolveStorePath(undefined, { agentId: AGENT_ID });
  const sessionId = `${params.sessionKey.split(":").at(-1)}-session`;
  let sessionFile: string | undefined;
  if (params.transcript !== undefined) {
    // A transcript on disk that says something the catalogue does not: if the
    // search ever read it, its words would match.
    sessionFile = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
    fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
    fs.writeFileSync(
      sessionFile,
      [
        JSON.stringify({ type: "session", id: sessionId, version: 3 }),
        JSON.stringify({ type: "message", message: { role: "user", content: params.transcript } }),
      ].join("\n") + "\n",
    );
  }
  await SessionStore.upsert(storePath, params.sessionKey, {
    sessionId,
    updatedAt: params.updatedAt,
    ...(sessionFile ? { sessionFile } : {}),
  } as SessionEntry);
  // The catalogue's own writer, as the before_message_write hook calls it.
  sessionIndexOnMessage({ sessionKey: params.sessionKey, text: params.firstMessage, role: "user", agentId: AGENT_ID });
  if (params.title) {
    await setAuthoritativeSessionTitle({
      sessionKey: params.sessionKey,
      agentId: AGENT_ID,
      title: params.title,
      source: "auto",
    });
  }
  return sessionFile ?? "";
}

async function matched(search: string, regex = false): Promise<string[]> {
  const result = await listSessionsPageCooperatively({ cfg, opts: { limit: 20, search, ...(regex ? { regex } : {}) } });
  expect(result.total).toBe(result.sessions.length);
  return result.sessions.map((session) => session.key);
}

beforeEach(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sessions-list-first-text-"));
  const stateDir = path.join(tempRoot, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = stateDir;
  setSessionsDbPathForTests(path.join(stateDir, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(stateDir, "1p.db"));
  clearConfigCache();
  cfg = { session: { mainKey: "main" }, agents: { list: [{ id: AGENT_ID, default: true }] } } as PlayerOneConfig;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  clearConfigCache();
  fs.rmSync(tempRoot, { recursive: true, force: true });
});

describe("sessions.list search and a chat's first message (#734)", () => {
  test("finds an untitled chat, and an auto-titled one, by words from its first message", async () => {
    await seedChat({
      sessionKey: UNTITLED,
      updatedAt: 1_700_000_003_000,
      // Words beyond the first line: never in a derived title either.
      firstMessage: "Morning!\nCould you plan the harbour lighting survey for Thursday?",
    });
    await seedChat({
      sessionKey: AUTO_TITLED,
      updatedAt: 1_700_000_002_000,
      firstMessage: "The quarterly lantern inventory is off by twelve units",
      title: "Inventory discrepancy",
    });
    await seedChat({
      sessionKey: OTHER,
      updatedAt: 1_700_000_001_000,
      firstMessage: "Something unrelated entirely",
    });

    expect(await matched("harbour lighting")).toEqual([UNTITLED]);
    // Case-insensitive, like every other searched field.
    expect(await matched("LANTERN INVENTORY")).toEqual([AUTO_TITLED]);
    // The title still matches as before.
    expect(await matched("discrepancy")).toEqual([AUTO_TITLED]);
    expect(await matched("harbour\\s+lighting", true)).toEqual([UNTITLED]);
    // A literal % stays literal here as well.
    expect(await matched("%")).toEqual([]);
    // Other filters still apply on top of it.
    const newerOnly = await listSessionsPageCooperatively({
      cfg,
      opts: { limit: 20, search: "lantern", updatedAfter: 1_700_000_002_500 },
    });
    expect(newerOnly.sessions).toEqual([]);
  });

  test("reads no transcript: words only a transcript holds are not found, and no transcript file is opened", async () => {
    const transcriptPath = await seedChat({
      sessionKey: UNTITLED,
      updatedAt: 1_700_000_003_000,
      firstMessage: "Could you plan the harbour lighting survey?",
      transcript: "zebra crossing appears only in the transcript",
    });
    expect(fs.existsSync(transcriptPath)).toBe(true);
    expect(await matched("harbour lighting")).toEqual([UNTITLED]);

    // A search that matches nothing builds no row, so any transcript read
    // here could only be the search's own. (A row that IS returned may still
    // read its transcript for usage when the stored figures are stale; that
    // is row building, not matching, and unchanged.)
    const readFileSync = vi.spyOn(fs, "readFileSync");
    const openSync = vi.spyOn(fs, "openSync");
    const readFile = vi.spyOn(fs.promises, "readFile");
    expect(await matched("zebra crossing")).toEqual([]);
    // Paths only: a file descriptor or a Buffer path is never a transcript here.
    const touched = [...readFileSync.mock.calls, ...openSync.mock.calls, ...readFile.mock.calls]
      .map((call) => call[0])
      .filter((file): file is string => typeof file === "string");
    expect(touched.filter((file) => file.endsWith(".jsonl"))).toEqual([]);
  });

  test("the page keeps its recency-index scan with the first-message keys in the search", () => {
    const targets = resolveGatewaySessionStoreTargets(cfg);
    const plan = dbExplainForTests(
      {
        namespaces: targets.map((target) => ({ namespace: target.agentId, agentPrefix: target.agentId })),
        search: "harbour",
        searchKeys: [UNTITLED, AUTO_TITLED],
      },
      { limit: 20 },
    );
    const rowsPlan = plan.filter((line) => line.startsWith("rows:")).join(" ");
    expect(rowsPlan).toContain("idx_sessions_recency");
    expect(rowsPlan).not.toContain("TEMP B-TREE");
  });
});
