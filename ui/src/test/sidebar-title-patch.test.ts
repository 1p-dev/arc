import { afterEach, describe, expect, it } from "vitest";
import {
  SIDEBAR_SCOPE_CACHE,
  patchSidebarFolderSeedsTitle,
  patchSidebarRowsTitle,
  patchSidebarScopeCacheTitles,
  rowToSidebarSession,
  sidebarTitlePatchFromIndexEvent,
  type SidebarSession,
} from "@/components/sidebar/recent-chats/session-rows";

function row(key: string, title: string | null): SidebarSession {
  return rowToSidebarSession({
    sessionKey: key,
    agentId: "main",
    projectId: "project-a",
    title,
    isPinned: false,
    pinLabel: null,
    kind: "direct",
    model: null,
    lastText: null,
    lastTextAt: null,
    updatedAt: "2026-08-16T10:00:00.000Z",
    createdAt: "2026-08-16T09:00:00.000Z",
  });
}

describe("patchSidebarRowsTitle", () => {
  it("patches only the matching row and keeps other row identities", () => {
    const rows = [row("agent:main:a", "Old"), row("agent:main:b", "Other")];
    const next = patchSidebarRowsTitle(rows, "agent:main:a", "New");
    expect(next).not.toBe(rows);
    expect(next[0].label).toBe("New");
    expect(next[1]).toBe(rows[1]);
  });

  it("returns the same reference when nothing changes", () => {
    const rows = [row("agent:main:a", "Kept")];
    expect(patchSidebarRowsTitle(rows, "agent:main:missing", "New")).toBe(rows);
    expect(patchSidebarRowsTitle(rows, "agent:main:a", "Kept")).toBe(rows);
  });

  it("clears the label when the title is removed", () => {
    const next = patchSidebarRowsTitle([row("agent:main:a", "Old")], "agent:main:a", null);
    expect(next[0].label).toBeUndefined();
  });
});

describe("patchSidebarFolderSeedsTitle", () => {
  it("patches rows inside seeds and preserves untouched page identities", () => {
    const pages = {
      f1: { sessions: [row("agent:main:a", "Old")], nextCursor: null },
      f2: { sessions: [row("agent:main:b", "Other")], nextCursor: null },
    };
    const next = patchSidebarFolderSeedsTitle(pages, "agent:main:a", "New");
    expect(next.f1.sessions[0].label).toBe("New");
    expect(next.f2).toBe(pages.f2);
    expect(patchSidebarFolderSeedsTitle(pages, "agent:main:missing", "New")).toBe(pages);
  });
});

describe("patchSidebarScopeCacheTitles", () => {
  afterEach(() => {
    SIDEBAR_SCOPE_CACHE.delete("test::p::all");
    SIDEBAR_SCOPE_CACHE.delete("test::p::unread");
  });

  it("patches sessions, pinned rows and folder seeds across every scope", () => {
    const scope = (key: string) => ({
      sessions: [row(`agent:main:${key}-recent`, "Old")],
      pinned: [row("agent:main:target", "Old")],
      hasMore: false,
      nextCursor: null,
      folderStats: {},
      folderPages: {
        f1: { sessions: [row("agent:main:target", "Old")], nextCursor: null },
      },
    });
    SIDEBAR_SCOPE_CACHE.set("test::p::all", scope("all"));
    SIDEBAR_SCOPE_CACHE.set("test::p::unread", scope("unread"));

    patchSidebarScopeCacheTitles("agent:main:target", "New");

    for (const key of ["test::p::all", "test::p::unread"]) {
      const cached = SIDEBAR_SCOPE_CACHE.get(key)!;
      expect(cached.pinned[0].label).toBe("New");
      expect(cached.folderPages.f1.sessions[0].label).toBe("New");
      expect(cached.sessions[0].label).toBe("Old");
    }
  });
});

describe("sidebarTitlePatchFromIndexEvent", () => {
  it("extracts a title change, including an explicit clear", () => {
    expect(sidebarTitlePatchFromIndexEvent({
      type: "session_index.updated",
      entityId: "agent:main:a",
      payload: { action: "title", title: "New" },
    })).toEqual({ sessionKey: "agent:main:a", title: "New" });
    expect(sidebarTitlePatchFromIndexEvent({
      type: "session_index.updated",
      entityId: "agent:main:a",
      payload: { action: "title", title: null },
    })).toEqual({ sessionKey: "agent:main:a", title: null });
  });

  it("ignores events that cannot carry a safe title", () => {
    // An older gateway omits the title field; that must not clear labels.
    expect(sidebarTitlePatchFromIndexEvent({
      type: "session_index.updated",
      entityId: "agent:main:a",
      payload: { action: "title", titleSource: "user" },
    })).toBeNull();
    expect(sidebarTitlePatchFromIndexEvent({
      type: "session_index.updated",
      entityId: "agent:main:a",
      payload: { action: "pin" },
    })).toBeNull();
    expect(sidebarTitlePatchFromIndexEvent({
      type: "session_index.updated",
      entityId: "*",
      payload: { action: "title", title: "New" },
    })).toBeNull();
    expect(sidebarTitlePatchFromIndexEvent({
      type: "session_index.read",
      entityId: "agent:main:a",
      payload: { action: "title", title: "New" },
    })).toBeNull();
  });
});
