import { renderHook } from "@testing-library/react";
import { type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * Live arc without an arc, shell project and All-projects scope propagation,
 * project-scoped and All-projects Chats with 200-row paging and per-row project pills.
 */

const projectMock = vi.hoisted(() => ({
  value: {
    ready: true,
    scopeProjectId: "proj-home" as string | undefined,
    lastProjectId: "proj-home",
    allProjects: false,
    projects: [
      { id: "proj-home", name: "Home" },
      { id: "proj-p1", name: "Player One" },
    ],
  },
}));

vi.mock("@/contexts/ProjectContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/ProjectContext")>()),
  useProject: () => projectMock.value,
}));
vi.mock("@/contexts/OperatorIdentityContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/OperatorIdentityContext")>()),
  useOperatorIdentity: () => ({ contactId: "contact-1", displayName: "Frank" }),
}));
vi.mock("next-themes", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-themes")>()),
  useTheme: () => ({ resolvedTheme: "light" }),
}));

import { useAppContext } from "./useAppContext";

const flush = async () => {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
};

const bodyHtml = () => {
  const html = arcLiveFile("index.html");
  const match = /<body>([\s\S]*)<\/body>/i.exec(html);
  if (!match) throw new Error("arc-live index.html has no body");
  return match[1].replace(/<script[\s\S]*?<\/script>/gi, "");
};

type ContextSnapshot = {
  projectId: string;
  allProjects: boolean;
  projectName: string | null;
  agentId: string | null;
  sessionKey: string | null;
  person: { id: string; name: string } | null;
  theme: "light" | "dark";
  locale: string;
};

type FakeHandler = (method: string, params: Record<string, unknown>) => Promise<{ ok: boolean; payload?: unknown; error?: { message: string } }>;

function mountLiveArc(initialContext: ContextSnapshot, handler: FakeHandler) {
  document.body.innerHTML = bodyHtml();
  let ctx = initialContext;
  const ctxListeners: Array<(c: ContextSnapshot) => void> = [];
  const statusListeners: Array<(s: string) => void> = [];
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const opened: Array<{ kind: string; ref: string }> = [];

  const gw = {
    status: "connected",
    request: vi.fn((method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      return handler(method, params);
    }),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn((fn: (s: string) => void) => {
      statusListeners.push(fn);
      return () => {};
    }),
    open: vi.fn((kind: string, ref: string) => opened.push({ kind, ref })),
    openChat: vi.fn((ref: string) => opened.push({ kind: "chat", ref })),
    setView: vi.fn(),
  };

  (window as unknown as Record<string, unknown>).PlayerOne = {
    connect: () => Promise.resolve(gw),
    context: () => ctx,
    onContextChange: (fn: (c: ContextSnapshot) => void) => {
      ctxListeners.push(fn);
      return () => {};
    },
  };

  runArcLiveScripts();

  const emitContext = (next: ContextSnapshot) => {
    ctx = next;
    for (const fn of ctxListeners.slice()) fn(next);
  };

  return { gw, calls, opened, emitContext };
}

const BASE_CTX: ContextSnapshot = {
  projectId: "proj-home",
  allProjects: false,
  projectName: "Home",
  agentId: null,
  sessionKey: null,
  person: { id: "contact-1", name: "Frank" },
  theme: "light",
  locale: "en-GB",
};

describe("Live arc without an arc and shell project scope", () => {
  beforeEach(() => {
    clearArcLiveGlobals();
    window.history.replaceState(null, "", "/");
  });

  afterEach(() => {
    clearArcLiveGlobals();
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("hides Organization, Tasks, Decisions and Now's arc-only controls when a project has no arc, and lists project Chats via session_index.list with paging", async () => {
    const page1 = Array.from({ length: 200 }, (_, i) => ({
      sessionKey: `agent:mai:chat-${i}`,
      agentId: "mai",
      title: `Home chat ${i}`,
      updatedAt: 1_700_000_000_000 - i * 1000,
      lastText: `Preview ${i}`,
    }));
    const page2 = [
      {
        sessionKey: "agent:ada:chat-200",
        agentId: "ada",
        title: "Boiler check",
        updatedAt: 1_699_000_000_000,
        lastText: "Updated slot",
      },
    ];

    const { calls } = mountLiveArc(BASE_CTX, async (method, params) => {
      if (method === "journal.query") return { ok: true, payload: { entries: [] } };
      if (method === "session_index.list") {
        const offset = Number(params.offset ?? 0);
        return { ok: true, payload: { sessions: offset === 0 ? page1 : page2 } };
      }
      return { ok: true, payload: {} };
    });

    await flush();

    // Header shows the project name cleanly with no "No arc has written..." error banner and chooser hidden.
    expect(document.getElementById("arc-title")?.textContent).toBe("Home");
    expect(document.getElementById("notice")?.textContent).toBe("");
    expect((document.getElementById("choose") as HTMLElement).hidden).toBe(true);

    // Inbox, Now, Activity and Chats are visible; Organization, Tasks and Decisions are hidden.
    expect((document.getElementById("tab-inbox") as HTMLElement).hidden).toBe(false);
    expect((document.getElementById("tab-now") as HTMLElement).hidden).toBe(false);
    expect((document.getElementById("tab-activity") as HTMLElement).hidden).toBe(false);
    expect((document.getElementById("tab-chats") as HTMLElement).hidden).toBe(false);
    expect((document.getElementById("tab-organization") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("tab-decisions") as HTMLElement).hidden).toBe(true);

    // Now's arc-only controls (timeline and arc write box) are hidden in no-arc mode.
    expect((document.querySelector(".a-lanes") as HTMLElement).hidden).toBe(true);
    expect((document.querySelector(".a-message") as HTMLElement).hidden).toBe(true);

    // ArrowRight from Now skips hidden Organization and lands on Activity.
    const tabNow = document.getElementById("tab-now") as HTMLButtonElement;
    tabNow.focus();
    tabNow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect(document.getElementById("tab-activity")?.getAttribute("aria-selected")).toBe("true");

    // Chats tab badge shows 200 and loads from session_index.list with 200-row offset paging.
    expect(document.querySelector("#tab-chats .count")?.textContent).toBe("200");
    (document.getElementById("tab-chats") as HTMLButtonElement).click();
    expect((document.querySelector(".ch-select") as HTMLElement).hidden).toBe(true);
    expect(document.querySelector(".ch-h")?.textContent).toBe("Chats");
    expect(document.querySelectorAll(".ch-row")).toHaveLength(200);

    const loadMore = document.querySelector(".ch-more-page") as HTMLButtonElement;
    expect(loadMore.hidden).toBe(false);
    loadMore.click();
    await flush();

    expect(calls.filter((c) => c.method === "session_index.list").map((c) => c.params.offset)).toEqual([0, 200]);
    expect(document.querySelectorAll(".ch-row")).toHaveLength(201);
    expect(loadMore.hidden).toBe(true);
  });

  it("shows arc tabs when switching to a project with an arc, and falls back from Tasks to tab 0 when switching back to a no-arc project", async () => {
    let activeProject = "proj-p1";
    const { emitContext } = mountLiveArc(
      { ...BASE_CTX, projectId: "proj-p1", projectName: "Player One" },
      async (method) => {
        if (method === "journal.query") {
          return {
            ok: true,
            payload: { entries: activeProject === "proj-p1" ? [{ id: "e1", arc: "agent:main:aa:arc1", at: Date.now() }] : [] },
          };
        }
        if (method === "arc.tree") {
          return {
            ok: true,
            payload: {
              rootKey: "agent:main:aa:arc1",
              sessions: [{ key: "agent:main:aa:arc1", title: "ARC", state: "running" }],
              divisions: [],
            },
          };
        }
        if (method === "arc.waiting") return { ok: true, payload: { items: [] } };
        if (method === "arc.needs") return { ok: true, payload: { items: [] } };
        if (method === "session_index.list") {
          return {
            ok: true,
            payload: { sessions: [{ sessionKey: "agent:mai:home-1", agentId: "mai", title: "Broadband", updatedAt: Date.now() }] },
          };
        }
        return { ok: true, payload: {} };
      },
    );

    await flush();
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(false);
    expect(document.getElementById("arc-title")?.textContent).toBe("ARC");

    // Open Tasks tab, then switch shell project to Home (no arc).
    (document.getElementById("tab-tasks") as HTMLButtonElement).click();
    expect(document.getElementById("tab-tasks")?.getAttribute("aria-selected")).toBe("true");

    activeProject = "proj-home";
    emitContext({ ...BASE_CTX, projectId: "proj-home", projectName: "Home" });
    await flush();

    // Arc tabs hide and active tab falls back to tab 0 (Inbox).
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(true);
    expect(document.getElementById("tab-inbox")?.getAttribute("aria-selected")).toBe("true");
    expect(document.getElementById("arc-title")?.textContent).toBe("Home");
    expect(document.querySelector("#tab-chats .count")?.textContent).toBe("1");

    // Switch back to Player One: arc tabs return.
    activeProject = "proj-p1";
    emitContext({ ...BASE_CTX, projectId: "proj-p1", projectName: "Player One" });
    await flush();
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".a-lanes") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".a-message") as HTMLElement).hidden).toBe(false);
  });

  it("in All projects mode, shows 'All projects' header, loads Chats via sessions.list with cursor paging and per-row project pills", async () => {
    const { calls } = mountLiveArc(
      { ...BASE_CTX, allProjects: true, projectName: null },
      async (method, params) => {
        if (method === "journal.query") return { ok: true, payload: { entries: [] } };
        if (method === "sessions.list") {
          if (!params.cursor) {
            return {
              ok: true,
              payload: {
                total: 2,
                nextCursor: "cursor-2",
                sessions: [
                  {
                    key: "agent:ada:aa:1",
                    title: "Footer fix",
                    projectId: "proj-p1",
                    projectName: "Player One",
                    updatedAt: 2000,
                    lastMessagePreview: "All 42 checks passed",
                  },
                ],
              },
            };
          }
          return {
            ok: true,
            payload: {
              total: 2,
              sessions: [
                {
                  key: "agent:mai:aa:2",
                  title: "Broadband renewal",
                  projectId: "proj-home",
                  projectName: "Home",
                  updatedAt: 1000,
                  lastMessagePreview: "Same monthly price",
                },
              ],
            },
          };
        }
        return { ok: true, payload: {} };
      },
    );

    await flush();
    expect(document.getElementById("arc-title")?.textContent).toBe("All projects");
    expect(document.querySelector("#tab-chats .count")?.textContent).toBe("2");

    (document.getElementById("tab-chats") as HTMLButtonElement).click();
    expect(document.querySelector(".ch-h")?.textContent).toBe("Chats across all projects");
    expect([...document.querySelectorAll(".ch-proj")].map((el) => el.textContent)).toEqual(["Player One"]);

    const loadMore = document.querySelector(".ch-more-page") as HTMLButtonElement;
    expect(loadMore.hidden).toBe(false);
    loadMore.click();
    await flush();

    expect(calls.filter((c) => c.method === "sessions.list").map((c) => c.params.cursor ?? null)).toEqual([null, "cursor-2"]);
    expect([...document.querySelectorAll(".ch-proj")].map((el) => el.textContent)).toEqual(["Player One", "Home"]);
    expect(loadMore.hidden).toBe(true);
  });
});

describe("useAppContext follows shell project and All projects switches", () => {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={["/dashboard"]}>{children}</MemoryRouter>;

  it("updates allProjects and projectName on shell switch, while pinned and pretend apps never enter All projects", () => {
    projectMock.value = {
      ready: true,
      scopeProjectId: "proj-home",
      lastProjectId: "proj-home",
      allProjects: false,
      projects: [
        { id: "proj-home", name: "Home" },
        { id: "proj-p1", name: "Player One" },
      ],
    };

    const unpinned = renderHook(() => useAppContext({ projectId: "proj-home", chat: null, allowAllProjects: true }), { wrapper });
    const pinned = renderHook(() => useAppContext({ projectId: "proj-home", chat: null, pinned: true }), { wrapper });
    const pretend = renderHook(() => useAppContext({ projectId: "proj-home", chat: null, pretend: true }), { wrapper });

    expect(unpinned.result.current).toMatchObject({ projectId: "proj-home", allProjects: false, projectName: "Home" });

    // Switch to All projects: unpinned follows, pinned and pretend stay on their concrete project.
    projectMock.value = { ...projectMock.value, scopeProjectId: undefined, allProjects: true };
    unpinned.rerender();
    pinned.rerender();
    pretend.rerender();

    expect(unpinned.result.current).toMatchObject({ projectId: "proj-home", allProjects: true, projectName: null });
    expect(pinned.result.current).toMatchObject({ projectId: "proj-home", allProjects: false, projectName: "Home" });
    expect(pretend.result.current).toMatchObject({ projectId: "proj-home", allProjects: false, projectName: "Home" });

    // Switch from All projects to Player One: unpinned moves cleanly to Player One (never resetting back to Home).
    projectMock.value = { ...projectMock.value, scopeProjectId: "proj-p1", lastProjectId: "proj-p1", allProjects: false };
    unpinned.rerender();
    expect(unpinned.result.current).toMatchObject({ projectId: "proj-p1", allProjects: false, projectName: "Player One" });
  });
});
