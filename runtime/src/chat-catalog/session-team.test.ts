import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_TEAM_ACTIVE_WINDOW_MS, readSessionTeam } from "./session-team.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "./store.js";

let directory = "";

const NOW = Date.parse("2026-09-15T12:00:00.000Z");
const LEAD = "agent:main:chat:lead";
const HELPER_A = "agent:main:subagent:a";
const HELPER_B = "agent:main:subagent:b";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "easy-session-team-"));
  setChatCatalogDbPathForTests(join(directory, "easy.db"));
});

afterEach(() => {
  closeChatCatalogDbForTests();
  setChatCatalogDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function seed(params: {
  key: string;
  leadKey?: string | null;
  rootKey?: string | null;
  depth?: number;
  agoMs?: number;
  deleted?: boolean;
  /** A chat that has been created but has not produced a message yet. */
  silent?: boolean;
}): void {
  const stamp = new Date(NOW - (params.agoMs ?? 0)).toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt)
       VALUES (?, ?, 'main', ?, ?, ?, ?, 3, ?, ?, ?, ?)`,
    )
    .run(
      params.key,
      `sid-${params.key}`,
      `title ${params.key}`,
      params.leadKey ?? null,
      params.rootKey ?? null,
      params.depth ?? 0,
      params.silent ? null : stamp,
      stamp,
      stamp,
      params.deleted ? stamp : null,
    );
}

describe("readSessionTeam", () => {
  it("returns a team of one for a chat the catalogue has never indexed", () => {
    const team = readSessionTeam({ sessionKey: "agent:main:chat:unknown", now: NOW });
    expect(team).toEqual({
      rootKey: "agent:main:chat:unknown",
      depthMax: 0,
      leads: [],
      current: null,
      helpers: { active: [], moreCount: 0 },
      totalHelpers: 0,
    });
  });

  it("reports a lead chat with no helpers as depth 0, so the tree icon stays hidden", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.depthMax).toBe(0);
    expect(team.leads).toEqual([]);
    expect(team.totalHelpers).toBe(0);
    expect(team.current?.key).toBe(LEAD);
  });

  it("returns a lead's helpers newest first, and reports the team depth", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1, agoMs: 60_000 });
    seed({ key: HELPER_B, leadKey: LEAD, rootKey: LEAD, depth: 1, agoMs: 10_000 });

    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.rootKey).toBe(LEAD);
    expect(team.depthMax).toBe(1);
    expect(team.helpers.active.map((row) => row.key)).toEqual([HELPER_B, HELPER_A]);
    expect(team.totalHelpers).toBe(2);
    expect(team.helpers.moreCount).toBe(0);
  });

  it("shows a helper that has been spawned but has not spoken yet", () => {
    // The avatar strip reads this, and an operator watching for a teammate to
    // appear watches the seconds between its spawn and its first message. A
    // chat created inside the window is active, `lastTextAt` or no.
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1, agoMs: 2_000, silent: true });

    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.helpers.active.map((row) => row.key)).toEqual([HELPER_A]);
    expect(team.helpers.moreCount).toBe(0);
  });

  it("still retires a chat created outside the window and never used", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({
      key: HELPER_A,
      leadKey: LEAD,
      rootKey: LEAD,
      depth: 1,
      agoMs: DEFAULT_TEAM_ACTIVE_WINDOW_MS + 60_000,
      silent: true,
    });

    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.helpers.active).toEqual([]);
    expect(team.helpers.moreCount).toBe(1);
  });

  it("moves helpers older than the window behind More helpers without reading them", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1, agoMs: 60_000 });
    seed({
      key: HELPER_B,
      leadKey: LEAD,
      rootKey: LEAD,
      depth: 1,
      agoMs: DEFAULT_TEAM_ACTIVE_WINDOW_MS + 60_000,
    });

    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.helpers.active.map((row) => row.key)).toEqual([HELPER_A]);
    // Counted in SQL, not returned: the brief's rule is that nothing on a
    // sidebar path reads more rows than it returns.
    expect(team.helpers.moreCount).toBe(1);
    expect(team.totalHelpers).toBe(2);
  });

  it("caps the helper page and counts the remainder", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    for (let i = 0; i < 10; i += 1) {
      seed({ key: `${HELPER_A}-${i}`, leadKey: LEAD, rootKey: LEAD, depth: 1, agoMs: i * 1_000 });
    }
    const team = readSessionTeam({ sessionKey: LEAD, helperLimit: 4, now: NOW });
    expect(team.helpers.active).toHaveLength(4);
    expect(team.helpers.moreCount).toBe(6);
    expect(team.totalHelpers).toBe(10);
  });

  it("returns the complete lead chain, root first, from a third-level helper", () => {
    const grandchild = "agent:main:subagent:grandchild";
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    seed({ key: grandchild, leadKey: HELPER_A, rootKey: LEAD, depth: 2 });

    const team = readSessionTeam({ sessionKey: grandchild, now: NOW });
    expect(team.leads.map((row) => row.key)).toEqual([LEAD, HELPER_A]);
    expect(team.current?.depth).toBe(2);
    expect(team.depthMax).toBe(2);
  });

  it("stops the lead chain at a cycle instead of looping", () => {
    // A corrupt chain is a display problem; a loop is an outage.
    seed({ key: LEAD, leadKey: HELPER_A, rootKey: LEAD, depth: 3 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 2 });
    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.leads.length).toBeLessThanOrEqual(3);
  });

  it("ignores trashed rows on both the chain and the helper list", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    seed({ key: HELPER_B, leadKey: LEAD, rootKey: LEAD, depth: 1, deleted: true });

    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.helpers.active.map((row) => row.key)).toEqual([HELPER_A]);
    expect(team.totalHelpers).toBe(1);
  });

  it("treats an unprojected row as its own root rather than grouping every null root together", () => {
    // Two unbackfilled chats must not read as one team just because both have
    // rootKey NULL.
    seed({ key: LEAD, rootKey: null, depth: 0 });
    seed({ key: HELPER_B, rootKey: null, depth: 0 });
    const team = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(team.rootKey).toBe(LEAD);
    expect(team.totalHelpers).toBe(0);
  });
});
