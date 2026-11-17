import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import { readSessionTeam, readSessionTeamTree } from "./session-team.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "./store.js";

/**
 * Which top chat is an arc's main chat, as a team read says it (`arcMain`):
 * the plan's management chat leads no division and has one below it, so the
 * answer cannot come from the chat's own row, and the browser's window of
 * recent helpers may not hold the division's lead.
 */

const entries = new Map<string, SessionEntry>();

vi.mock("../config/sessions/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config/sessions/store.js")>();
  return {
    ...actual,
    getManySessionEntries: (_storePath: string, keys: readonly string[]) =>
      new Map(keys.flatMap((key) => (entries.has(key) ? [[key, entries.get(key)!] as const] : []))),
  };
});

let directory = "";

const NOW = Date.parse("2026-11-17T12:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const MAIN = "agent:main:chat:management";
const MANAGER = "agent:main:subagent:manager";
const WORKER = "agent:main:subagent:worker";
const HELPER = "agent:main:subagent:helper";

beforeEach(() => {
  entries.clear();
  directory = mkdtempSync(join(tmpdir(), "player-one-session-team-arc-main-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function seed(key: string, params: { leadKey?: string; agoMs?: number; deleted?: boolean } = {}): void {
  const stamp = new Date(NOW - (params.agoMs ?? 0)).toISOString();
  const rootKey = params.leadKey ? MAIN : key;
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, 'main', ?, ?, ?, ?, 3, ?, ?, ?, ?)`,
    )
    .run(
      key,
      `sid-${key}`,
      `title ${key}`,
      params.leadKey ?? null,
      rootKey,
      params.leadKey ? 1 : 0,
      stamp,
      stamp,
      stamp,
      params.deleted ? stamp : null,
    );
}

function entry(key: string, fields: Partial<SessionEntry>): void {
  entries.set(key, { sessionId: `sid-${key}`, updatedAt: NOW, ...fields } as SessionEntry);
}

/** The shape an arc made since 17 Nov has: the main chat leads nothing, a manager below it leads the division. */
function newShapeArc(): void {
  seed(MAIN);
  seed(MANAGER, { leadKey: MAIN });
  entry(MANAGER, {
    reportsTo: MAIN,
    role: "manager",
    arcTeam: "leaflet-3f9a1c2e77b0",
    arcTeamsLed: ["leaflet-3f9a1c2e77b0"],
  });
}

describe("arcMain on a team read", () => {
  it("is true for a top chat no session started with a division below it, which leads none itself", () => {
    newShapeArc();
    const team = readSessionTeam({ sessionKey: MAIN, now: NOW });
    expect(team.current?.arcTeamsLed).toBeUndefined();
    expect(team.current?.arcMain).toBe(true);
  });

  it("is true while the division's lead is quiet, though the window of recent helpers does not hold it", () => {
    seed(MAIN);
    seed(MANAGER, { leadKey: MAIN, agoMs: 3 * DAY_MS });
    entry(MANAGER, { reportsTo: MAIN, role: "manager", arcTeam: "div-a1b2", arcTeamsLed: ["div-a1b2"] });
    const team = readSessionTeam({ sessionKey: MAIN, now: NOW });
    expect(team.helpers.active).toEqual([]);
    expect(team.current?.arcMain).toBe(true);
  });

  it("is true for a chat over several arcs", () => {
    newShapeArc();
    seed(WORKER, { leadKey: MAIN });
    entry(WORKER, { reportsTo: MAIN, role: "manager", arcTeam: "div-c3d4", arcTeamsLed: ["div-c3d4"] });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(true);
  });

  it("finds a division's lead past the first page of direct reports", () => {
    seed(MAIN);
    for (let i = 0; i < 101; i += 1) {
      seed(`agent:main:subagent:h${String(i).padStart(3, "0")}`, { leadKey: MAIN });
    }
    seed("agent:main:subagent:z-manager", { leadKey: MAIN });
    entry("agent:main:subagent:z-manager", {
      reportsTo: MAIN,
      role: "manager",
      arcTeam: "div-a1b2",
      arcTeamsLed: ["div-a1b2"],
    });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(true);
  });

  it("is false for a plain top chat, with helpers or without", () => {
    seed(MAIN);
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
    seed(HELPER, { leadKey: MAIN });
    entry(HELPER, { spawnedBy: MAIN });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
  });

  it("does not count a division whose lead is in the Trash, or one led by a session further down", () => {
    seed(MAIN);
    seed(MANAGER, { leadKey: MAIN, deleted: true });
    entry(MANAGER, { reportsTo: MAIN, role: "manager", arcTeam: "div-a1b2", arcTeamsLed: ["div-a1b2"] });
    seed(HELPER, { leadKey: MAIN });
    entry(HELPER, { spawnedBy: MAIN });
    const below = "agent:main:subagent:below";
    seed(below, { leadKey: HELPER });
    entry(below, { reportsTo: HELPER, arcTeam: "div-c3d4", arcTeamsLed: ["div-c3d4"] });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
  });

  it("is false for a top chat that has a role or a division of its own, whatever is below it", () => {
    newShapeArc();
    entry(MAIN, { role: "worker" });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
    entry(MAIN, { arcTeam: "div-e5f6" });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
  });

  it("is true for an arc built before 17 Nov, whose main chat led the first division itself", () => {
    seed(MAIN);
    entry(MAIN, { arcTeamsLed: ["div-7c41"] });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(true);
  });

  it("is not said of a division's lead or a worker, which have a chat above them", () => {
    newShapeArc();
    seed(WORKER, { leadKey: MANAGER });
    entry(WORKER, { reportsTo: MANAGER, role: "worker", arcTeam: "leaflet-3f9a1c2e77b0" });
    const manager = readSessionTeam({ sessionKey: MANAGER, now: NOW });
    expect(manager.current?.arcMain).toBeUndefined();
    const worker = readSessionTeam({ sessionKey: WORKER, now: NOW });
    expect(worker.current?.arcMain).toBeUndefined();
  });
});

describe("arcMain on the top of a lead chain", () => {
  it("is proven true when the chat on the chain that reports to the top leads a division", () => {
    newShapeArc();
    seed(WORKER, { leadKey: MANAGER });
    entry(WORKER, { reportsTo: MANAGER, role: "worker", arcTeam: "leaflet-3f9a1c2e77b0" });
    for (const asked of [MANAGER, WORKER]) {
      const team = readSessionTeam({ sessionKey: asked, now: NOW });
      expect(team.leads[0]?.key).toBe(MAIN);
      expect(team.leads[0]?.arcMain).toBe(true);
    }
  });

  it("says nothing, not false, when the chain does not show a division below the top", () => {
    newShapeArc();
    seed(HELPER, { leadKey: MAIN });
    entry(HELPER, { spawnedBy: MAIN });
    const team = readSessionTeam({ sessionKey: HELPER, now: NOW });
    expect(team.leads[0]?.key).toBe(MAIN);
    expect(team.leads[0]?.arcMain).toBeUndefined();
  });
});

describe("arcMain on a team tree", () => {
  it("judges the root in full and leaves every row below it unsaid", () => {
    newShapeArc();
    seed(HELPER, { leadKey: MAIN });
    entry(HELPER, { spawnedBy: MAIN });
    const rows = readSessionTeamTree({ rootKey: MAIN }).rows;
    expect(rows.find((row) => row.key === MAIN)?.arcMain).toBe(true);
    expect(rows.filter((row) => row.key !== MAIN).map((row) => row.arcMain)).toEqual([undefined, undefined]);
  });

  it("says false for the root of a tree with no division", () => {
    seed(MAIN);
    seed(HELPER, { leadKey: MAIN });
    entry(HELPER, { spawnedBy: MAIN });
    expect(readSessionTeamTree({ rootKey: MAIN }).rows.find((row) => row.key === MAIN)?.arcMain).toBe(false);
  });
});
