/** @vitest-environment jsdom */

/**
 * The last reply on a chat's row: every loaded row has the newest one, wherever the list holds it, and Pinned goes by the
 * time of the list under it. The two hooks run together, as the list runs them, over a server that pages, filters and
 * answers one row as the runtime does (`sidebar/store.ts`, `sidebar/chat-row.ts`).
 */
import { createElement, useRef, type ReactNode } from "react";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type IndexEvent = { type: string; entityId?: string; payload?: Record<string, unknown> };
const events = vi.hoisted(() => ({ handlers: new Set<(event: unknown) => void>() }));
vi.mock("@/gateway/useOrchestrationEvents", async () => {
  const { useEffect } = await import("react");
  return {
    useOrchestrationEvents: (handler: (event: unknown) => void) => useEffect(() => {
      events.handlers.add(handler);
      return () => { events.handlers.delete(handler); };
    }, [handler]),
  };
});

import { rowToSidebarSession, SIDEBAR_SCOPE_CACHE, type SidebarSession } from "@/components/sidebar/recent-chats/session-rows";
import { SIDEBAR_READ_MAX } from "@/components/sidebar/recent-chats/sidebar-list-reads";
import { FOLDER_RETRY_MS, useSidebarFolderPages, type SidebarFolderRows } from "@/components/sidebar/recent-chats/useSidebarFolderPages";
import { useSidebarSessions } from "@/components/sidebar/recent-chats/useSidebarSessions";
import { GatewayContext } from "@/gateway/store";
import type { SidebarFilter } from "@/lib/sidebarFilter";

const PROJECT = "project-a";
const MY_CHATS: SidebarFilter = { chats: "participated", status: "any" };
const LEAD: SidebarFilter = { chats: "lead", status: "any" };
const START = Date.parse("2026-12-01T00:00:00.000Z");

interface Chat {
  sessionKey: string;
  projectId: string;
  folderId: string | null;
  /** The project that owns `folderId` (defaults to `PROJECT`, matching the runtime's project-scoped folder join). */
  folderProjectId?: string;
  isPinned: boolean;
  lastTextAt: string;
  /** When the person last wrote; null where they never did. */
  lastOperatorAt: string | null;
  lastReply: string | null;
  avatarKind?: "initials" | "icon" | "image";
  avatarValue?: string | null;
}

const chats = new Map<string, Chat>();
let clock = START;
const nextTime = () => new Date((clock += 60_000)).toISOString();
const key = (name: string) => `agent:main:${name}`;

function add(name: string, over: Partial<Chat> = {}) {
  const at = nextTime();
  chats.set(key(name), { sessionKey: key(name), projectId: PROJECT, folderId: null, isPinned: false, lastTextAt: at, lastOperatorAt: at, lastReply: "old", ...over });
}
/** `count` chats named `<prefix>-0` (the newest) and on. */
function addMany(prefix: string, count: number, over: Partial<Chat> = {}) {
  for (let n = count - 1; n >= 0; n -= 1) add(`${prefix}-${n}`, over);
}

type Params = Record<string, unknown>;
function wire(chat: Chat, withOwnTime: boolean) {
  const { folderId: _folder, folderProjectId: _folderProject, lastOperatorAt, ...row } = chat;
  return {
    ...row, sessionId: `s-${chat.sessionKey}`, agentId: "main", title: chat.sessionKey, pinLabel: null,
    unread: false, unreadAgentCount: 0, kind: "direct", chatKind: "chat", updatedAt: chat.lastTextAt,
    ...(withOwnTime ? { lastOperatorAt } : {}),
  };
}
function page(of: Chat[], params: Params) {
  const mine = params.participated === true;
  const sortAt = (chat: Chat) => (mine ? chat.lastOperatorAt! : chat.lastTextAt);
  const order = (a: Chat, b: Chat) => sortAt(b).localeCompare(sortAt(a)) || a.sessionKey.localeCompare(b.sessionKey);
  const cursor = params.cursor as { sortAt: string; sessionKey: string } | undefined;
  const after = of
    .filter((chat) => !mine || chat.lastOperatorAt !== null)
    .sort(order)
    .filter((chat) => !cursor || sortAt(chat) < cursor.sortAt || (sortAt(chat) === cursor.sortAt && chat.sessionKey > cursor.sessionKey));
  const rows = after.slice(0, Math.min(Number(params.limit), SIDEBAR_READ_MAX));
  const last = rows.at(-1);
  return {
    sessions: rows.map((chat) => wire(chat, mine || params.pinnedOnly === true)),
    nextCursor: last && after.length > rows.length ? { sortAt: sortAt(last), sessionKey: last.sessionKey } : null,
  };
}
function answer(method: string, params: Params): unknown {
  const all = [...chats.values()].filter((chat) => params.allProjects === true || chat.projectId === params.projectId);
  // One row is answered whatever its project.
  if (method === "sidebar.chats.get") {
    const chat = chats.get(String(params.sessionKey));
    const mine = params.participated === true;
    return { session: chat && (!mine || chat.lastOperatorAt) ? wire(chat, mine) : null };
  }
  if (params.pinnedOnly) return page(all.filter((chat) => chat.isPinned), params);
  const activeFolderId = (chat: Chat) => (
    chat.folderId && chat.projectId === (chat.folderProjectId ?? PROJECT) ? chat.folderId : null
  );
  const inFolder = (projectId: string, folderId: string) => all.filter(
    (chat) => activeFolderId(chat) === folderId && chat.projectId === projectId && !chat.isPinned,
  );
  const folder = params.folder as { projectId: string; folderId: string } | null;
  if (folder) return page(inFolder(folder.projectId, folder.folderId), params);
  const prefetch = params.prefetchFolders as { projectId: string; folderId: string }[] | undefined;
  return {
    ...page(all.filter((chat) => activeFolderId(chat) === null), params),
    folderStats: [],
    ...(prefetch ? { folderPages: prefetch.map((ref) => ({ ...ref, ...page(inFolder(ref.projectId, ref.folderId), { ...params, cursor: undefined }) })) } : {}),
  };
}

const statusHandlers = new Set<(status: string) => void>();
/** Holds an answer back, after it was made: what the server says then is already old. */
let gate: (method: string, params: Params) => Promise<unknown> | undefined;
let refuse: (method: string, params: Params) => boolean;
const request = vi.fn(async (method: string, params: Params) => {
  if (refuse(method, params)) return { ok: false, error: { message: "refused" } };
  const payload = answer(method, params);
  await gate(method, params);
  return { ok: true, payload };
});
const gateway = {
  status: "connected",
  request,
  on: () => () => undefined,
  onStatus: (handler: (status: string) => void) => {
    statusHandlers.add(handler);
    return () => { statusHandlers.delete(handler); };
  },
};
const calls = (method: string, only: (params: Params) => boolean = () => true) =>
  request.mock.calls.filter(([called, params]) => called === method && only(params));
const listReads = () => calls("sidebar.chats.list", (params) => !params.pinnedOnly && params.folder === null).length;
const rowReads = () => calls("sidebar.chats.get").length;

function held() {
  let release!: () => void;
  const promise = new Promise<void>((done) => { release = done; });
  return { promise, release };
}

const PREFETCHED = [{ projectId: PROJECT, folderId: "first" }];
const AGENTS = [{ id: "main" }];
function useList({
  filter,
  allPinned = false,
  allProjects = false,
}: {
  filter: SidebarFilter;
  allPinned?: boolean;
  allProjects?: boolean;
}) {
  const rowsRef = useRef<SidebarFolderRows | null>(null);
  const list = useSidebarSessions(AGENTS, null, PROJECT, allProjects, allProjects, true, filter, true, 0, PREFETCHED, allPinned, false, rowsRef);
  const folders = useSidebarFolderPages({
    agents: AGENTS, filterAgentId: null, projectId: PROJECT, allProjects, allProjectFolders: allProjects, filter, scopeReady: true,
    membershipRevision: 0, prefetchedPages: list.prefetchedFolderPages, prefetching: list.loading, prefetchFolders: PREFETCHED, rowsRef,
  });
  return { list, folders };
}
type Shown = { current: ReturnType<typeof useList> };

async function openList(filter: SidebarFilter, allPinned = false, allProjects = false): Promise<Shown> {
  const { result } = renderHook(() => useList({ filter, allPinned, allProjects }), {
    wrapper: ({ children }: { children: ReactNode }) => createElement(GatewayContext.Provider, { value: gateway as never }, children),
  });
  await waitFor(() => expect(result.current.list.loading).toBe(false));
  return result;
}
const names = (rows: SidebarSession[]) => rows.map((row) => row.key.replace("agent:main:", ""));
const rowsOf = ({ current: { list, folders } }: Shown) => [...list.pinned, ...list.sessions, ...folders.folderSessions];
const replyOf = (shown: Shown, name: string) => rowsOf(shown).find((row) => row.key === key(name))?.lastReply;

/** A message in a chat: what the server holds from then on. The event is sent apart. */
function say(name: string, lastReply: string | null) {
  Object.assign(chats.get(key(name))!, { lastReply, lastTextAt: nextTime() });
}
function tell(...told: IndexEvent[]) {
  act(() => {
    for (const event of told) for (const handler of [...events.handlers]) handler(event);
  });
}
const message = (name: string, action = "message"): IndexEvent => ({
  type: "session_index.updated",
  entityId: key(name),
  payload: { action, agentId: "main", leadKey: null, rootKey: key(name) },
});
const reconnect = () => act(() => { for (const handler of [...statusHandlers]) handler("connected"); });
let visibility: DocumentVisibilityState = "visible";
Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
const showTab = (state: DocumentVisibilityState) => act(() => {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
});
/** First pages alone: one for each time the list is read. */
const firstPages = () => calls("sidebar.chats.list", (params) => !params.pinnedOnly && params.folder === null && !params.cursor).length;
const labelOf = (shown: Shown, name: string) => rowsOf(shown).find((row) => row.key === key(name))?.label;
const wait = (ms: number) => act(() => new Promise((done) => setTimeout(done, ms)));

// A list left mounted would answer the next test's events and write to the shared cache.
afterEach(cleanup);
beforeEach(() => {
  chats.clear();
  clock = START;
  SIDEBAR_SCOPE_CACHE.clear();
  events.handlers.clear();
  statusHandlers.clear();
  gate = () => undefined;
  refuse = () => false;
  visibility = "visible";
  gateway.status = "connected";
  request.mockClear();
});

/** Two pages of Recent, two of a folder that comes with the list, and a folder that is opened on its own. */
async function openEverything(filter: SidebarFilter): Promise<Shown> {
  addMany("later", 3, { folderId: "later" });
  addMany("filed", 50, { folderId: "first" });
  addMany("chat", 60);
  const shown = await openList(filter);
  act(() => {
    shown.current.list.loadMore();
    shown.current.folders.loadMoreFolder("first");
    shown.current.folders.ensureFolder("later");
  });
  await waitFor(() => expect(shown.current.list.sessions).toHaveLength(60));
  await waitFor(() => expect(shown.current.folders.folderSessions).toHaveLength(53));
  return shown;
}

describe("a row's last reply", () => {
  it("is always set, so a reply that is gone does not stay on the row", async () => {
    expect(rowToSidebarSession({ sessionKey: key("a"), updatedAt: "2026-12-01T00:00:00.000Z" } as never)).toHaveProperty("lastReply", null);
    add("a", { lastReply: "Before the reset." });
    const shown = await openList(MY_CHATS);
    expect(replyOf(shown, "a")).toBe("Before the reset.");
    say("a", null);
    tell(message("a"));
    await waitFor(() => expect(replyOf(shown, "a")).toBeNull());
  });

  it.each([["My chats", MY_CHATS], ["Lead", LEAD]])("changes with a message wherever the row was loaded, in %s, without reading the list", async (_view, filter) => {
    const shown = await openEverything(filter);
    const lists = listReads();
    for (const name of ["chat-55", "filed-45", "later-2"]) {
      say(name, `new in ${name}`);
      tell(message(name));
      await waitFor(() => expect(replyOf(shown, name)).toBe(`new in ${name}`));
    }
    expect(listReads()).toBe(lists);
    expect(rowReads()).toBe(3);
  });

  it("moves a row from a folder's second page to the folder's top, where it stays after the next list read", async () => {
    const shown = await openEverything(LEAD);
    say("filed-45", "new");
    tell(message("filed-45"));
    await waitFor(() => expect(names(shown.current.folders.folderSessions)[0]).toBe("filed-45"));
    act(() => shown.current.list.refetch());
    await wait(50);
    await waitFor(() => expect(shown.current.list.loading).toBe(false));
    const filed = names(shown.current.folders.folderSessions).filter((name) => name.startsWith("filed"));
    expect(filed[0]).toBe("filed-45");
    expect(new Set(filed).size).toBe(50);
    expect(filed).toHaveLength(50);
  });

  it("is new on every loaded row after the connection was lost", async () => {
    const shown = await openEverything(MY_CHATS);
    for (const chat of chats.values()) chat.lastReply = "while away";
    reconnect();
    await waitFor(() => expect(new Set(rowsOf(shown).map((row) => row.lastReply))).toEqual(new Set(["while away"])));
    expect(shown.current.list.sessions).toHaveLength(60);
    expect(shown.current.folders.folderSessions).toHaveLength(53);
    // The next ordinary read is the first page alone again.
    const before = calls("sidebar.chats.list").length;
    act(() => shown.current.list.refetch());
    await wait(50);
    expect(calls("sidebar.chats.list").length).toBe(before + 2);
  });

  it("reads every row again once more when that read failed", async () => {
    const shown = await openEverything(MY_CHATS);
    for (const chat of chats.values()) chat.lastReply = "while away";
    refuse = (method, params) => method === "sidebar.chats.list" && Boolean(params.cursor);
    reconnect();
    await waitFor(() => expect(replyOf(shown, "chat-0")).toBe("while away"));
    expect(replyOf(shown, "chat-55")).toBe("old");
    refuse = () => false;
    await wait(50);
    act(() => shown.current.list.refetch());
    await waitFor(() => expect(replyOf(shown, "chat-55")).toBe("while away"));
    await waitFor(() => expect(replyOf(shown, "filed-45")).toBe("while away"));
  });

  it("is new on each of many chats that change at once, at most twelve reads at a time", async () => {
    const shown = await openEverything(LEAD);
    const lists = listReads();
    const changed = [...Array.from({ length: 25 }, (_, n) => `chat-${n + 30}`), "filed-49", "later-0"];
    changed.forEach((name) => say(name, "new"));
    tell(...changed.map((name) => message(name)));
    await waitFor(() => expect(rowReads()).toBe(12));
    await waitFor(() => expect(changed.map((name) => replyOf(shown, name))).toEqual(changed.map(() => "new")), { timeout: 5_000 });
    expect(rowReads()).toBe(changed.length);
    expect(listReads()).toBe(lists);
  }, 10_000);

  it("goes when the chat starts a new conversation, below the first page too", async () => {
    const shown = await openEverything(MY_CHATS);
    Object.assign(chats.get(key("chat-55"))!, { lastReply: null });
    tell(message("chat-55", "session_start"));
    await waitFor(() => expect(replyOf(shown, "chat-55")).toBeNull());
  });

  it("is never replaced by an older answer that comes late", async () => {
    add("a");
    const shown = await openList(MY_CHATS);
    const slow = held();
    gate = (method) => (method === "sidebar.chats.get" && rowReads() === 1 ? slow.promise : undefined);
    say("a", "first");
    tell(message("a"));
    await waitFor(() => expect(rowReads()).toBe(1));
    say("a", "second");
    tell(message("a"));
    await waitFor(() => expect(replyOf(shown, "a")).toBe("second"));
    await act(async () => { slow.release(); await slow.promise; });
    await wait(20);
    expect(replyOf(shown, "a")).toBe("second");
  });

  it("is not put back by a list read that was already under way", async () => {
    addMany("chat", 3);
    const shown = await openList(MY_CHATS);
    const slow = held();
    gate = (method, params) => (method === "sidebar.chats.list" && !params.pinnedOnly ? slow.promise : undefined);
    act(() => shown.current.list.refetch());
    say("chat-1", "new");
    tell(message("chat-1"));
    await waitFor(() => expect(replyOf(shown, "chat-1")).toBe("new"));
    // Nor is a rename made meanwhile.
    act(() => shown.current.list.patchTitleLocal(key("chat-1"), "Renamed"));
    await act(async () => { slow.release(); await slow.promise; });
    await waitFor(() => expect(shown.current.list.loading).toBe(false));
    expect(replyOf(shown, "chat-1")).toBe("new");
    expect(shown.current.list.sessions.find((row) => row.key === key("chat-1"))?.label).toBe("Renamed");
  });
});

describe("a chat's picture", () => {
  it("comes to its row wherever it was loaded and goes again, without reading the list or moving the row", async () => {
    const shown = await openEverything(MY_CHATS);
    const lists = listReads();
    const before = rowsOf(shown).map((row) => row.key);
    const pictureOf = (name: string) => rowsOf(shown).find((row) => row.key === key(name))?.avatarValue;
    for (const name of ["chat-55", "filed-45"]) {
      Object.assign(chats.get(key(name))!, { avatarKind: "image", avatarValue: `of-${name}` });
      tell(message(name, "picture"));
      await waitFor(() => expect(pictureOf(name)).toBe(`of-${name}`));
      Object.assign(chats.get(key(name))!, { avatarKind: "initials", avatarValue: null });
      tell(message(name, "picture"));
      await waitFor(() => expect(pictureOf(name)).toBeNull());
    }
    expect(rowsOf(shown).map((row) => row.key)).toEqual(before);
    // Nothing is read for a chat that is not loaded.
    const rows = rowReads();
    tell(message("elsewhere", "picture"));
    await wait(400);
    expect(rowReads()).toBe(rows);
    expect(listReads()).toBe(lists);
  });
});

describe("a tab in the background", () => {
  it("reads every loaded row again when it is shown, since the event stream skips what came after a reconnect there", async () => {
    const shown = await openEverything(MY_CHATS);
    showTab("hidden");
    reconnect();
    await wait(50);
    for (const chat of chats.values()) chat.lastReply = "after the reconnect";
    showTab("visible");
    await waitFor(() => expect(new Set(rowsOf(shown).map((row) => row.lastReply))).toEqual(new Set(["after the reconnect"])));
  });
});

describe("a row that can't be read", () => {
  it("has the whole list read for it, on the slower throttle", async () => {
    const shown = await openEverything(MY_CHATS);
    say("chat-55", "new");
    refuse = (method) => method === "sidebar.chats.get";
    const before = firstPages();
    for (let n = 0; n < 12; n += 1) {
      tell(message("chat-55"));
      await wait(100);
    }
    expect(rowReads()).toBeGreaterThan(2);
    expect(firstPages()).toBe(before + 1);
    expect(replyOf(shown, "chat-55")).toBe("new");
  });

  it("changes nothing on screen when the connection is gone", async () => {
    addMany("chat", 3);
    const shown = await openList(MY_CHATS);
    const slow = held();
    gate = (method) => (method === "sidebar.chats.get" ? slow.promise.then(() => { throw new Error("Not connected"); }) : undefined);
    tell(message("chat-1"));
    await waitFor(() => expect(rowReads()).toBe(1));
    const before = firstPages();
    gateway.status = "disconnected";
    await act(async () => { slow.release(); await slow.promise; });
    await wait(400);
    act(() => shown.current.list.refetch());
    expect(firstPages()).toBe(before);
    expect(names(shown.current.list.sessions)).toEqual(["chat-0", "chat-1", "chat-2"]);
  });
});

describe("a list read that was already under way", () => {
  /** Reads the list, holds its answer back while `meanwhile` happens, and lets it come. */
  async function during(shown: Shown, slowRead: (params: Params) => boolean, read: () => void, meanwhile: () => Promise<void> | void) {
    const slow = held();
    let asked = false;
    gate = (method, params) => {
      if (method !== "sidebar.chats.list" || !slowRead(params)) return undefined;
      asked = true;
      return slow.promise;
    };
    read();
    await waitFor(() => expect(asked).toBe(true));
    await meanwhile();
    await act(async () => { slow.release(); await slow.promise; });
    await wait(50);
    await waitFor(() => expect(shown.current.list.loading).toBe(false));
  }
  const ofRecent = (params: Params) => !params.pinnedOnly && params.folder === null;

  it("leaves out a chat that was moved to another project and then answered", async () => {
    addMany("chat", 3);
    const shown = await openList(MY_CHATS);
    await during(shown, ofRecent, () => {
      chats.get(key("chat-1"))!.projectId = "project-b";
      say("chat-1", "Moved.");
      // An agent moves its own chat and replies: both events come in one batch.
      tell({ type: "session_index.updated", entityId: key("chat-1"), payload: { action: "project" } }, message("chat-1"));
    }, () => waitFor(() => expect(rowReads()).toBe(1)));
    expect(names(shown.current.list.sessions)).toEqual(["chat-0", "chat-2"]);
  });

  it.each([["a whole", reconnect], ["an ordinary", null]])("leaves a moved chat out of its old folder too, in %s read", async (_kind, whole) => {
    addMany("filed", 3, { folderId: "first" });
    const shown = await openList(MY_CHATS);
    await waitFor(() => expect(shown.current.folders.folderSessions).toHaveLength(3));
    await during(shown, ofRecent, whole ?? (() => act(() => shown.current.list.refetch())), async () => {
      chats.get(key("filed-1"))!.projectId = "project-b";
      say("filed-1", "Moved.");
      tell(message("filed-1"));
      await waitFor(() => expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2"]));
    });
    expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2"]);
    // Nor does the next message in that folder bring it back. My chats goes by when the person wrote, so no row moves.
    say("filed-2", "new");
    tell(message("filed-2"));
    await waitFor(() => expect(replyOf(shown, "filed-2")).toBe("new"));
    expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2"]);
  });

  it("keeps a chat whose message brought it up from below the first page", async () => {
    addMany("chat", 60);
    const shown = await openList(LEAD);
    act(() => shown.current.list.loadMore());
    await waitFor(() => expect(shown.current.list.sessions).toHaveLength(60));
    await during(shown, ofRecent, () => act(() => shown.current.list.refetch()), async () => {
      say("chat-55", "new");
      tell(message("chat-55"));
      await waitFor(() => expect(replyOf(shown, "chat-55")).toBe("new"));
    });
    expect(names(shown.current.list.sessions)[0]).toBe("chat-55");
    expect(shown.current.list.sessions).toHaveLength(60);
  });

  it("puts no old title back, below the first page and in a folder's later pages either", async () => {
    const shown = await openEverything(MY_CHATS);
    const renamed = ["chat-2", "chat-55", "filed-45"];
    await during(shown, (params) => !params.pinnedOnly, reconnect, () => act(() => {
      for (const name of renamed) {
        shown.current.list.patchTitleLocal(key(name), "Renamed");
        shown.current.folders.patchTitleLocal(key(name), "Renamed");
      }
    }));
    expect(renamed.map((name) => labelOf(shown, name))).toEqual(["Renamed", "Renamed", "Renamed"]);
  });
});

describe("the loaded rows", () => {
  it("of a folder can be asked for again a while after a refusal", async () => {
    addMany("later", 2, { folderId: "later" });
    const shown = await openList(MY_CHATS);
    refuse = (_method, params) => params.folder !== null;
    act(() => shown.current.folders.ensureFolder("later"));
    await wait(50);
    refuse = () => false;
    // Not at once: a folder in view asks as soon as it may.
    act(() => shown.current.folders.ensureFolder("later"));
    expect(shown.current.folders.folderPageStatus.later).toMatchObject({ loaded: false, loading: true });
    await wait(FOLDER_RETRY_MS);
    act(() => shown.current.folders.ensureFolder("later"));
    await waitFor(() => expect(names(shown.current.folders.folderSessions)).toEqual(["later-0", "later-1"]));
  }, 15_000);

  it("lose none when a new chat pushes the first page's last row down", async () => {
    addMany("chat", 60);
    const shown = await openList(LEAD);
    act(() => shown.current.list.loadMore());
    await waitFor(() => expect(shown.current.list.sessions).toHaveLength(60));
    add("brand-new");
    tell(message("brand-new"));
    await waitFor(() => expect(names(shown.current.list.sessions)[0]).toBe("brand-new"));
    expect(names(shown.current.list.sessions)).toEqual(["brand-new", ...Array.from({ length: 60 }, (_, n) => `chat-${n}`)]);
  });

  it("stay when the list can't be read", async () => {
    addMany("chat", 3);
    const shown = await openList(MY_CHATS);
    refuse = () => true;
    act(() => shown.current.list.refetch());
    await wait(20);
    await waitFor(() => expect(shown.current.list.loading).toBe(false));
    expect(names(shown.current.list.sessions)).toEqual(["chat-0", "chat-1", "chat-2"]);
  });
});

describe("a pinned row", () => {
  const WROTE = "2026-12-10T08:00:00.000Z";
  const ANSWERED = "2026-12-12T09:00:00.000Z";
  const timeOf = (shown: Shown, name: string) => shown.current.list.pinned.find((row) => row.key === key(name))?.updatedAt;

  it("shows when the person last wrote under My chats, the last message where they never did, and keeps both through a message", async () => {
    add("mine", { isPinned: true, lastOperatorAt: WROTE, lastTextAt: ANSWERED });
    add("theirs", { isPinned: true, lastOperatorAt: null, lastTextAt: ANSWERED });
    const shown = await openList(MY_CHATS);
    expect(timeOf(shown, "mine")).toBe(Date.parse(WROTE));
    expect(timeOf(shown, "theirs")).toBe(Date.parse(ANSWERED));

    const lists = listReads();
    say("mine", "new");
    say("theirs", "new");
    const answeredAgain = chats.get(key("theirs"))!.lastTextAt;
    tell(message("mine"), message("theirs"));
    await waitFor(() => expect([replyOf(shown, "mine"), replyOf(shown, "theirs")]).toEqual(["new", "new"]));
    expect(timeOf(shown, "mine")).toBe(Date.parse(WROTE));
    expect(timeOf(shown, "theirs")).toBe(Date.parse(answeredAgain));
    // A chat they never wrote in is asked for once more as anyone's; neither reads the list.
    expect(rowReads()).toBe(3);
    await wait(400);
    expect(listReads()).toBe(lists);
  });

  it("says whether the person ever wrote in it, which the Unread chip goes by", async () => {
    add("mine", { isPinned: true });
    add("theirs", { isPinned: true, lastOperatorAt: null });
    const shown = await openList(MY_CHATS);
    const mine = () => Object.fromEntries(shown.current.list.pinned.map((row) => [row.key.replace("agent:main:", ""), row.mine]));
    expect(mine()).toEqual({ mine: true, theirs: false });
    say("mine", "new");
    say("theirs", "new");
    tell(message("mine"), message("theirs"));
    await waitFor(() => expect(replyOf(shown, "theirs")).toBe("new"));
    expect(mine()).toEqual({ mine: true, theirs: false });
  });

  it("shows the last message in every other view", async () => {
    add("mine", { isPinned: true, lastOperatorAt: WROTE, lastTextAt: ANSWERED });
    expect(timeOf(await openList(LEAD), "mine")).toBe(Date.parse(ANSWERED));
  });

  it("shows its new picture where it stands, and a message still puts it on top", async () => {
    for (const name of ["low", "mid", "top"]) add(name, { isPinned: true });
    const shown = await openList(MY_CHATS);
    const lists = listReads();
    const pictureOf = (name: string) => shown.current.list.pinned.find((row) => row.key === key(name))?.avatarValue;
    Object.assign(chats.get(key("low"))!, { avatarKind: "icon", avatarValue: "lucide:brain" });
    tell(message("low", "picture"));
    await waitFor(() => expect(pictureOf("low")).toBe("lucide:brain"));
    expect(names(shown.current.list.pinned)).toEqual(["top", "mid", "low"]);

    // Both at once: the message is not lost in the picture's read.
    say("low", "new");
    tell(message("low"), message("low", "picture"));
    await waitFor(() => expect(names(shown.current.list.pinned)).toEqual(["low", "top", "mid"]));
    expect(listReads()).toBe(lists);
  });

  it("goes on top for a message whose read a picture's read overtook", async () => {
    for (const name of ["low", "top"]) add(name, { isPinned: true });
    const shown = await openList(MY_CHATS);
    const slow = held();
    gate = (method) => (method === "sidebar.chats.get" ? slow.promise : undefined);
    say("low", "new");
    tell(message("low"));
    await waitFor(() => expect(rowReads()).toBe(1));
    gate = () => undefined;
    tell(message("low", "picture"));
    await waitFor(() => expect(names(shown.current.list.pinned)).toEqual(["low", "top"]));
    await act(async () => { slow.release(); await slow.promise; });
  });

  it("stays when its own row has no answer", async () => {
    add("quiet", { isPinned: true });
    const shown = await openList(MY_CHATS);
    const answered = request.getMockImplementation()!;
    request.mockImplementation(async (method, params) => (method === "sidebar.chats.get" ? { ok: true, payload: { session: null } } : answered(method, params)));
    try {
      const lists = listReads();
      tell(message("quiet"));
      await waitFor(() => expect(listReads()).toBe(lists + 1));
      await waitFor(() => expect(shown.current.list.loading).toBe(false));
      expect(names(shown.current.list.pinned)).toEqual(["quiet"]);
    } finally {
      request.mockImplementation(answered);
    }
  });

  it("is listed past the hundredth, page after page", async () => {
    addMany("pin", 130, { isPinned: true });
    const shown = await openList(MY_CHATS, true);
    expect(names(shown.current.list.pinned)).toEqual(Array.from({ length: 130 }, (_, n) => `pin-${n}`));
    const pages = calls("sidebar.chats.list", (params) => params.pinnedOnly === true).map(([, params]) => params);
    expect(pages).toHaveLength(2);
    expect(pages.every((params) => Number(params.limit) <= SIDEBAR_READ_MAX)).toBe(true);
    // The runtime refuses these beside `pinnedOnly`.
    for (const name of ["participated", "kinds", "unreadState", "includePinned", "excludeSessionKeyContains", "allowSessionKeyContains", "includeFolderStats", "prefetchFolders"]) {
      expect(pages[0][name]).toBeUndefined();
    }
  });
});

describe("a chat moved to another project from outside", () => {
  it("leaves its old folder under one project even when no message follows", async () => {
    addMany("filed", 3, { folderId: "first" });
    addMany("later", 2, { folderId: "later" });
    const shown = await openList(MY_CHATS);
    act(() => shown.current.folders.ensureFolder("later"));
    await waitFor(() => expect(shown.current.folders.folderSessions).toHaveLength(5));

    chats.get(key("filed-1"))!.projectId = "project-b";
    chats.get(key("later-0"))!.projectId = "project-b";
    tell(
      { type: "session_index.updated", entityId: key("filed-1"), payload: { action: "project", projectId: "project-b" } },
      { type: "session_index.updated", entityId: key("later-0"), payload: { action: "project", projectId: "project-b" } },
    );
    await waitFor(() => expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2", "later-1"]));

    // An ordinary refetch and another chat's message do not put the moved rows back.
    act(() => shown.current.list.refetch());
    await wait(50);
    await waitFor(() => expect(shown.current.list.loading).toBe(false));
    say("filed-2", "still here");
    tell(message("filed-2"));
    await waitFor(() => expect(replyOf(shown, "filed-2")).toBe("still here"));
    expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2", "later-1"]);
  });

  it("also leaves its old folder under one project when the move event omits projectId", async () => {
    addMany("filed", 3, { folderId: "first" });
    const shown = await openList(MY_CHATS);
    await waitFor(() => expect(shown.current.folders.folderSessions).toHaveLength(3));

    chats.get(key("filed-1"))!.projectId = "project-b";
    tell({ type: "session_index.updated", entityId: key("filed-1"), payload: { action: "project" } });
    await waitFor(() => expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2"]));
  });

  it("leaves its old folder under All projects and carries the new project, with or without a message", async () => {
    addMany("filed", 3, { folderId: "first" });
    add("pinned-chat", { isPinned: true });
    const shown = await openList(MY_CHATS, false, true);
    await waitFor(() => expect(shown.current.folders.folderSessions).toHaveLength(3));

    // Case 1: project event with no message afterwards.
    chats.get(key("filed-1"))!.projectId = "project-b";
    chats.get(key("pinned-chat"))!.projectId = "project-b";
    tell(
      { type: "session_index.updated", entityId: key("filed-1"), payload: { action: "project", projectId: "project-b" } },
      { type: "session_index.updated", entityId: key("pinned-chat"), payload: { action: "project", projectId: "project-b" } },
    );
    await waitFor(() => expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0", "filed-2"]));
    await waitFor(() => expect(shown.current.list.sessions.find((row) => row.key === key("filed-1"))?.projectId).toBe("project-b"));
    expect(shown.current.list.pinned.find((row) => row.key === key("pinned-chat"))?.projectId).toBe("project-b");

    // Case 2: a message arrives in a moved foldered chat (row re-read must adopt the new projectId, not keep the old one).
    chats.get(key("filed-2"))!.projectId = "project-b";
    say("filed-2", "moved and answered");
    tell(message("filed-2"));
    await waitFor(() => expect(names(shown.current.folders.folderSessions)).toEqual(["filed-0"]));
    await waitFor(() => expect(shown.current.list.sessions.find((row) => row.key === key("filed-2"))?.projectId).toBe("project-b"));
    expect(replyOf(shown, "filed-2")).toBe("moved and answered");
  });
});
