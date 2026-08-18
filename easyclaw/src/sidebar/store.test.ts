import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { importChats } from "../chat-catalog/store.js";
import { closeEasyDb, getEasyDb, setEasyDbPathForTests } from "../easy-db/database.js";
import { DEFAULT_PROJECT_ID } from "../projects/types.js";
import { patchUiPrefs } from "../ui-prefs/store.js";
import { listSidebarChats } from "./store.js";

const PROJECT_ID = DEFAULT_PROJECT_ID;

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
  const timestamp = new Date(
    Date.UTC(2026, 6, 29, 12, 0, 0) + minute * 60_000,
  ).toISOString();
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
    getEasyDb()
      .prepare("UPDATE session_index SET isArchived = 1 WHERE sessionKey = ?")
      .run(sessionKey);
  }
}

beforeEach(() => {
  setEasyDbPathForTests(":memory:");
});

afterEach(() => {
  closeEasyDb();
  setEasyDbPathForTests(null);
});

describe("Project and agent are independent scopes", () => {
  // Each axis filters only when narrowed:
  //   one project + all agents -> everything filed there, whatever the agent
  //   all projects + one agent -> that agent everywhere
  //   both narrowed            -> the intersection
  //   both wide                -> everything
  const OTHER_PROJECT = "cdb9f4d5-13ee-4c6d-8cd1-33676e4bf37f";

  function stampProject(sessionKey: string, projectId: string) {
    const now = new Date().toISOString();
    getEasyDb()
      .prepare(
        "INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(projectId, `project-${projectId.slice(0, 8)}`, now, now);
    getEasyDb()
      .prepare(
        "INSERT INTO session_projects (session_key, project_id, updated_at) VALUES (?, ?, ?)"
          + " ON CONFLICT(session_key) DO UPDATE SET project_id = excluded.project_id",
      )
      .run(sessionKey, projectId, now);
  }

  function seed() {
    chat("agent:bot:main", 8, { agentId: "bot" });              // unstamped -> Default
    chat("agent:bot:aa:other", 7, { agentId: "bot" });
    stampProject("agent:bot:aa:other", OTHER_PROJECT);
    chat("agent:other:aa:default", 6, { agentId: "other" });    // unstamped -> Default
    chat("agent:other:aa:other", 5, { agentId: "other" });
    stampProject("agent:other:aa:other", OTHER_PROJECT);
  }

  const keys = (result: { sessions: Array<{ sessionKey: string }> }) =>
    result.sessions.map((row) => row.sessionKey);

  it("one Project + all agents returns everything filed there, whatever the agent", () => {
    seed();
    // `bot` is not a member of Default in this scenario -- irrelevant, the
    // chat's own Project link is what decides.
    expect(keys(listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folderId: null })))
      .toEqual(["agent:bot:main", "agent:other:aa:default"]);
    expect(keys(listSidebarChats({ projectId: OTHER_PROJECT, folderId: null })))
      .toEqual(["agent:bot:aa:other", "agent:other:aa:other"]);
  });

  it("all Projects + one agent returns that agent everywhere", () => {
    seed();
    expect(
      keys(listSidebarChats({
        projectId: DEFAULT_PROJECT_ID, folderId: null, agentId: "bot", allProjects: true,
      })),
    ).toEqual(["agent:bot:main", "agent:bot:aa:other"]);
  });

  it("both narrowed intersects", () => {
    seed();
    expect(
      keys(listSidebarChats({ projectId: OTHER_PROJECT, folderId: null, agentId: "bot" })),
    ).toEqual(["agent:bot:aa:other"]);
  });

  it("all Projects + all agents returns everything", () => {
    seed();
    expect(
      keys(listSidebarChats({ projectId: DEFAULT_PROJECT_ID, folderId: null, allProjects: true })),
    ).toEqual([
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
      folderId: null,
      limit: 2,
      includeFolderStats: true,
    });
    expect(firstRecent.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:chat-4",
      "agent:main:aa:chat-2",
    ]);
    expect(firstRecent.folderStats).toEqual({
      work: { chatCount: 3, unreadCount: 9 },
    });

    const secondRecent = listSidebarChats({
      projectId: PROJECT_ID,
      folderId: null,
      limit: 2,
      cursor: firstRecent.nextCursor!,
    });
    expect(secondRecent.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:chat-0",
    ]);
    expect(secondRecent.nextCursor).toBeNull();

    const folderPage = listSidebarChats({
      projectId: PROJECT_ID,
      folderId: "work",
      limit: 2,
    });
    expect(folderPage.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:chat-5",
      "agent:main:aa:chat-3",
    ]);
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

    expect(
      listSidebarChats({ projectId: PROJECT_ID, folderId: null }).sessions.map(
        (row) => row.sessionKey,
      ),
    ).toEqual(["agent:main:aa:dangling", "agent:main:aa:recent"]);
    expect(listSidebarChats({ projectId: PROJECT_ID, folderId: "work" }).sessions).toEqual([]);
    expect(
      listSidebarChats({
        projectId: PROJECT_ID,
        folderId: null,
        includeFolderStats: true,
      }).folderStats,
    ).toEqual({});
  });

  it("applies agent, unread, and hidden-session filters before the page limit", () => {
    chat("agent:passthrough:aa:hidden-agent", 6, { agentId: "passthrough", unread: 2 });
    chat("agent:main:subagent:hidden", 5, { unread: 1 });
    chat("agent:main:subagent:a2a-visible", 4, { unread: 3 });
    chat("agent:main:aa:read", 3);
    chat("agent:main:aa:unread", 2, { unread: 4 });

    const page = listSidebarChats({
      projectId: PROJECT_ID,
      folderId: null,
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
      folderId: null,
      includeFolderStats: true,
      prefetchFolderIds: ["large"],
    });
    expect(recent.sessions.map((row) => row.sessionKey)).toEqual([
      "agent:main:aa:recent-only",
    ]);
    expect(recent.folderStats).toEqual({
      large: { chatCount: 1_000, unreadCount: 200 },
    });
    expect(recent.folderPages?.large.sessions).toHaveLength(40);
    expect(recent.folderPages?.large.nextCursor).not.toBeNull();

    let cursor: { sortAt: string; sessionKey: string } | null = null;
    let loaded = 0;
    do {
      const page = listSidebarChats({
        projectId: PROJECT_ID,
        folderId: "large",
        limit: 40,
        cursor: cursor ?? undefined,
      });
      loaded += page.sessions.length;
      cursor = page.nextCursor;
    } while (cursor);

    expect(loaded).toBe(1_000);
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
