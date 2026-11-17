import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "../chat-catalog/store.js";
import type { PlayerOneConfig } from "../config/config.js";
import type { SessionEntry } from "../config/sessions.js";
import { closeSessionsDb, setSessionsDbPathForTests } from "../config/sessions/sessions-db.js";
import { isSessionInArcTree } from "./arc-team-store.js";

/**
 * Whether a session is in an arc is what decides that a harness is sent to
 * `arc-harness` on its first prompt. The session store and the catalogue the
 * tree is read from are real; the rows are the shapes an arc leaves.
 */

// The config the lookups read, mocked where it is hoisted above every import.
const configState = vi.hoisted(() => ({ cfg: undefined as unknown }));

vi.mock("../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config/config.js")>()),
  loadConfig: () => configState.cfg ?? { session: { mainKey: "main", scope: "per-sender" } },
}));

const MANAGEMENT_CHAT = "agent:main:main";
const MANAGER = "agent:worker:subagent:a2a-manager";
const WORKER = "agent:worker:subagent:a2a-worker";
const HELPER = "agent:worker:subagent:a2a-helper";
const PLAIN_CHAT = "agent:main:plain";
const PLAIN_HELPER = "agent:worker:subagent:a2a-plain-helper";
const DIVISION = "leaflet-3f9a1c2e77b0";

let directory = "";
let previousStateDir: string | undefined;

const storePathOf = (agentId: string) => path.join(directory, "agents", agentId, "sessions", "sessions.json");

function seedStore(agentId: string, rows: Record<string, Partial<SessionEntry>>): void {
  fs.mkdirSync(path.dirname(storePathOf(agentId)), { recursive: true });
  fs.writeFileSync(storePathOf(agentId), JSON.stringify(rows), "utf8");
}

/** The rows an arc leaves: the management chat leads nothing, one manager leads a division, a worker and a helper sit under. */
function seed(rows: { main: Partial<SessionEntry>; managerLeads: boolean }): void {
  seedStore("main", {
    [MANAGEMENT_CHAT]: { sessionId: "s-main", updatedAt: 1, ...rows.main },
    [PLAIN_CHAT]: { sessionId: "s-plain", updatedAt: 1 },
  });
  seedStore("worker", {
    [MANAGER]: {
      sessionId: "s-manager",
      updatedAt: 1,
      spawnedBy: MANAGEMENT_CHAT,
      parentSessionKey: MANAGEMENT_CHAT,
      ...(rows.managerLeads ? { arcTeam: DIVISION, role: "manager", arcTeamsLed: [DIVISION] } : {}),
    },
    [WORKER]: {
      sessionId: "s-worker",
      updatedAt: 1,
      spawnedBy: MANAGER,
      parentSessionKey: MANAGER,
      ...(rows.managerLeads ? { arcTeam: DIVISION, role: "worker" } : {}),
    },
    [HELPER]: { sessionId: "s-helper", updatedAt: 1, spawnedBy: MANAGEMENT_CHAT, parentSessionKey: MANAGEMENT_CHAT },
    [PLAIN_HELPER]: { sessionId: "s-plain-helper", updatedAt: 1, spawnedBy: PLAIN_CHAT, parentSessionKey: PLAIN_CHAT },
  });
  const insert = getChatCatalogDb().prepare(
    `INSERT INTO session_index (sessionKey, sessionId, agentId, leadKey, rootKey, depth, messageCount, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, 0, '2026-11-10', '2026-11-10')`,
  );
  insert.run(MANAGEMENT_CHAT, "s-main", "main", null, MANAGEMENT_CHAT, 0);
  insert.run(MANAGER, "s-manager", "worker", MANAGEMENT_CHAT, MANAGEMENT_CHAT, 1);
  insert.run(WORKER, "s-worker", "worker", MANAGER, MANAGEMENT_CHAT, 2);
  insert.run(HELPER, "s-helper", "worker", MANAGEMENT_CHAT, MANAGEMENT_CHAT, 1);
  insert.run(PLAIN_CHAT, "s-plain", "main", null, PLAIN_CHAT, 0);
  insert.run(PLAIN_HELPER, "s-plain-helper", "worker", PLAIN_CHAT, PLAIN_CHAT, 1);
}

beforeEach(() => {
  previousStateDir = process.env.PLAYER_ONE_STATE_DIR;
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "arc-team-store-in-arc-"));
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setSessionsDbPathForTests(path.join(directory, "sessions.db"));
  setChatCatalogDbPathForTests(path.join(directory, "1p.db"));
  configState.cfg = {
    session: { mainKey: "main", store: path.join(directory, "agents", "{agentId}", "sessions", "sessions.json") },
    agents: { list: [{ id: "main", default: true }, { id: "worker" }] },
  } as PlayerOneConfig;
});

afterEach(() => {
  configState.cfg = undefined;
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  closeSessionsDb();
  setSessionsDbPathForTests(null);
  if (previousStateDir === undefined) {
    delete process.env.PLAYER_ONE_STATE_DIR;
  } else {
    process.env.PLAYER_ONE_STATE_DIR = previousStateDir;
  }
  fs.rmSync(directory, { recursive: true, force: true });
});

describe("whether a session is in an arc", () => {
  it("is so for the management chat, which leads no division, and for every session below it", () => {
    seed({ main: {}, managerLeads: true });

    expect(isSessionInArcTree(MANAGEMENT_CHAT)).toBe(true);
    expect(isSessionInArcTree(MANAGER)).toBe(true);
    expect(isSessionInArcTree(WORKER)).toBe(true);
    // A helper the management chat started beside the divisions: in the arc's tree, placed in none.
    expect(isSessionInArcTree(HELPER)).toBe(true);
  });

  it("is so for the main chat of an arc built when it led the first division itself", () => {
    seed({ main: { arcTeamsLed: [DIVISION] }, managerLeads: false });

    expect(isSessionInArcTree(MANAGEMENT_CHAT)).toBe(true);
    expect(isSessionInArcTree(HELPER)).toBe(true);
  });

  it("is not so for a chat with no division anywhere in its tree, nor its helpers", () => {
    seed({ main: {}, managerLeads: false });

    expect(isSessionInArcTree(MANAGEMENT_CHAT)).toBe(false);
    expect(isSessionInArcTree(MANAGER)).toBe(false);
    expect(isSessionInArcTree(HELPER)).toBe(false);
    expect(isSessionInArcTree(PLAIN_CHAT)).toBe(false);
    expect(isSessionInArcTree(PLAIN_HELPER)).toBe(false);
  });

  it("keeps a plain chat's tree apart from an arc beside it", () => {
    seed({ main: {}, managerLeads: true });

    expect(isSessionInArcTree(PLAIN_CHAT)).toBe(false);
    expect(isSessionInArcTree(PLAIN_HELPER)).toBe(false);
  });
});
