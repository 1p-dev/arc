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

/** One level below its lead, as the catalogue stamps it: a lead chain is as long as the chat's depth. */
function depthBelow(leadKey: string | undefined): number {
  if (!leadKey) {
    return 0;
  }
  const sql = "SELECT depth FROM session_index WHERE sessionKey = ?";
  const row = getChatCatalogDb().prepare(sql).get(leadKey) as { depth?: number } | undefined;
  return Number(row?.depth ?? 0) + 1;
}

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
      depthBelow(params.leadKey),
      stamp,
      stamp,
      stamp,
      params.deleted ? stamp : null,
    );
}

/** Put a chat under another one in the catalogue, as a move does. */
function relead(key: string, leadKey: string, rootKey: string): void {
  const sql = "UPDATE session_index SET leadKey = ?, rootKey = ? WHERE sessionKey = ?";
  getChatCatalogDb().prepare(sql).run(leadKey, rootKey, key);
}

/** Make a chat's last message and creation older, so the window of recent helpers no longer holds it. */
function age(key: string, agoMs: number): void {
  const stamp = new Date(NOW - agoMs).toISOString();
  const sql = "UPDATE session_index SET lastTextAt = ?, createdAt = ? WHERE sessionKey = ?";
  getChatCatalogDb().prepare(sql).run(stamp, stamp, key);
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

  it("says false of a chat that now has one above it, which clears a flag held from when it was the top", () => {
    newShapeArc();
    const above = "agent:main:chat:above";
    seed(above);
    relead(MAIN, above, above);
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
  });

  it("is false when the chat's own row says a session started it, though the catalogue has no lead for it", () => {
    newShapeArc();
    entry(MAIN, { spawnedBy: "agent:main:chat:other" });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
  });

  it("says nothing, not false, when a report's row could not be read and none led", () => {
    seed(MAIN);
    // Recent, so the window holds it: the read has it in hand and no entry for it.
    seed(HELPER, { leadKey: MAIN });
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBeUndefined();
    // Quiet for three days, so only the catalogue scan reaches it.
    age(HELPER, 3 * DAY_MS);
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBeUndefined();
  });

  it("reads exactly one full page of plain reports as none leading", () => {
    seed(MAIN);
    for (let i = 0; i < 100; i += 1) {
      const key = `agent:main:subagent:p${String(i).padStart(3, "0")}`;
      seed(key, { leadKey: MAIN, agoMs: 2 * DAY_MS });
      entry(key, { spawnedBy: MAIN });
    }
    expect(readSessionTeam({ sessionKey: MAIN, now: NOW }).current?.arcMain).toBe(false);
  });

  it("is false for a division's lead or a worker, which have a chat above them", () => {
    newShapeArc();
    seed(WORKER, { leadKey: MANAGER });
    entry(WORKER, { reportsTo: MANAGER, role: "worker", arcTeam: "leaflet-3f9a1c2e77b0" });
    expect(readSessionTeam({ sessionKey: MANAGER, now: NOW }).current?.arcMain).toBe(false);
    expect(readSessionTeam({ sessionKey: WORKER, now: NOW }).current?.arcMain).toBe(false);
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

  it("proves it from a third level down as well, through the chain's chat that reports to the top", () => {
    newShapeArc();
    const deeper = "agent:main:subagent:deeper";
    seed(WORKER, { leadKey: MANAGER });
    entry(WORKER, { reportsTo: MANAGER, role: "worker", arcTeam: "leaflet-3f9a1c2e77b0" });
    seed(deeper, { leadKey: WORKER });
    entry(deeper, { reportsTo: WORKER, role: "worker", arcTeam: "leaflet-3f9a1c2e77b0" });
    const team = readSessionTeam({ sessionKey: deeper, now: NOW });
    expect(team.leads.map((lead) => lead.key)).toEqual([MAIN, MANAGER, WORKER]);
    expect(team.leads[0]?.arcMain).toBe(true);
    expect(team.current?.arcMain).toBe(false);
  });

  it("does not take a division led further down for one below the top", () => {
    seed(MAIN);
    seed(HELPER, { leadKey: MAIN });
    entry(HELPER, { spawnedBy: MAIN });
    seed(MANAGER, { leadKey: HELPER });
    entry(MANAGER, { reportsTo: HELPER, role: "manager", arcTeam: "div-a1b2", arcTeamsLed: ["div-a1b2"] });
    const team = readSessionTeam({ sessionKey: MANAGER, now: NOW });
    expect(team.leads.map((lead) => lead.key)).toEqual([MAIN, HELPER]);
    expect(team.leads[0]?.arcMain).toBeUndefined();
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
