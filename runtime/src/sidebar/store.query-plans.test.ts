import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { migratePlayerOneDb } from "../player-one-db/schema.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import { listSidebarChats, type SidebarChatListOptions } from "./store.js";

/**
 * Whole-scan audit row 6. `sidebar.chats.list` runs on every message in every
 * chat, and each call sorted the whole of session_index, up to three times; with
 * "All projects" and folder stats it also joined a json_each of every folder
 * assignment to every chat, which was quadratic (5.4 s at 10k chats). Each
 * statement must now reach its rows through an index, so a page costs about a
 * page whatever the chat count.
 */

const OTHER_PROJECT = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

function seed(count: number, analyze: boolean): void {
  const db = getPlayerOneDb();
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, 'other', ?, ?)").run(
    OTHER_PROJECT,
    now,
    now,
  );
  const entries = Array.from({ length: count }, (_, index) => {
    const timestamp = new Date(Date.UTC(2026, 10, 1) - index * 60_000).toISOString();
    return {
      sessionKey: `agent:${index % 3 === 0 ? "main" : "coder"}:aa:chat-${String(index).padStart(5, "0")}`,
      sessionId: `chat-${index}`,
      agentId: index % 3 === 0 ? "main" : "coder",
      title: `chat ${index}`,
      messageCount: 2,
      unreadAgentCount: index % 7 === 0 ? 1 : 0,
      lastTextAt: index % 11 === 0 ? undefined : timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
  });
  importChats(entries);
  const insertParticipation = db.prepare(
    `INSERT INTO session_operator_last (operator_id, session_key, last_at, project_id, agent_id)
     VALUES (?, ?, ?, ?, ?)`,
  );
  entries.forEach((entry, index) => {
    if (index % 2 === 0) {
      insertParticipation.run("op-1", entry.sessionKey, entry.updatedAt, DEFAULT_PROJECT_ID, entry.agentId);
    }
  });
  const assign: Record<string, string> = {};
  entries.forEach((entry, index) => {
    if (index % 5 === 0) {
      assign[entry.sessionKey] = `f${index % 3}`;
    }
  });
  patchUiPrefs({
    [`chatFolders:${DEFAULT_PROJECT_ID}`]: {
      folders: [0, 1, 2].map((index) => ({ id: `f${index}`, name: `F${index}` })),
      assign,
    },
    [`chatFolders:${OTHER_PROJECT}`]: { folders: [{ id: "g0", name: "G0" }], assign: {} },
  });
  if (analyze) {
    db.exec("ANALYZE");
  }
}

/** Every statement listSidebarChats runs, with the query plan SQLite chose for it. */
function plansOf(options: SidebarChatListOptions): string[][] {
  const real = getPlayerOneDb();
  const plans: string[][] = [];
  const recording: DatabaseSync = new Proxy(real, {
    get(target, property) {
      if (property === "prepare") {
        return (sql: string) => {
          const statement = target.prepare(sql);
          return {
            all: (...params: SQLInputValue[]) => {
              plans.push(
                (target.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>).map(
                  (row) => row.detail,
                ),
              );
              return statement.all(...params);
            },
          };
        };
      }
      return Reflect.get(target, property, target) as unknown;
    },
  });
  listSidebarChats(options, recording);
  return plans;
}

/**
 * A plan that reads every chat (in scope): session_index scanned without an
 * index, an automatic index built over it, the folder assignments read out of
 * JSON per statement, or chats read some other way than by key and then
 * sorted. Sorting rows met by key is fine: those are one folder's chats, found
 * from its assignments.
 */
function readsEveryChat(plan: string[]): boolean {
  const chatLines = plan.filter((detail) =>
    /^(SCAN|SEARCH) (chat|source_chat|session_index|participation|session_operator_last)\b/.test(detail),
  );
  const bareScan = chatLines.some((detail) => detail.startsWith("SCAN") && !/USING (COVERING )?INDEX/.test(detail));
  const automatic = chatLines.some((detail) => detail.includes("AUTOMATIC"));
  const assignmentsFromJson = plan.some((detail) => detail.startsWith("SCAN assignment VIRTUAL TABLE"));
  const sorted = plan.some((detail) => detail.includes("USE TEMP B-TREE FOR ORDER BY"));
  const notByKey = chatLines.some(
    (detail) =>
      !/USING INDEX sqlite_autoindex_session_index_1 \(sessionKey=\?\)/.test(detail) &&
      !/USING INDEX sqlite_autoindex_session_operator_last_1 \(operator_id=\? AND session_key=\?\)/.test(detail),
  );
  return bareScan || automatic || assignmentsFromJson || (sorted && notByKey);
}

describe("sidebar.chats.list reads by index, not by scanning every chat", () => {
  const folderRefs = [
    { projectId: DEFAULT_PROJECT_ID, folderId: "f0" },
    { projectId: DEFAULT_PROJECT_ID, folderId: "f1" },
  ];

  // The page itself (the first statement) must walk the index that matches its
  // scope: one Project's recency, every chat's recency, or one folder's
  // assignments.
  it.each([
    [
      "one Project, as the UI sends it",
      { projectId: DEFAULT_PROJECT_ID, folder: null, includeFolderStats: true, prefetchFolders: folderRefs },
      /^SEARCH chat USING INDEX idx_session_index_project_sort_recency \(projectId=\?\)/,
    ],
    [
      "All projects with every Project's folders",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        allProjects: true,
        allProjectFolders: true,
        includeFolderStats: true,
        prefetchFolders: folderRefs,
      },
      /^SCAN chat USING INDEX idx_session_index_sort_recency/,
    ],
    [
      "one folder's next page",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: folderRefs[0],
        cursor: { sortAt: "2026-10-31T00:00:00.000Z", sessionKey: "agent:main:aa:chat-00010" },
      },
      /^SEARCH assignment USING COVERING INDEX idx_chat_folder_assignments_folder/,
    ],
    [
      "My chats: All projects, All agents",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        allProjects: true,
        allProjectFolders: true,
        participatedByOperatorId: "op-1",
        includeFolderStats: true,
        prefetchFolders: folderRefs,
      },
      /^SEARCH participation USING COVERING INDEX idx_session_operator_last_recency \(operator_id=\?\)/,
    ],
    [
      "My chats: one Project, All agents",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        participatedByOperatorId: "op-1",
        includeFolderStats: true,
        prefetchFolders: folderRefs,
      },
      /^SEARCH participation USING COVERING INDEX idx_session_operator_last_project_recency \(operator_id=\? AND project_id=\?\)/,
    ],
    [
      "My chats: All projects, one agent",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        allProjects: true,
        allProjectFolders: true,
        agentId: "main",
        participatedByOperatorId: "op-1",
      },
      /^SEARCH participation USING COVERING INDEX idx_session_operator_last_agent_recency \(operator_id=\? AND agent_id=\?\)/,
    ],
    [
      "My chats: one Project, one agent",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        agentId: "main",
        participatedByOperatorId: "op-1",
      },
      /^SEARCH participation USING COVERING INDEX idx_session_operator_last_project_agent_recency \(operator_id=\? AND project_id=\? AND agent_id=\?\)/,
    ],
    [
      "My chats: one folder's next page",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: folderRefs[0],
        participatedByOperatorId: "op-1",
        cursor: { sortAt: "2026-10-31T00:00:00.000Z", sessionKey: "agent:main:aa:chat-00010" },
      },
      /^SEARCH assignment USING COVERING INDEX idx_chat_folder_assignments_folder/,
    ],
    [
      "All projects with includePinned",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        allProjects: true,
        allProjectFolders: true,
        includePinned: true,
        includeFolderStats: true,
        prefetchFolders: folderRefs,
      },
      /^SCAN chat USING INDEX idx_session_index_sort_recency/,
    ],
    [
      "My chats: All projects, All agents, includePinned",
      {
        projectId: DEFAULT_PROJECT_ID,
        folder: null,
        allProjects: true,
        allProjectFolders: true,
        participatedByOperatorId: "op-1",
        includePinned: true,
        includeFolderStats: true,
        prefetchFolders: folderRefs,
      },
      /^SEARCH participation USING COVERING INDEX idx_session_operator_last_recency \(operator_id=\?\)/,
    ],
    [
      "the pinned chats of one Project",
      { projectId: DEFAULT_PROJECT_ID, folder: null, pinnedOnly: true },
      /^SCAN chat USING INDEX idx_session_index_pinned_recency/,
    ],
    [
      "the pinned chats with a person's own times, each found by its key",
      { projectId: DEFAULT_PROJECT_ID, folder: null, pinnedOnly: true, lastWrittenByOperatorId: "op-1" },
      /^SEARCH participation USING INDEX sqlite_autoindex_session_operator_last_1 \(operator_id=\? AND session_key=\?\)/,
    ],
  ] as Array<[string, SidebarChatListOptions, RegExp]>)("%s", (_name, options, pageAccess) => {
    for (const analyze of [false, true]) {
      closePlayerOneDb();
      setPlayerOneDbPathForTests(":memory:");
      seed(400, analyze);
      const plans = plansOf(options);
      expect(plans.length).toBeGreaterThan(0);
      expect(
        plans[0].some((detail) => pageAccess.test(detail)),
        `analyze=${analyze}: ${plans[0].join(" | ")}`,
      ).toBe(true);
      for (const plan of plans) {
        expect(readsEveryChat(plan), `analyze=${analyze}: ${plan.join(" | ")}`).toBe(false);
        expect(
          plan.some((detail) => /^SCAN queued\b/.test(detail)),
          `analyze=${analyze}: ${plan.join(" | ")}`,
        ).toBe(false);
      }
    }
  });
});

describe("chat_folder_assignments follows the chatFolders preference", () => {
  const rows = () =>
    getPlayerOneDb()
      .prepare(
        "SELECT project_id, session_key, folder_id FROM chat_folder_assignments ORDER BY project_id, session_key",
      )
      .all();

  it("is written, replaced and removed with the preference, and ignores other keys", () => {
    getPlayerOneDb();
    patchUiPrefs({
      [`chatFolders:${DEFAULT_PROJECT_ID}`]: {
        folders: [{ id: "f0", name: "F0" }],
        assign: { "agent:main:aa:a": "f0", "agent:main:aa:b": 7, "agent:main:aa:c": "f0" },
      },
      "chatFoldersView:allProjects": { assign: { "agent:main:aa:x": "f0" } },
    });
    // Only string folder ids, as the sidebar always read them.
    expect(rows()).toEqual([
      { project_id: DEFAULT_PROJECT_ID, session_key: "agent:main:aa:a", folder_id: "f0" },
      { project_id: DEFAULT_PROJECT_ID, session_key: "agent:main:aa:c", folder_id: "f0" },
    ]);

    patchUiPrefs({ [`chatFolders:${DEFAULT_PROJECT_ID}`]: { folders: [], assign: { "agent:main:aa:d": "f9" } } });
    expect(rows()).toEqual([{ project_id: DEFAULT_PROJECT_ID, session_key: "agent:main:aa:d", folder_id: "f9" }]);

    getPlayerOneDb().prepare("DELETE FROM ui_preferences WHERE key = ?").run(`chatFolders:${DEFAULT_PROJECT_ID}`);
    expect(rows()).toEqual([]);
  });

  it("is rebuilt from the preferences when the database opens", () => {
    patchUiPrefs({
      [`chatFolders:${DEFAULT_PROJECT_ID}`]: {
        folders: [{ id: "f0", name: "F0" }],
        assign: { "agent:main:aa:a": "f0" },
      },
    });
    // A database written without the triggers, e.g. restored from before them.
    getPlayerOneDb().exec("DELETE FROM chat_folder_assignments");
    getPlayerOneDb().prepare("INSERT INTO chat_folder_assignments VALUES ('stale', 'agent:main:aa:z', 'f0')").run();

    migratePlayerOneDb(getPlayerOneDb());

    expect(rows()).toEqual([{ project_id: DEFAULT_PROJECT_ID, session_key: "agent:main:aa:a", folder_id: "f0" }]);
  });
});
