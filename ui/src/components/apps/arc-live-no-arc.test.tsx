import { renderHook } from "@testing-library/react";
import { type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { arcLiveFile, clearArcLiveGlobals, runArcLiveScripts } from "./arc-live.test-helpers";

/**
 * Live arc without an arc, and shell project and All-projects scope propagation. Live arc has no Chats page: it reads
 * no chat lists in any scope.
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
  const opened: Array<{ kind: string; ref: string; options?: unknown }> = [];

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
    open: vi.fn((kind: string, ref: string, options?: unknown) => opened.push({ kind, ref, options })),
    openChat: vi.fn((ref: string) => opened.push({ kind: "chat", ref })),
    setView: vi.fn(),
  };

  const setCount = vi.fn();
  (window as unknown as Record<string, unknown>).PlayerOne = {
    connect: () => Promise.resolve(gw),
    context: () => ctx,
    onContextChange: (fn: (c: ContextSnapshot) => void) => {
      ctxListeners.push(fn);
      return () => {};
    },
    setCount,
  };

  runArcLiveScripts();

  const emitContext = (next: ContextSnapshot) => {
    ctx = next;
    for (const fn of ctxListeners.slice()) fn(next);
  };

  return { gw, calls, opened, emitContext, setCount };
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

  it("shows the Start an arc empty state when a project has no arc, hides arc-only tabs and reads no chat list", async () => {
    const { calls, opened, setCount } = mountLiveArc(BASE_CTX, async (method) => {
      if (method === "journal.query") return { ok: true, payload: { entries: [] } };
      return { ok: true, payload: {} };
    });

    await flush();

    expect(setCount).toHaveBeenCalledWith("arc", 0);

    // Header shows the project name cleanly with no "No arc has written..." error banner and chooser hidden.
    expect(document.getElementById("arc-title")?.textContent).toBe("Home");
    expect(document.getElementById("notice")?.textContent).toBe("");
    expect((document.getElementById("choose") as HTMLElement).hidden).toBe(true);

    // Only Activity tab stays unhidden internally (row hidden because <2 tabs), while the no-arc empty state stands in
    // for the standalone Live arc page.
    expect(document.getElementById("tab-inbox")).toBeNull();
    expect(document.getElementById("tab-now")).toBeNull();
    expect(document.getElementById("tab-chats")).toBeNull();
    expect((document.getElementById("tab-activity") as HTMLElement).hidden).toBe(false);
    expect(document.getElementById("tab-activity")?.getAttribute("aria-selected")).toBe("true");
    expect((document.getElementById("panel-activity") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("tab-organization") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("tab-decisions") as HTMLElement).hidden).toBe(true);
    // With only one visible tab, the tab row itself is hidden.
    expect((document.querySelector(".tabs") as HTMLElement).hidden).toBe(true);

    // Standalone Live arc shows the no-arc empty state with plain copy and a Start an arc CTA.
    const empty = document.getElementById("no-arc-empty") as HTMLElement;
    expect(empty).not.toBeNull();
    expect(empty.hidden).toBe(false);
    expect(document.getElementById("no-arc-heading")?.textContent).toBe("No arc yet");
    expect(empty.querySelector(".no-arc-desc")?.textContent).toBe(
      "A team of agents for long-running work across several areas.",
    );
    expect(empty.textContent).not.toMatch(/experimental|preview|\u2014/i);

    const startButton = document.getElementById("start-arc-btn") as HTMLButtonElement;
    expect(startButton).not.toBeNull();
    expect(startButton.textContent).toBe("Start an arc");
    startButton.click();

    // Opens a new chat with the install's main agent (empty ref, never hardcoded "main" or "Mai"), sending the prompt
    // with arc-router pinned.
    expect(opened).toEqual([
      {
        kind: "new-chat",
        ref: "",
        options: { prompt: "Help me start an arc.", skills: ["arc-router"] },
      },
    ]);

    expect(calls.map((c) => c.method).filter((m) => m === "session_index.list" || m === "sessions.list")).toEqual([]);
  });

  it("keeps Activity visible and hides the no-arc empty state in single-tab mode (e.g. Dashboard Activity tab)", async () => {
    window.history.replaceState(null, "", "/?tab=activity&single=1");
    mountLiveArc(BASE_CTX, async (method) => {
      if (method === "journal.query") return { ok: true, payload: { entries: [] } };
      return { ok: true, payload: {} };
    });

    await flush();

    expect((document.getElementById("no-arc-empty") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("panel-activity") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".act-lanes") as HTMLElement).hidden).toBe(true);
  });

  it("shows arc tabs when switching to a project with an arc, and falls back from Tasks to Activity when switching back to a no-arc project", async () => {
    let activeProject = "proj-p1";
    const { emitContext, setCount } = mountLiveArc(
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
        return { ok: true, payload: {} };
      },
    );

    await flush();
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(false);
    expect(document.getElementById("arc-title")?.textContent).toBe("ARC");
    expect((document.querySelector(".act-lanes") as HTMLElement).hidden).toBe(false);
    const arcReports = () => setCount.mock.calls.filter(([view]) => view === "arc").map(([, n]) => n);
    expect(arcReports()).toEqual([1]);

    // Open Tasks tab, then switch shell project to Home (no arc).
    (document.getElementById("tab-tasks") as HTMLButtonElement).click();
    expect(document.getElementById("tab-tasks")?.getAttribute("aria-selected")).toBe("true");

    activeProject = "proj-home";
    emitContext({ ...BASE_CTX, projectId: "proj-home", projectName: "Home" });
    await flush();

    // Arc tabs hide, the no-arc empty state appears, and Activity panel hides behind it.
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(true);
    expect(document.getElementById("tab-activity")?.getAttribute("aria-selected")).toBe("true");
    expect((document.getElementById("panel-activity") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("no-arc-empty") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".act-lanes") as HTMLElement).hidden).toBe(true);
    expect(document.getElementById("arc-title")?.textContent).toBe("Home");
    expect(arcReports()).toEqual([1, 0]);

    // Switch back to Player One: arc tabs and timeline return and no-arc empty state hides.
    activeProject = "proj-p1";
    emitContext({ ...BASE_CTX, projectId: "proj-p1", projectName: "Player One" });
    await flush();
    expect((document.getElementById("no-arc-empty") as HTMLElement).hidden).toBe(true);
    expect((document.getElementById("tab-tasks") as HTMLElement).hidden).toBe(false);
    expect((document.querySelector(".act-lanes") as HTMLElement).hidden).toBe(false);
    expect(arcReports()).toEqual([1, 0, 1]);
  });

  it("in All projects mode, shows the 'All projects' header and reads no chat list", async () => {
    const { calls } = mountLiveArc({ ...BASE_CTX, allProjects: true, projectName: null }, async (method) => {
      if (method === "journal.query") return { ok: true, payload: { entries: [] } };
      return { ok: true, payload: {} };
    });

    await flush();
    expect(document.getElementById("arc-title")?.textContent).toBe("All projects");
    expect(document.getElementById("tab-chats")).toBeNull();
    expect(calls.map((c) => c.method).filter((m) => m === "session_index.list" || m === "sessions.list")).toEqual([]);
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
