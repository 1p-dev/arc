import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSessionInputQueueStore } from "../agents/session-input/store.js";
import {
  sessionIndexGet,
  sessionIndexSetHarnessMode,
  sessionIndexSetKind,
  sessionIndexSetLineage,
  sessionIndexSetParticipantCountAsync,
} from "../chat-catalog/session-index.js";
import { importChats } from "../chat-catalog/store.js";
import { closePlayerOneDb, getPlayerOneDb, setPlayerOneDbPathForTests } from "../player-one-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { ARC_APP_SOURCE_CHANNEL, PLATFORM_CALLER_SOURCE_CHANNEL } from "../sessions/remote-author.js";
import { CHAT_TRASH_TYPE } from "../trash/types.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import { readSidebarChat } from "./chat-row.js";
import { recordOperatorParticipation } from "./operator-participation.js";
import { listSidebarChats } from "./store.js";
import { readSidebarUnreadSummary } from "./unread-summary.js";

const PROJECT_ID = DEFAULT_PROJECT_ID;
const OTHER_PROJECT = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";

function folder(projectId: string, folderId: string) {
  return { projectId, folderId };
}

function stampProject(sessionKey: string, projectId: string) {
  const now = new Date().toISOString();
  getPlayerOneDb()
    .prepare("INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)")
    .run(projectId, `project-${projectId.slice(0, 8)}`, now, now);
  getPlayerOneDb()
    .prepare(
      "INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)" +
        " ON CONFLICT(session_key) DO UPDATE SET project_id = excluded.project_id",
    )
    .run(sessionKey, projectId, now);
}

function chat(
  sessionKey: string,
  minute: number,
  options: {
    agentId?: string;
    pinned?: boolean;
    archived?: boolean;
    unread?: number;
  } = {},
) {
  const timestamp = new Date(Date.UTC(2026, 6, 29, 12, 0, 0) + minute * 60_000).toISOString();
  importChats([
    {
      sessionKey,
      sessionId: `${sessionKey}-id`,
      agentId: options.agentId ?? "main",
      title: sessionKey,
      isPinned: options.pinned,
      unreadAgentCount: options.unread,
      messageCount: 2,
      lastTextAt: timestamp,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  ]);
  if (options.archived) {
    getPlayerOneDb().prepare("UPDATE session_index SET isArchived = 1 WHERE sessionKey = ?").run(sessionKey);
  }
}

beforeEach(() => {
  setPlayerOneDbPathForTests(":memory:");
});

afterEach(() => {
  closePlayerOneDb();
  setPlayerOneDbPathForTests(null);
});

describe("Project and agent are independent scopes", () => {
  // Each axis filters only when narrowed:
  //   one project + all agents -> everything filed there, whatever the agent
  //   all projects + one agent -> that agent everywhere
  //   both narrowed            -> the intersection
  //   both wide                -> everything
  function seed() {
    chat("agent:bot:main", 8, { agentId: "bot" }); // unstamped -> Default
    chat("agent:bot:aa:other", 7, { agentId: "bot" });
    stampProject("agent:bot:aa:other", OTHER_PROJECT);
    chat("agent:other:aa:default", 6, { agentId: "other" }); // unstamped -> Default
    chat("agent:other:aa:other", 5, { agentId: "other" });
    stampProject("agent:other:aa:other", OTHER_PROJECT);
  }

  const keys = (result: { sessions: Array<{ sessionKey: string }> }) => result.sessions.map((row) => row.sessionKey);

  it("one Project + all agents returns everything filed there, whatever the agent", () => {
    seed();
    // `bot` is not a member of Default in this scenario -- irrelevant, the
    // chat's own Project link is what decides.
    expect(keys(listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folder: null }))).toEqual([
      "agent:bot:main",
      "agent:other:aa:default",
    ]);
    expect(keys(listSidebarChats({ projectId: OTHER_PROJECT, folder: null }))).toEqual([
      "agent:bot:aa:other",
      "agent:other:aa:other",
    ]);
  });

  it("all Projects + one agent returns that agent everywhere", () => {
    seed();
    expect(
      keys(
        listSidebarChats({
          projectId: DEFAULT_PROJECT_ID,
          folder: null,
          agentId: "bot",
          allProjects: true,
        }),
      ),
    ).toEqual(["agent:bot:main", "agent:bot:aa:other"]);
  });

  it("both narrowed intersects", () => {
    seed();
    expect(keys(listSidebarChats({ projectId: OTHER_PROJECT, folder: null, agentId: "bot" }))).toEqual([
      "agent:bot:aa:other",
    ]);
  });

  it("all Projects + all agents returns everything", () => {
    seed();
    expect(keys(listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folder: null, allProjects: true }))).toEqual([
      "agent:bot:main",
      "agent:bot:aa:other",
      "agent:other:aa:default",
      "agent:other:aa:other",
    ]);
  });
});

describe("sidebar chat pages", () => {
  it("pages unfiled and folder chats independently with a stable cursor", () => {
    for (let minute = 0; minute < 6; minute += 1) {
      chat(`agent:main:aa:chat-${minute}`, minute, { unread: minute });
    }
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: {
          "agent:main:aa:chat-1": "work",
          "agent:main:aa:chat-3": "work",
          "agent:main:aa:chat-5": "work",
        },
      },
    });

    const firstRecent = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      limit: 2,
      includeFolderStats: true,
    });
    expect(firstRecent.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:chat-4", "agent:main:aa:chat-2"]);
    expect(firstRecent.folderStats).toEqual([
      { projectId: PROJECT_ID, folderId: "work", chatCount: 3, unreadCount: 9 },
    ]);

    const secondRecent = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      limit: 2,
      cursor: firstRecent.nextCursor!,
    });
    expect(secondRecent.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:chat-0"]);
    expect(secondRecent.nextCursor).toBeNull();

    const folderPage = listSidebarChats({
      projectId: PROJECT_ID,
      folder: folder(PROJECT_ID, "work"),
      limit: 2,
    });
    expect(folderPage.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:chat-5", "agent:main:aa:chat-3"]);
    expect(folderPage.nextCursor).not.toBeNull();
  });

  it("treats dangling assignments as unfiled and excludes pinned or archived chats", () => {
    chat("agent:main:aa:recent", 1);
    chat("agent:main:aa:dangling", 2);
    chat("agent:main:aa:pinned", 3, { pinned: true });
    chat("agent:main:aa:archived", 4, { archived: true });
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: {
          "agent:main:aa:dangling": "missing",
          "agent:main:aa:pinned": "work",
          "agent:main:aa:archived": "work",
        },
      },
    });

    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null }).sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:dangling",
      "agent:main:aa:recent",
    ]);
    expect(listSidebarChats({ projectId: PROJECT_ID, folder: folder(PROJECT_ID, "work") }).sessions).toEqual([]);
    expect(
      listSidebarChats({
        projectId: PROJECT_ID,
        folder: null,
        includeFolderStats: true,
      }).folderStats,
    ).toEqual([]);
  });

  it("keeps legacy global rows while applying only the requested Project's folders", () => {
    chat("agent:main:aa:default-folder", 2);
    chat("agent:main:aa:other-folder", 1);
    stampProject("agent:main:aa:other-folder", OTHER_PROJECT);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: { "agent:main:aa:default-folder": "work" },
      },
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: { "agent:main:aa:other-folder": "work" },
      },
    });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      includeFolderStats: true,
      prefetchFolders: [folder(PROJECT_ID, "work")],
    });
    expect(page.sessions).toEqual([
      expect.objectContaining({
        sessionKey: "agent:main:aa:other-folder",
        projectId: OTHER_PROJECT,
      }),
    ]);
    expect(page.folderStats).toEqual([{ projectId: PROJECT_ID, folderId: "work", chatCount: 1, unreadCount: 0 }]);
    expect(page.folderPages?.[0]?.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:default-folder"]);
  });

  it("ignores scalar and malformed folder preference entries", () => {
    chat("agent:main:aa:foldered", 3);
    chat("agent:main:aa:recent", 2);
    chat("agent:main:aa:other", 1);
    stampProject("agent:main:aa:other", OTHER_PROJECT);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: ["bad", 7, null, { id: 9 }, { id: "work", name: "Work" }],
        assign: { "agent:main:aa:foldered": "work" },
      },
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: "bad",
        assign: "bad",
      },
    });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      allProjectFolders: true,
      includeFolderStats: true,
    });
    expect(page.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:recent", "agent:main:aa:other"]);
    expect(page.folderStats).toEqual([{ projectId: PROJECT_ID, folderId: "work", chatCount: 1, unreadCount: 0 }]);
  });

  it("applies agent, unread, and hidden-session filters before the page limit", () => {
    chat("agent:passthrough:aa:hidden-agent", 6, { agentId: "passthrough", unread: 2 });
    chat("agent:main:subagent:hidden", 5, { unread: 1 });
    chat("agent:main:subagent:a2a-visible", 4, { unread: 3 });
    chat("agent:main:aa:read", 3);
    chat("agent:main:aa:unread", 2, { unread: 4 });
    // A `:subagent:` key hides only below a lead, so the hidden helper has one.
    sessionIndexSetLineage("agent:main:subagent:hidden", {
      leadKey: "agent:main:aa:read",
      rootKey: "agent:main:aa:read",
      depth: 1,
    });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      unreadOnly: true,
      limit: 2,
      excludeAgentIds: ["passthrough"],
      excludeSessionKeyContains: [":subagent:"],
      allowSessionKeyContains: [":subagent:a2a-"],
    });

    expect(page.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:subagent:a2a-visible",
      "agent:main:aa:unread",
    ]);
    expect(page.nextCursor).toBeNull();
  });

  // The sidebar hides the passthrough agent by session-key fragment rather than
  // by agent id, because that agent serves both Fold's file summaries and the
  // operator's own chats and only the second belongs in a list. The allow-list
  // is the escape hatch, and this is the query the client actually sends: the
  // client-side mirror lives in ui/src/lib/sidebarSessions.ts.
  it("releases an operator passthrough chat from the passthrough fragment hide", () => {
    chat("agent:passthrough:aa:operator-chat", 9, { agentId: "passthrough" });
    chat("agent:passthrough:openai:fold-summary", 8, { agentId: "passthrough" });
    chat("agent:passthrough:auto-title:titler", 7, { agentId: "passthrough" });
    chat("agent:passthrough:blank-catalogue", 6, { agentId: "passthrough" });
    chat("agent:main:aa:ordinary", 5);

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      excludeAgentIds: [],
      excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:", "agent:passthrough:"],
      allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-", "agent:passthrough:aa:"],
    });

    expect(page.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:passthrough:aa:operator-chat",
      "agent:main:aa:ordinary",
    ]);
  });

  // Operator ruling, 24 Nov 2026: a detached helper keeps its `:subagent:` key
  // but is re-rooted as a top-level chat (no lead, depth 0). The All view hides
  // a `:subagent:` row only while it sits below a lead; the infrastructure
  // fragments still hide by key alone, lineage or not.
  it("hides a :subagent: key only below a lead, so a detached top-level helper shows in All", () => {
    const lead = "agent:main:aa:lead";
    const helper = "agent:main:subagent:5a1d0f9e-below-lead";
    const detached = "agent:main:subagent:0c3b7d2a-detached";
    const cron = "agent:main:cron:nightly:run:2026-11-24";
    const flow = "agent:main:flowdown:run-1";
    chat(lead, 9);
    chat(helper, 8);
    chat(detached, 7);
    chat(cron, 6);
    chat(flow, 5);
    sessionIndexSetLineage(helper, { leadKey: lead, rootKey: lead, depth: 1 });
    sessionIndexSetLineage(detached, { leadKey: null, rootKey: detached, depth: 0 });
    // Lineage on an infrastructure row must not lift its key hide.
    sessionIndexSetLineage(cron, { leadKey: null, rootKey: cron, depth: 0 });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      excludeAgentIds: [],
      excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:", "agent:passthrough:"],
      allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-", "agent:passthrough:aa:"],
    });

    expect(page.sessions.map((row) => [row.sessionKey, row.chatKind])).toEqual([
      [lead, "chat"],
      [detached, "chat"],
    ]);
  });

  it("an explicit kind ask overrides the standing key hiding, so Scheduled runs lists cron runs", () => {
    chat("agent:main:cron:nightly:run:2026-09-15", 9);
    chat("agent:main:aa:ordinary-lead", 5);

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      excludeAgentIds: [],
      excludeSessionKeyContains: [":subagent:", ":flowdown:", ":cron:"],
      allowSessionKeyContains: [":subagent:a2a-", ":subagent:job-"],
      kinds: ["scheduled"],
    });

    expect(page.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:cron:nightly:run:2026-09-15"]);
  });

  it("carries each row's chatKind, the classification the kinds filter reads, beside the surface marker kind", () => {
    // [0.3.244 shakedown, abnormality 8] Every sidebar row read `kind: null`
    // while `session_index.list` rows carried `chatKind`. `kind` is a different
    // fact (the flow editor's marker, null on an ordinary chat) and stays as it
    // is; the classification travels beside it, from the column the store
    // already filters on.
    const lead = "agent:main:aa:lead";
    const cron = "agent:main:cron:nightly:run:2026-09-15";
    const helper = "agent:writer:subagent:job-1-run-1";
    chat(lead, 5);
    chat(cron, 4);
    chat(helper, 3, { agentId: "writer" });
    getPlayerOneDb()
      .prepare("UPDATE session_index SET leadKey = ?, rootKey = ?, depth = 1, chatKind = 'helper' WHERE sessionKey = ?")
      .run(lead, lead, helper);
    sessionIndexSetKind(lead, "flow-editor");

    const page = listSidebarChats({ projectId: PROJECT_ID, folder: null });
    expect(page.sessions.map((row) => [row.sessionKey, row.chatKind, row.kind])).toEqual([
      [lead, "chat", "flow-editor"],
      [cron, "scheduled", null],
      [helper, "helper", null],
    ]);

    // The prefetched folder pages are read by a second statement; same row.
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "jobs", name: "Jobs" }],
        assign: { [helper]: "jobs" },
      },
    });
    const withFolder = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      prefetchFolders: [folder(PROJECT_ID, "jobs")],
    });
    expect(withFolder.folderPages?.[0]?.sessions.map((row) => [row.sessionKey, row.chatKind])).toEqual([
      [helper, "helper"],
    ]);
  });

  it("walks a 1,000-chat folder without consuming the Recent page", () => {
    const assign: Record<string, string> = {};
    for (let index = 0; index < 1_000; index += 1) {
      const sessionKey = `agent:main:aa:folder-${index}`;
      chat(sessionKey, index, { unread: index % 5 === 0 ? 1 : 0 });
      assign[sessionKey] = "large";
    }
    chat("agent:main:aa:recent-only", 1_001);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "large", name: "Large" }],
        assign,
      },
    });

    const recent = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      includeFolderStats: true,
      prefetchFolders: [folder(PROJECT_ID, "large")],
    });
    expect(recent.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:recent-only"]);
    expect(recent.folderStats).toEqual([
      { projectId: PROJECT_ID, folderId: "large", chatCount: 1_000, unreadCount: 200 },
    ]);
    expect(recent.folderPages?.[0]?.sessions).toHaveLength(40);
    expect(recent.folderPages?.[0]?.nextCursor).not.toBeNull();

    let cursor: { sortAt: string; sessionKey: string } | null = null;
    let loaded = 0;
    do {
      const page = listSidebarChats({
        projectId: PROJECT_ID,
        folder: folder(PROJECT_ID, "large"),
        limit: 40,
        cursor: cursor ?? undefined,
      });
      loaded += page.sessions.length;
      cursor = page.nextCursor;
    } while (cursor);

    expect(loaded).toBe(1_000);
  });

  it("keeps colliding folder identities distinct across all Projects", () => {
    chat("agent:main:aa:default-folder", 10, { agentId: "main", unread: 2 });
    chat("agent:bot:aa:other-folder", 9, { agentId: "bot", unread: 3 });
    chat("agent:main:aa:recent", 8, { agentId: "main" });
    stampProject("agent:bot:aa:other-folder", OTHER_PROJECT);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "shared", name: "Work" }],
        assign: { "agent:main:aa:default-folder": "shared" },
      },
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: [{ id: "shared", name: "Work" }],
        assign: { "agent:bot:aa:other-folder": "shared" },
      },
    });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      allProjectFolders: true,
      includeFolderStats: true,
      prefetchFolders: [folder(PROJECT_ID, "shared"), folder(OTHER_PROJECT, "shared")],
    });

    expect(page.sessions).toEqual([
      expect.objectContaining({
        sessionKey: "agent:main:aa:recent",
        projectId: PROJECT_ID,
      }),
    ]);
    expect(page.folderStats).toEqual([
      { projectId: PROJECT_ID, folderId: "shared", chatCount: 1, unreadCount: 2 },
      { projectId: OTHER_PROJECT, folderId: "shared", chatCount: 1, unreadCount: 3 },
    ]);
    expect(page.folderPages).toEqual([
      expect.objectContaining({
        projectId: PROJECT_ID,
        folderId: "shared",
        sessions: [
          expect.objectContaining({
            sessionKey: "agent:main:aa:default-folder",
            projectId: PROJECT_ID,
          }),
        ],
      }),
      expect.objectContaining({
        projectId: OTHER_PROJECT,
        folderId: "shared",
        sessions: [
          expect.objectContaining({
            sessionKey: "agent:bot:aa:other-folder",
            projectId: OTHER_PROJECT,
          }),
        ],
      }),
    ]);

    expect(
      listSidebarChats({
        projectId: PROJECT_ID,
        folder: folder(PROJECT_ID, "shared"),
        allProjects: true,
        allProjectFolders: true,
      }).sessions.map((row) => row.sessionKey),
    ).toEqual(["agent:main:aa:default-folder"]);
    expect(
      listSidebarChats({
        projectId: PROJECT_ID,
        folder: folder(OTHER_PROJECT, "shared"),
        allProjects: true,
        allProjectFolders: true,
      }).sessions.map((row) => row.sessionKey),
    ).toEqual(["agent:bot:aa:other-folder"]);
  });

  it("paginates colliding folder ids independently", () => {
    const defaultAssign: Record<string, string> = {};
    const otherAssign: Record<string, string> = {};
    for (let index = 0; index < 45; index += 1) {
      const defaultKey = `agent:main:aa:default-${index}`;
      const otherKey = `agent:main:aa:other-${index}`;
      chat(defaultKey, index * 2);
      chat(otherKey, index * 2 + 1);
      stampProject(otherKey, OTHER_PROJECT);
      defaultAssign[defaultKey] = "shared";
      otherAssign[otherKey] = "shared";
    }
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "shared", name: "Work" }],
        assign: defaultAssign,
      },
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: [{ id: "shared", name: "Work" }],
        assign: otherAssign,
      },
    });

    const prefetched = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      allProjectFolders: true,
      limit: 40,
      prefetchFolders: [folder(PROJECT_ID, "shared"), folder(OTHER_PROJECT, "shared")],
    }).folderPages!;
    expect(prefetched.map((page) => page.sessions.length)).toEqual([40, 40]);
    expect(prefetched.every((page) => page.nextCursor !== null)).toBe(true);
    expect(prefetched[0]?.sessions.every((row) => row.projectId === PROJECT_ID)).toBe(true);
    expect(prefetched[1]?.sessions.every((row) => row.projectId === OTHER_PROJECT)).toBe(true);

    for (const page of prefetched) {
      const tail = listSidebarChats({
        projectId: PROJECT_ID,
        folder: folder(page.projectId, page.folderId),
        allProjects: true,
        allProjectFolders: true,
        limit: 40,
        cursor: page.nextCursor!,
      });
      expect(tail.sessions).toHaveLength(5);
      expect(tail.sessions.every((row) => row.projectId === page.projectId)).toBe(true);
      expect(tail.nextCursor).toBeNull();
    }
  });

  it("uses each chat's current Project for stale and deleted folder assignments", () => {
    const deletedProject = "d0af644b-477e-41d2-a08b-4b111d6d18c0";
    chat("agent:main:aa:moved", 3);
    chat("agent:main:aa:deleted-project", 2);
    stampProject("agent:main:aa:moved", OTHER_PROJECT);
    stampProject("agent:main:aa:deleted-project", deletedProject);
    patchUiPrefs({
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: {
          "agent:main:aa:moved": "work",
        },
      },
      [`chatFolders:${deletedProject}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: {
          "agent:main:aa:deleted-project": "work",
        },
      },
    });

    stampProject("agent:main:aa:moved", PROJECT_ID);
    stampProject("agent:main:aa:deleted-project", PROJECT_ID);
    getPlayerOneDb().prepare("DELETE FROM projects WHERE id = ?").run(deletedProject);

    const recent = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      allProjectFolders: true,
    });
    expect(recent.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:moved",
      "agent:main:aa:deleted-project",
    ]);
    expect(recent.sessions.every((row) => row.projectId === PROJECT_ID)).toBe(true);
  });

  it("dedupes and caps prefetches by the complete folder tuple", () => {
    chat("agent:main:aa:default-folder", 2);
    chat("agent:main:aa:other-folder", 1);
    stampProject("agent:main:aa:other-folder", OTHER_PROJECT);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "shared", name: "Work" }],
        assign: { "agent:main:aa:default-folder": "shared" },
      },
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: [{ id: "shared", name: "Work" }],
        assign: { "agent:main:aa:other-folder": "shared" },
      },
    });

    const refs = [
      folder(PROJECT_ID, "shared"),
      folder(PROJECT_ID, "shared"),
      folder(OTHER_PROJECT, "shared"),
      ...Array.from({ length: 9 }, (_, index) => folder(PROJECT_ID, `extra-${index}`)),
    ];
    const pages = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      allProjectFolders: true,
      prefetchFolders: refs,
    }).folderPages!;

    expect(pages).toHaveLength(10);
    expect(pages.map(({ projectId, folderId }) => ({ projectId, folderId }))).toEqual([
      folder(PROJECT_ID, "shared"),
      folder(OTHER_PROJECT, "shared"),
      ...Array.from({ length: 8 }, (_, index) => folder(PROJECT_ID, `extra-${index}`)),
    ]);
  });

  it("crosses all-Project folder pages with agent and unread filters", () => {
    chat("agent:bot:aa:default-unread", 4, { agentId: "bot", unread: 2 });
    chat("agent:bot:aa:other-read", 3, { agentId: "bot" });
    chat("agent:other:aa:other-unread", 2, { agentId: "other", unread: 1 });
    stampProject("agent:bot:aa:other-read", OTHER_PROJECT);
    stampProject("agent:other:aa:other-unread", OTHER_PROJECT);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: { "agent:bot:aa:default-unread": "work" },
      },
      [`chatFolders:${OTHER_PROJECT}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: {
          "agent:bot:aa:other-read": "work",
          "agent:other:aa:other-unread": "work",
        },
      },
    });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      allProjects: true,
      allProjectFolders: true,
      agentId: "bot",
      unreadOnly: true,
      includeFolderStats: true,
      prefetchFolders: [folder(PROJECT_ID, "work"), folder(OTHER_PROJECT, "work")],
    });
    expect(page.folderStats).toEqual([
      { projectId: PROJECT_ID, folderId: "work", chatCount: 1, unreadCount: 2 },
      { projectId: OTHER_PROJECT, folderId: "work", chatCount: 1, unreadCount: 0 },
    ]);
    expect(page.folderPages?.map((entry) => entry.sessions.map((row) => row.sessionKey))).toEqual([
      ["agent:bot:aa:default-unread"],
      [],
    ]);
  });
});

describe("the room marker on a sidebar row", () => {
  // Read off the row's mirrored count, which the participants write keeps; the
  // list itself counts nothing.
  it("is null for a chat nobody outside is in, shared for one other side and team for two", async () => {
    chat("agent:bot:main", 3, { agentId: "bot" });
    chat("agent:bot:a2a:0123456789abcdef", 2, { agentId: "bot" });
    chat("agent:bot:a2a:fedcba9876543210", 1, { agentId: "bot" });
    const before = sessionIndexGet("agent:bot:a2a:0123456789abcdef")?.updatedAt;
    expect(await sessionIndexSetParticipantCountAsync("agent:bot:a2a:0123456789abcdef", 2)).toBe(true);
    expect(await sessionIndexSetParticipantCountAsync("agent:bot:a2a:0123456789abcdef", 2)).toBe(false);
    expect(await sessionIndexSetParticipantCountAsync("agent:bot:a2a:fedcba9876543210", 1)).toBe(true);
    // A mirror, never a reason to make a row.
    expect(await sessionIndexSetParticipantCountAsync("agent:bot:a2a:nobody", 1)).toBe(false);
    expect(sessionIndexGet("agent:bot:a2a:nobody")).toBeNull();

    const page = listSidebarChats({ projectId: PROJECT_ID, folder: null });
    const marker = Object.fromEntries(
      page.sessions.map((row) => [row.sessionKey, { room: row.room, participantCount: row.participantCount }]),
    );
    expect(marker).toEqual({
      "agent:bot:main": { room: null, participantCount: 0 },
      "agent:bot:a2a:0123456789abcdef": { room: "team", participantCount: 2 },
      "agent:bot:a2a:fedcba9876543210": { room: "shared", participantCount: 1 },
    });
    // The chat keeps its place: the mirror moves no timestamp.
    expect(sessionIndexGet("agent:bot:a2a:0123456789abcdef")?.updatedAt).toBe(before);
  });
});

describe("harness chats in the sidebar's agent scope", () => {
  const LEAD = "agent:main:aa:lead";
  const keysFor = (kinds: string[], agentId = "main") =>
    listSidebarChats({ projectId: PROJECT_ID, folder: null, agentId, kinds })
      .sessions.map((row) => row.sessionKey)
      .toSorted();

  beforeEach(() => {
    chat(LEAD, 10);
    for (const [key, mode, minute] of [
      ["agent:claude:acp:typed", "persistent", 9],
      ["agent:claude:acp:once", "oneshot", 8],
    ] as const) {
      chat(key, minute, { agentId: "claude" });
      sessionIndexSetLineage(key, { leadKey: LEAD, rootKey: LEAD, depth: 1 });
      sessionIndexSetHarnessMode(key, mode);
    }
  });

  it("lists a harness chat the operator can type into under its own agent, with its kind", () => {
    expect(keysFor(["chat"], "claude")).toEqual(["agent:claude:acp:typed"]);
    const typed = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      agentId: "claude",
      kinds: ["chat"],
    }).sessions.find((row) => row.sessionKey === "agent:claude:acp:typed");
    expect(typed?.chatKind).toBe("chat");
  });

  it("does not list it under the agent whose chat started it", () => {
    expect(keysFor(["chat"])).toEqual([LEAD]);
  });

  it("keeps a one-shot harness task in the starter's Helpers view and out of the default one", () => {
    expect(keysFor(["helper"])).toEqual(["agent:claude:acp:once"]);
    expect(keysFor(["chat"], "claude")).not.toContain("agent:claude:acp:once");
  });

  it("holds both in All under their own agent, and leaves another agent's view alone", () => {
    expect(keysFor([], "claude")).toEqual(["agent:claude:acp:once", "agent:claude:acp:typed"].toSorted());
    expect(keysFor([])).toEqual([LEAD]);
    expect(keysFor(["chat"], "coder")).toEqual([]);
  });

  it("keeps a moved claude harness chat under claude only in the sidebar (T-6ba319d295fe)", () => {
    const manager = "agent:manager:subagent:claude-mgr";
    const otherLead = "agent:coder:aa:other-lead";
    chat(manager, 7, { agentId: "manager" });
    chat(otherLead, 6, { agentId: "coder" });
    sessionIndexSetLineage("agent:claude:acp:typed", { leadKey: manager, rootKey: LEAD, depth: 2 });
    expect(keysFor(["chat"], "claude")).toEqual(["agent:claude:acp:typed"]);
    expect(keysFor(["chat"], "main")).toEqual([LEAD]);
    expect(keysFor(["chat"], "manager")).toEqual([manager]);

    sessionIndexSetLineage("agent:claude:acp:typed", { leadKey: otherLead, rootKey: otherLead, depth: 1 });
    expect(keysFor(["chat"], "claude")).toEqual(["agent:claude:acp:typed"]);
    expect(keysFor([], "claude")).toEqual(["agent:claude:acp:once", "agent:claude:acp:typed"].toSorted());
    expect(keysFor(["chat"], "coder")).toEqual([otherLead]);
    expect(keysFor([], "coder")).toEqual([otherLead]);
  });

  describe("a harness agent's chat, started by main and moved under a manager", () => {
    const MANAGER = "agent:manager:subagent:mgr";
    const TYPED = "agent:arc-coder:acp:typed";
    const ONCE = "agent:arc-coder:acp:once";

    beforeEach(() => {
      chat(MANAGER, 7, { agentId: "manager" });
      sessionIndexSetLineage(MANAGER, { leadKey: LEAD, rootKey: LEAD, depth: 1 });
      for (const [key, mode, minute, leadKey, depth] of [
        [TYPED, "persistent", 6, MANAGER, 2],
        [ONCE, "oneshot", 5, LEAD, 1],
      ] as const) {
        chat(key, minute, { agentId: "arc-coder" });
        sessionIndexSetLineage(key, { leadKey, rootKey: LEAD, depth });
        sessionIndexSetHarnessMode(key, mode);
      }
    });

    it("is listed under its own agent, in the default view and in All", () => {
      expect(keysFor(["chat"], "arc-coder")).toEqual([TYPED]);
      expect(keysFor([], "arc-coder")).toEqual([ONCE, TYPED].toSorted());
    });

    it("is not listed under the agent whose chat started it, whose own chats stay as they were", () => {
      expect(keysFor(["chat"])).toEqual([LEAD]);
      expect(keysFor([])).toEqual([LEAD]);
    });

    it("keeps a one-shot task in the starter's Helpers view", () => {
      expect(keysFor(["helper"])).toEqual([ONCE, MANAGER, "agent:claude:acp:once"].toSorted());
    });
  });
});

describe("includePinned opt-in on sidebar.chats.list", () => {
  it("keeps pinned chats excluded when includePinned is omitted or false", () => {
    chat("agent:main:aa:pinned", 3, { pinned: true, unread: 2 });
    chat("agent:main:aa:recent", 2, { unread: 1 });

    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null }).sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:recent",
    ]);
    expect(
      listSidebarChats({ projectId: PROJECT_ID, folder: null, includePinned: false }).sessions.map(
        (row) => row.sessionKey,
      ),
    ).toEqual(["agent:main:aa:recent"]);
  });

  it("includes pinned chats in Recent (even with a stale folder assignment) without double-counting rows or unread totals", () => {
    chat("agent:main:aa:recent-newest", 5, { unread: 1 });
    chat("agent:main:aa:pinned-stale-folder", 4, { pinned: true, unread: 3 });
    chat("agent:main:aa:pinned-unfoldered", 3, { pinned: true, unread: 2 });
    chat("agent:main:aa:foldered-unpinned", 2, { unread: 4 });
    chat("agent:main:aa:recent-older", 1);
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: {
          "agent:main:aa:pinned-stale-folder": "work",
          "agent:main:aa:foldered-unpinned": "work",
        },
      },
    });

    // Page size 3 holds newest unpinned + the two pinned rows, each appearing once.
    const page1 = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      includePinned: true,
      limit: 3,
      includeFolderStats: true,
      prefetchFolders: [folder(PROJECT_ID, "work")],
    });
    expect(
      page1.sessions.map((row) => ({ key: row.sessionKey, isPinned: row.isPinned, unread: row.unreadAgentCount })),
    ).toEqual([
      { key: "agent:main:aa:recent-newest", isPinned: false, unread: 1 },
      { key: "agent:main:aa:pinned-stale-folder", isPinned: true, unread: 3 },
      { key: "agent:main:aa:pinned-unfoldered", isPinned: true, unread: 2 },
    ]);
    expect(page1.sessions).toHaveLength(3);
    // Folder stats and prefetched folder pages still exclude pinned chats, so the
    // pinned row's unread count (3) is never counted in the folder as well as Recent.
    expect(page1.folderStats).toEqual([{ projectId: PROJECT_ID, folderId: "work", chatCount: 1, unreadCount: 4 }]);
    expect(page1.folderPages?.[0]?.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:foldered-unpinned"]);

    // Next page continues cleanly without duplicating any pinned row.
    const page2 = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      includePinned: true,
      limit: 3,
      cursor: page1.nextCursor!,
    });
    expect(page2.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:recent-older"]);
    expect(page2.nextCursor).toBeNull();

    // Direct folder pages continue to exclude pinned chats even if includePinned is passed.
    expect(
      listSidebarChats({
        projectId: PROJECT_ID,
        folder: folder(PROJECT_ID, "work"),
        includePinned: true,
      }).sessions.map((row) => row.sessionKey),
    ).toEqual(["agent:main:aa:foldered-unpinned"]);
  });

  it("enforces project, agent, unread, and archive scope checks on pinned rows under includePinned", () => {
    chat("agent:main:aa:pinned-in-scope", 5, { pinned: true, unread: 2 });
    chat("agent:main:aa:pinned-read", 4, { pinned: true, unread: 0 });
    chat("agent:main:aa:pinned-archived", 3, { pinned: true, archived: true, unread: 5 });
    chat("agent:other:aa:pinned-other-agent", 2, { agentId: "other", pinned: true, unread: 1 });
    chat("agent:main:aa:pinned-other-project", 1, { pinned: true, unread: 1 });
    stampProject("agent:main:aa:pinned-other-project", OTHER_PROJECT);

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      agentId: "main",
      unreadState: "unread",
      includePinned: true,
    });
    expect(page.sessions.map((row) => row.sessionKey)).toEqual(["agent:main:aa:pinned-in-scope"]);
  });
});

describe("hasSessionProjectAssignment", () => {
  // getSessionProjectId returns the default for both "unset" and "explicitly
  // Default", so the automatic inbound stamp needs a way to tell them apart --
  // otherwise it would overwrite a chat somebody had deliberately moved.
  it("distinguishes an unfiled session from one filed at the default", async () => {
    const { hasSessionProjectAssignment, setSessionProjectId } = await import("../projects/store.js");
    chat("agent:bot:main", 5, { agentId: "bot" });
    expect(hasSessionProjectAssignment("agent:bot:main")).toBe(false);
    setSessionProjectId("agent:bot:main", DEFAULT_PROJECT_ID);
    expect(hasSessionProjectAssignment("agent:bot:main")).toBe(true);
    expect(hasSessionProjectAssignment("")).toBe(false);
  });
});

describe("the last reply on a chat's row", () => {
  it("is sent on the page and on a folder's page, and is null for a chat without one", () => {
    chat("agent:main:aa:said", 3);
    chat("agent:main:aa:silent", 2);
    chat("agent:main:aa:filed", 1);
    const at = "2026-07-29T12:03:00.000Z";
    getPlayerOneDb()
      .prepare("UPDATE session_index SET lastReply = 'Done.', lastReplyAt = ? WHERE sessionKey <> ?")
      .run(at, "agent:main:aa:silent");
    patchUiPrefs({
      [`chatFolders:${PROJECT_ID}`]: {
        folders: [{ id: "work", name: "Work" }],
        assign: { "agent:main:aa:filed": "work" },
      },
    });
    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      prefetchFolders: [folder(PROJECT_ID, "work")],
    });
    expect(page.sessions).toMatchObject([
      { sessionKey: "agent:main:aa:said", lastReply: "Done.", lastReplyAt: at },
      { sessionKey: "agent:main:aa:silent", lastReply: null, lastReplyAt: null },
    ]);
    expect(page.folderPages?.[0].sessions).toMatchObject([
      { sessionKey: "agent:main:aa:filed", lastReply: "Done.", lastReplyAt: at },
    ]);
  });
});

describe("empty chats with a person's waiting message in the queue", () => {
  function emptyChat(
    sessionKey: string,
    minute: number,
    options: { agentId?: string; archived?: boolean; deleted?: boolean; trashed?: boolean } = {},
  ) {
    const timestamp = new Date(Date.UTC(2026, 6, 29, 12, 0, 0) + minute * 60_000).toISOString();
    const sessionId = `${sessionKey}-id`;
    importChats([
      {
        sessionKey,
        sessionId,
        agentId: options.agentId ?? "main",
        title: sessionKey,
        messageCount: 0,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
    ]);
    const db = getPlayerOneDb();
    if (options.archived) {
      db.prepare("UPDATE session_index SET isArchived = 1 WHERE sessionKey = ?").run(sessionKey);
    }
    if (options.deleted) {
      db.prepare("UPDATE session_index SET deletedAt = ? WHERE sessionKey = ?").run(timestamp, sessionKey);
    }
    if (options.trashed) {
      db.prepare(
        `INSERT INTO trash_index (entityType, entityKey, projectId, deletedAt, snapshotVersion, snapshotJson)
         VALUES (?, ?, ?, ?, 1, ?)`,
      ).run(CHAT_TRASH_TYPE, sessionKey, PROJECT_ID, timestamp, JSON.stringify({ currentSessionId: sessionId }));
    }
  }

  it("lists an empty chat with a waiting composer, hosted-owner, or Inbox reply message, and stays listed once answered", async () => {
    const db = getPlayerOneDb();
    const queue = createSessionInputQueueStore(db);
    const composerKey = "agent:main:aa:waiting-voice";
    const hostedKey = "agent:main:a2a:peer-1:hosted-wait";
    const inboxTextKey = "agent:main:aa:waiting-inbox-text";
    const inboxFileKey = "agent:main:aa:waiting-inbox-file";
    emptyChat(composerKey, 4);
    emptyChat(hostedKey, 3);
    emptyChat(inboxTextKey, 2);
    emptyChat(inboxFileKey, 1);

    queue.enqueueComposerMessage({
      delivery: { sessionKey: composerKey, idempotencyKey: "k-voice", input: { kind: "user", text: "voice note" } },
      steerMode: "defer",
    });
    queue.enqueue({
      sessionKey: hostedKey,
      idempotencyKey: "k-hosted",
      input: {
        kind: "user",
        text: "private owner message",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
      },
      steerMode: "interrupt",
    });
    queue.enqueue({
      sessionKey: inboxTextKey,
      idempotencyKey: "k-inbox-text",
      input: {
        kind: "system",
        type: "operator-request",
        text: "Operator reply: hello",
        inboxThread: { requestId: "req-1", start: 0, end: 0 },
      },
      steerMode: "defer",
    });
    queue.enqueue({
      sessionKey: inboxFileKey,
      idempotencyKey: "k-inbox-file",
      input: {
        kind: "user",
        text: "See file",
        inboxThread: { requestId: "req-2", start: 0, end: 0 },
        inputProvenance: { kind: "external_user", sourceChannel: "in-app", origin: "operator" },
      },
      steerMode: "defer",
    });

    for (const key of [composerKey, hostedKey, inboxTextKey, inboxFileKey]) {
      await recordOperatorParticipation({ sessionKey: key, agentId: "main", operatorId: "alice", emitEvent: false });
    }

    const allKeys = listSidebarChats({ projectId: PROJECT_ID, folder: null }).sessions.map((row) => row.sessionKey);
    expect(allKeys).toEqual([composerKey, hostedKey, inboxTextKey, inboxFileKey]);

    const aliceKeys = listSidebarChats({
      projectId: PROJECT_ID,
      folder: null,
      participatedByOperatorId: "alice",
    }).sessions.map((row) => row.sessionKey);
    expect(aliceKeys).toEqual(expect.arrayContaining([composerKey, hostedKey, inboxTextKey, inboxFileKey]));

    // Another person's My chats never shows Alice's waiting chats, and unread stays 0.
    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null, participatedByOperatorId: "bob" }).sessions).toEqual(
      [],
    );
    expect(readSidebarChat({ sessionKey: composerKey, participatedByOperatorId: "alice" })?.sessionKey).toBe(
      composerKey,
    );
    expect(readSidebarChat({ sessionKey: composerKey, participatedByOperatorId: "bob" })).toBeNull();
    expect(readSidebarUnreadSummary({ operatorId: "alice" })).toEqual({ all: 0, byProject: {} });

    // Once the message is answered (messageCount >= 1, queue row gone), the chat stays listed.
    db.prepare("UPDATE session_index SET messageCount = 1 WHERE sessionKey = ?").run(composerKey);
    queue.removeComposerItem({
      sessionKey: composerKey,
      idempotencyKey: "k-voice",
      editor: { ownerAuthority: true },
    });
    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null }).sessions.map((row) => row.sessionKey)).toContain(
      composerKey,
    );
    expect(readSidebarChat({ sessionKey: composerKey, participatedByOperatorId: "alice" })?.sessionKey).toBe(
      composerKey,
    );
  });

  it("never lists an empty chat for agent, system, sandbox nudge, remote peer, settings-only, software, non-owner app, trashed, or archived rows", () => {
    const db = getPlayerOneDb();
    const queue = createSessionInputQueueStore(db);
    const agentMsg = "agent:main:aa:agent-only";
    const systemMsg = "agent:main:aa:system-only";
    const sandboxNudge = "agent:main:aa:sandbox-nudge";
    const remotePeer = "agent:main:a2a:peer-1:remote-only";
    const settingsOnly = "agent:main:aa:settings-only";
    const softwareMsg = "agent:main:aa:software-only";
    const outsideAppMsg = "agent:main:aa:outside-app-only";
    const archivedWaiting = "agent:main:aa:archived-waiting";
    const trashedWaiting = "agent:main:aa:trashed-waiting";
    const deletedWaiting = "agent:main:aa:deleted-waiting";

    [agentMsg, systemMsg, sandboxNudge, remotePeer, settingsOnly, softwareMsg, outsideAppMsg].forEach((key, idx) =>
      emptyChat(key, idx + 1),
    );
    emptyChat(archivedWaiting, 20, { archived: true });
    emptyChat(trashedWaiting, 21, { trashed: true });
    emptyChat(deletedWaiting, 22, { deleted: true });

    queue.enqueue({
      sessionKey: agentMsg,
      idempotencyKey: "k-agent",
      input: {
        kind: "user",
        text: "teammate note",
        inputProvenance: { kind: "inter_session", sourceSessionKey: "agent:lead:main" },
      },
      steerMode: "interrupt",
    });
    queue.enqueue({
      sessionKey: systemMsg,
      idempotencyKey: "k-sys",
      input: { kind: "system", type: "job-completion", text: "tick" },
      steerMode: "defer",
    });
    queue.enqueue({
      sessionKey: sandboxNudge,
      idempotencyKey: "k-nudge",
      input: {
        kind: "user",
        text: "nudge",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
      },
      delivery: { deliver: true, channel: "telegram", to: "123" },
      steerMode: "defer",
    });
    queue.enqueue({
      sessionKey: remotePeer,
      idempotencyKey: "k-peer",
      input: {
        kind: "user",
        text: "remote hello",
        inputProvenance: { kind: "remote_peer" },
      },
      steerMode: "defer",
    });
    queue.upsertComposerSessionSettings({
      sessionKey: settingsOnly,
      idempotencyKey: "k-settings",
      patch: { model: "gpt-5" },
      author: { ownerAuthority: true },
    });
    queue.enqueueComposerMessage({
      delivery: {
        sessionKey: softwareMsg,
        idempotencyKey: "k-sw",
        input: {
          kind: "user",
          text: "software msg",
          inputProvenance: { kind: "external_user", sourceChannel: PLATFORM_CALLER_SOURCE_CHANNEL, origin: "api" },
        },
      },
      steerMode: "defer",
    });
    queue.enqueueComposerMessage({
      delivery: {
        sessionKey: outsideAppMsg,
        idempotencyKey: "k-app",
        input: {
          kind: "user",
          text: "outside app msg",
          inputProvenance: { kind: "external_user", sourceChannel: ARC_APP_SOURCE_CHANNEL, origin: "api" },
        },
      },
      steerMode: "defer",
    });
    for (const key of [archivedWaiting, trashedWaiting, deletedWaiting]) {
      queue.enqueueComposerMessage({
        delivery: { sessionKey: key, idempotencyKey: `k-${key}`, input: { kind: "user", text: "waiting" } },
        steerMode: "defer",
      });
    }

    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null }).sessions).toEqual([]);
  });

  it("hides an empty ordinary or shared chat once its waiting message is removed even when session_operator_last stays behind, and never counts it as unread", async () => {
    const db = getPlayerOneDb();
    const queue = createSessionInputQueueStore(db);
    const ownKey = "agent:main:aa:removed-wait";
    const sharedKey = "agent:main:a2a:peer-1:removed-shared";
    emptyChat(ownKey, 2);
    emptyChat(sharedKey, 1);

    queue.enqueueComposerMessage({
      delivery: { sessionKey: ownKey, idempotencyKey: "k-own", input: { kind: "user", text: "nevermind" } },
      steerMode: "defer",
    });
    queue.enqueue({
      sessionKey: sharedKey,
      idempotencyKey: "k-shared",
      input: {
        kind: "user",
        text: "shared nevermind",
        inputProvenance: { kind: "external_user", sourceChannel: "webchat", localAuthor: { kind: "owner" } },
      },
      steerMode: "interrupt",
    });
    await recordOperatorParticipation({ sessionKey: ownKey, agentId: "main", operatorId: "alice", emitEvent: false });
    await recordOperatorParticipation({
      sessionKey: sharedKey,
      agentId: "main",
      operatorId: "alice",
      emitEvent: false,
    });

    expect(
      listSidebarChats({ projectId: PROJECT_ID, folder: null, participatedByOperatorId: "alice" }).sessions.map(
        (row) => row.sessionKey,
      ),
    ).toEqual(expect.arrayContaining([ownKey, sharedKey]));

    // Remove both waiting messages while leaving session_operator_last rows in place.
    queue.removeComposerItem({ sessionKey: ownKey, idempotencyKey: "k-own", editor: { ownerAuthority: true } });
    queue.cancel({ sessionKey: sharedKey, idempotencyKey: "k-shared" });

    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null }).sessions).toEqual([]);
    expect(
      listSidebarChats({ projectId: PROJECT_ID, folder: null, participatedByOperatorId: "alice" }).sessions,
    ).toEqual([]);
    expect(listSidebarChats({ projectId: PROJECT_ID, folder: null, participatedByOperatorId: "bob" }).sessions).toEqual(
      [],
    );
    expect(readSidebarChat({ sessionKey: ownKey, participatedByOperatorId: "alice" })).toBeNull();
    expect(readSidebarChat({ sessionKey: sharedKey, participatedByOperatorId: "alice" })).toBeNull();
    expect(readSidebarUnreadSummary({ operatorId: "alice" })).toEqual({ all: 0, byProject: {} });
  });
});
