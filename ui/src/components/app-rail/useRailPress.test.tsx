/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { act, cleanup, renderHook } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getChatProjectAdoptionState, resetChatProjectAdoptionForTests } from "@/lib/chat-project-adoption";
import { readSidebarProjectScope, writeSidebarProjectScope } from "@/lib/sidebar-project-scope";
import type { AppRailEntry, AppRailEntryKind } from "./app-rail-types";
import { useRailPress } from "./useRailPress";

const held = vi.hoisted(() => ({
  project: { enabled: true, allProjects: false, setAllProjects: vi.fn(), setSelectedProjectId: vi.fn() },
  session: { clearSession: vi.fn(), resetChat: vi.fn(), setSelectedAgentId: vi.fn() },
  openChat: vi.fn(),
  inboxToList: vi.fn(() => false),
}));
vi.mock("@/contexts/ProjectContext", () => ({ useProject: () => held.project }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => held.session }));
vi.mock("@/hooks/useOpenChat", () => ({ useOpenChat: () => held.openChat }));
vi.mock("@/components/inbox-unified/inbox-back", () => ({ useInboxRowToList: () => held.inboxToList }));

const CHAT = "/chat/agent/marlow/aa/fair-1";
const onListed = vi.fn();
const onNavigate = vi.fn();

function entry(kind: AppRailEntryKind, ref: string, over: Partial<AppRailEntry> = {}): AppRailEntry {
  return { kind, ref, name: ref, look: { kind: "picture", source: { kind: "letters" }, seed: ref, fallbackIcon: () => null } as never, current: false, here: false, ...over };
}

function at(path: string, { drawer = false, agent = null as string | null } = {}) {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>;
  const view = renderHook(
    () => ({
      rail: useRailPress({ presentation: drawer ? "drawer" : "desktop", scopedAgentId: agent, onListed, onNavigate }),
      path: useLocation().pathname,
      navigate: useNavigate(),
    }),
    { wrapper },
  );
  return {
    switchTo: (kind: AppRailEntryKind, ref: string, here = false) => act(() => view.result.current.rail.switchProject({ kind, ref, here })),
    press: (target: AppRailEntry, event?: object) => act(() => view.result.current.rail.press(target, event as never)),
    openPage: (to: string) => act(() => view.result.current.rail.openPage({ key: "p", name: "P", icon: (() => null) as never, to, current: false })),
    navigate: (to: string) => act(() => view.result.current.navigate(to)),
    preferProject: () => view.result.current.rail.preferProject,
    path: () => view.result.current.path,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  resetChatProjectAdoptionForTests();
  held.project.enabled = true;
  held.project.allProjects = false;
  held.inboxToList.mockReturnValue(false);
});
afterEach(cleanup);

describe("a press on Chats", () => {
  const chats = entry("builtin", "chats");

  it("returns to the start screen from an open chat, matching Dashboard", () => {
    const app = at(CHAT);
    app.press(chats);
    expect(app.path()).toBe("/");
    expect(held.session.resetChat).toHaveBeenCalledWith(undefined);
    expect(onNavigate).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    const scoped = at(CHAT, { agent: "wren" });
    scoped.press(chats);
    expect(scoped.path()).toBe("/chat/wren");
    expect(held.session.resetChat).toHaveBeenCalledWith("wren");
    expect(onNavigate).toHaveBeenCalledOnce();

    vi.clearAllMocks();
    held.project.allProjects = true;
    const all = at(CHAT);
    all.press(chats);
    expect(all.path()).toBe("/new-chat");
    expect(held.session.resetChat).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it.each([
    ["/", null],
    ["/chat", null],
    ["/chat/wren", "wren"],
  ] as const)("keeps the start screen in place on %s without resetting the workspace", (from, agent) => {
    const app = at(from, { agent });
    app.press(chats);
    expect(app.path()).toBe(from);
    expect(held.session.resetChat).not.toHaveBeenCalled();
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it("opens a new chat from any other page, for the agent the list is set to", () => {
    const app = at("/dashboard", { agent: "wren" });
    app.press(chats);
    expect(app.path()).toBe("/chat/wren");
    expect(held.session.resetChat).toHaveBeenCalledWith("wren");
  });

  it("asks which project under All", () => {
    held.project.allProjects = true;
    const app = at("/dashboard");
    app.press(chats);
    expect(app.path()).toBe("/new-chat");
    expect(held.session.resetChat).not.toHaveBeenCalled();
  });

  it("only changes the list in the drawer, which a new address would close", () => {
    const app = at("/dashboard", { drawer: true });
    app.press(chats);
    expect(onListed).toHaveBeenCalledWith("chats");
    expect(app.path()).toBe("/dashboard");
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe("a press on a project or All", () => {
  const harbour = entry("project", "p-harbour");
  const all = entry("builtin", "all");

  it.each([[CHAT, CHAT], ["/jobs", "/jobs"], ["/jobs/job-1", "/dashboard"], ["/agents/wren", "/dashboard"], ["/new-chat", "/"]])(
    "chooses the project from %s and stands on %s",
    (from, to) => {
      const app = at(from);
      app.press(harbour);
      expect(held.project.setSelectedProjectId).toHaveBeenCalledWith("p-harbour");
      expect(app.path()).toBe(to);
      // The list that floats closes over a new page, and stays where only the list changed.
      expect(onNavigate).toHaveBeenCalledTimes(from === to ? 0 : 1);
    },
  );

  it.each([[CHAT, CHAT], ["/", "/new-chat"], ["/chat/wren", "/new-chat"], ["/jobs/job-1", "/dashboard"]])(
    "chooses every project from %s and stands on %s",
    (from, to) => {
      const app = at(from);
      app.press(all);
      expect(held.project.setAllProjects).toHaveBeenCalledWith(true);
      expect(app.path()).toBe(to);
      expect(onNavigate).toHaveBeenCalledTimes(from === to ? 0 : 1);
    },
  );

  it("from the list of projects does the same as on the entry", () => {
    const app = at("/jobs/job-1");
    app.switchTo("project", "p-kiln");
    expect(held.project.setSelectedProjectId).toHaveBeenCalledWith("p-kiln");
    expect(app.path()).toBe("/dashboard");
    app.switchTo("builtin", "all");
    expect(held.project.setAllProjects).toHaveBeenCalledWith(true);
  });

  it("from that list sets the chat list to the project the person is in already, and changes nothing else", () => {
    writeSidebarProjectScope("all");
    const app = at("/jobs/job-1");
    app.switchTo("project", "p-harbour", true);
    expect(readSidebarProjectScope()).toBe("project");
    expect(held.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(app.path()).toBe("/jobs/job-1");
  });

  it("chooses nothing again where the person already is, but shows the chats in the drawer", () => {
    const app = at("/jobs/job-1", { drawer: true });
    app.press({ ...harbour, here: true });
    expect(held.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(app.path()).toBe("/jobs/job-1");
    expect(onListed).toHaveBeenCalledWith("chats");
  });
});

describe("a press on an agent", () => {
  const wren = entry("agent", "wren");

  it("sets the list to it and keeps the chat that is open", () => {
    const app = at(CHAT);
    app.press(wren);
    expect(held.session.setSelectedAgentId).toHaveBeenCalledWith("wren");
    expect(app.path()).toBe(CHAT);
  });

  it.each([["/dashboard", "/chat/wren"], ["/agents/marlow", "/chat/wren"], ["/chat/marlow", "/chat/wren"]])("from %s goes to %s", (from, to) => {
    const app = at(from);
    app.press(wren);
    expect(app.path()).toBe(to);
  });
});

describe("a press on anything else", () => {
  it("opens a chat the way its row does, and still requests project adoption on the open chat", () => {
    const app = at("/dashboard");
    app.press(entry("chat", "agent:marlow:aa:fair-1", { to: CHAT }));
    expect(getChatProjectAdoptionState().chatPress?.sessionKey).toBe("agent:marlow:aa:fair-1");
    app.press(entry("chat", "agent:wren:aa:tides-2", { to: "/chat/agent/wren/aa/tides-2", current: true }));
    expect(held.openChat.mock.calls).toEqual([["agent:marlow:aa:fair-1"]]);
    expect(getChatProjectAdoptionState().chatPress?.sessionKey).toBe("agent:wren:aa:tides-2");
    expect(onNavigate).toHaveBeenCalledTimes(2);
  });

  it("takes the Inbox back to its list while an entry is open", () => {
    held.inboxToList.mockReturnValue(true);
    const app = at("/inbox/entry-1");
    app.press(entry("builtin", "inbox", { to: "/inbox" }), {});
    expect(app.path()).toBe("/inbox/entry-1");
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it("opens Dashboard on the desktop, and its list of pages in the drawer", () => {
    const dashboard = entry("builtin", "dashboard", { to: "/dashboard" });
    const desktop = at("/jobs");
    desktop.press(dashboard);
    expect(desktop.path()).toBe("/dashboard");
    const drawer = at("/jobs", { drawer: true });
    drawer.press(dashboard);
    expect(drawer.path()).toBe("/jobs");
    expect(onListed).toHaveBeenCalledWith("dashboard");
  });
});

describe("lighting the clicked project while on a chat", () => {
  const harbour = entry("project", "p-harbour");
  const all = entry("builtin", "all");

  it("sets preferProject on a project or All click while on a chat, and clears it on Chats, chat, agent, or route change", () => {
    const app = at(CHAT);
    expect(app.preferProject()).toBe(false);

    app.press(harbour);
    expect(app.preferProject()).toBe(true);

    // Pressing an already-open pinned chat counts as a fresh chat press and clears the project highlight.
    app.press(entry("chat", "agent:marlow:aa:fair-1", { current: true }));
    expect(app.preferProject()).toBe(false);

    app.press(all);
    expect(app.preferProject()).toBe(true);

    app.press(entry("agent", "wren"));
    expect(app.preferProject()).toBe(false);

    app.switchTo("builtin", "all", true);
    expect(app.preferProject()).toBe(true);

    app.press(entry("builtin", "chats"));
    expect(app.preferProject()).toBe(false);
    expect(app.path()).toBe("/");
  });

  it("clears preferProject when navigating away and stays cleared if navigating back to the same chat", () => {
    const app = at(CHAT);
    app.press(harbour);
    expect(app.preferProject()).toBe(true);

    app.navigate("/dashboard");
    expect(app.preferProject()).toBe(false);

    app.navigate(CHAT);
    expect(app.preferProject()).toBe(false);
  });

  it("clears preferProject in the drawer when switching to Dashboard or Manage pages", () => {
    const app = at(CHAT, { drawer: true });
    app.press(harbour);
    expect(app.preferProject()).toBe(true);

    app.press(entry("builtin", "manage"));
    expect(app.preferProject()).toBe(false);
    expect(onListed).toHaveBeenLastCalledWith("manage");
  });

  it("does not set preferProject when clicking a project from a non-chat page", () => {
    const app = at("/inbox");
    app.press(harbour);
    expect(app.preferProject()).toBe(false);
  });
});
