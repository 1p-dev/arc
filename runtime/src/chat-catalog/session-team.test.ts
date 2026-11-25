import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import {
  __testing as sessionTeamTesting,
  DEFAULT_TEAM_ACTIVE_WINDOW_MS,
  readSessionTeam,
  readSessionTeamTree,
} from "./session-team.js";
import { closeChatCatalogDbForTests, getChatCatalogDb, setChatCatalogDbPathForTests } from "./store.js";

/**
 * The session entries the team rows are built from, keyed by session key.
 *
 * The catalogue rows are seeded into a temporary 1p.db below; the entry side
 * is a map here so a test can say what the store holds without writing one.
 * Empty by default, which is what these tests saw before it existed.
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

const NOW = Date.parse("2026-09-15T12:00:00.000Z");
const LEAD = "agent:main:chat:lead";
const HELPER_A = "agent:main:subagent:a";
const HELPER_B = "agent:main:subagent:b";

beforeEach(() => {
  entries.clear();
  directory = mkdtempSync(join(tmpdir(), "player-one-session-team-"));
  setChatCatalogDbPathForTests(join(directory, "1p.db"));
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
  /** The chat's first message as the catalogue stored it. */
  firstText?: string;
}): void {
  const stamp = new Date(NOW - (params.agoMs ?? 0)).toISOString();
  getChatCatalogDb()
    .prepare(
      `INSERT INTO session_index
         (sessionKey, sessionId, agentId, title, leadKey, rootKey, depth, messageCount,
          lastTextAt, createdAt, updatedAt, deletedAt, firstText)
       VALUES (?, ?, 'main', ?, ?, ?, ?, 3, ?, ?, ?, ?, ?)`,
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
      params.firstText ?? null,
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

  it("fills the list up to minHelpers with the most recent older helpers, window first", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    for (let i = 0; i < 3; i += 1) {
      seed({ key: `${HELPER_A}-new-${i}`, leadKey: LEAD, rootKey: LEAD, depth: 1, agoMs: (i + 1) * 1_000 });
    }
    for (let i = 0; i < 12; i += 1) {
      seed({
        key: `${HELPER_A}-old-${i}`,
        leadKey: LEAD,
        rootKey: LEAD,
        depth: 1,
        agoMs: DEFAULT_TEAM_ACTIVE_WINDOW_MS + (i + 1) * 60_000,
      });
    }
    // The strip's read: the window alone.
    const windowed = readSessionTeam({ sessionKey: LEAD, now: NOW });
    expect(windowed.helpers.active).toHaveLength(3);
    expect(windowed.helpers.moreCount).toBe(12);
    // The sidebar's read: at least ten, the three active first, then the
    // seven most recent older ones, and the rest still counted.
    const padded = readSessionTeam({ sessionKey: LEAD, minHelpers: 10, now: NOW });
    expect(padded.helpers.active.map((row) => row.key)).toEqual([
      ...[0, 1, 2].map((i) => `${HELPER_A}-new-${i}`),
      ...[0, 1, 2, 3, 4, 5, 6].map((i) => `${HELPER_A}-old-${i}`),
    ]);
    expect(padded.helpers.moreCount).toBe(5);
    expect(padded.totalHelpers).toBe(15);
    // A window that already holds enough is not padded.
    const enough = readSessionTeam({ sessionKey: LEAD, minHelpers: 2, now: NOW });
    expect(enough.helpers.active).toHaveLength(3);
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

describe("readSessionTeamTree", () => {
  const GRANDCHILD = "agent:main:subagent:grandchild";

  it("returns a three-level team in depth order, with parents and children linked", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_B, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    seed({ key: GRANDCHILD, leadKey: HELPER_A, rootKey: LEAD, depth: 2 });

    const tree = readSessionTeamTree({ rootKey: LEAD });
    expect(tree.rootKey).toBe(LEAD);
    expect(tree.truncated).toBe(false);
    // Depth first, then key within a depth: the modal lays out by depth and
    // the order must not depend on when each row last spoke.
    expect(tree.rows.map((row) => [row.key, row.depth])).toEqual([
      [LEAD, 0],
      [HELPER_A, 1],
      [HELPER_B, 1],
      [GRANDCHILD, 2],
    ]);
    const byKey = new Map(tree.rows.map((row) => [row.key, row]));
    expect(byKey.get(GRANDCHILD)?.parentKey).toBe(HELPER_A);
    expect(byKey.get(HELPER_A)?.childKeys).toEqual([GRANDCHILD]);
    expect(byKey.get(LEAD)?.childKeys).toEqual([HELPER_A, HELPER_B]);
    // The same row shape session_team.get answers with.
    expect(byKey.get(LEAD)).toMatchObject({ agentId: "main", role: "root", messageCount: 3, rootKey: LEAD });
    // The chat's title rides on the row, so the tree's popup can name the chat.
    expect(byKey.get(LEAD)?.displayName).toBe(`title ${LEAD}`);
  });

  it("stops at the limit and says so", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    for (let i = 0; i < 5; i += 1) {
      seed({ key: `${HELPER_A}-${i}`, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    }
    const tree = readSessionTeamTree({ rootKey: LEAD, limit: 3 });
    expect(tree.rows).toHaveLength(3);
    expect(tree.truncated).toBe(true);
    expect(tree.rows[0]?.key).toBe(LEAD);

    const whole = readSessionTeamTree({ rootKey: LEAD, limit: 6 });
    expect(whole.rows).toHaveLength(6);
    expect(whole.truncated).toBe(false);
  });

  it("finds the root from any chat in the team when given a session key", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    seed({ key: GRANDCHILD, leadKey: HELPER_A, rootKey: LEAD, depth: 2 });

    const tree = readSessionTeamTree({ sessionKey: GRANDCHILD });
    expect(tree.rootKey).toBe(LEAD);
    expect(tree.rows.map((row) => row.key)).toEqual([LEAD, HELPER_A, GRANDCHILD]);
  });

  it("answers an empty tree for a chat the catalogue has never indexed", () => {
    expect(readSessionTeamTree({ sessionKey: "agent:main:chat:unknown" })).toEqual({
      rootKey: "agent:main:chat:unknown",
      rows: [],
      truncated: false,
    });
  });

  it("leaves trashed rows out", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    seed({ key: HELPER_B, leadKey: LEAD, rootKey: LEAD, depth: 1, deleted: true });
    expect(readSessionTeamTree({ rootKey: LEAD }).rows.map((row) => row.key)).toEqual([LEAD, HELPER_A]);
  });

  it("puts a root that was never stamped with its own rootKey at the top rather than orphaning its helpers", () => {
    seed({ key: LEAD, rootKey: null, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    const tree = readSessionTeamTree({ sessionKey: LEAD });
    expect(tree.rows.map((row) => row.key)).toEqual([LEAD, HELPER_A]);
    expect(tree.truncated).toBe(false);
  });
});

describe("the spawner's title and description on a team row", () => {
  it("carries the description beside the displayName, on the slice and on the tree", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({ key: HELPER_A, leadKey: LEAD, rootKey: LEAD, depth: 1 });
    entries.set(HELPER_A, {
      sessionId: "sid-helper-a",
      updatedAt: NOW,
      label: "team-chat-main-9535a455",
      description: "Rebuilding the settings page so it loads without a flash.",
    } as SessionEntry);

    const helper = readSessionTeam({ sessionKey: LEAD, now: NOW }).helpers.active[0];
    // The title names the chat and the description says what it is for; the
    // spawn label stays on the row for the surfaces that still want it.
    expect(helper?.displayName).toBe(`title ${HELPER_A}`);
    expect(helper?.description).toBe("Rebuilding the settings page so it loads without a flash.");
    expect(helper?.label).toBe("team-chat-main-9535a455");

    const treeRow = readSessionTeamTree({ rootKey: LEAD }).rows.find((row) => row.key === HELPER_A);
    expect(treeRow?.displayName).toBe(`title ${HELPER_A}`);
    expect(treeRow?.description).toBe("Rebuilding the settings page so it loads without a flash.");
  });

  it("carries the start of the first message, cut short, and null for a chat that has not spoken", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    seed({
      key: HELPER_A,
      leadKey: LEAD,
      rootKey: LEAD,
      depth: 1,
      firstText: `Fix the login form\n${"x".repeat(2000)}`,
    });
    const rows = readSessionTeamTree({ rootKey: LEAD }).rows;
    const helper = rows.find((row) => row.key === HELPER_A);
    expect(helper?.firstText?.startsWith("Fix the login form\n")).toBe(true);
    // The read takes the start only: a long first message never rides on every row.
    expect(helper?.firstText?.length).toBe(400);
    expect(rows.find((row) => row.key === LEAD)?.firstText).toBeNull();
  });

  it("leaves the description off a chat nobody described", () => {
    seed({ key: LEAD, rootKey: LEAD, depth: 0 });
    expect(readSessionTeam({ sessionKey: LEAD, now: NOW }).current?.description).toBeUndefined();
  });
});

describe("a branch read, one level at a time", () => {
  it("finds a level's rows through an index on the lead, not a scan of the whole team", () => {
    const plan = getChatCatalogDb()
      .prepare(`EXPLAIN QUERY PLAN ${sessionTeamTesting.rowsUnderSql(2, true)}`)
      .all(LEAD, HELPER_A, HELPER_B, HELPER_A, 50) as Array<{ detail: string }>;
    const details = plan.map((step) => step.detail).join("\n");
    // Printed so a failure shows the plan it got.
    expect({ details }).toMatchObject({ details: expect.stringContaining("idx_session_index_root_lead") });
    expect(details).toMatch(/rootKey=\? AND leadKey=\?/);
  });
});
