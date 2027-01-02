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
const onShowChats = vi.fn();
const onNavigate = vi.fn();

function entry(kind: AppRailEntryKind, ref: string, over: Partial<AppRailEntry> = {}): AppRailEntry {
  return { kind, ref, name: ref, look: { kind: "picture", source: { kind: "letters" }, seed: ref, fallbackIcon: () => null } as never, current: false, here: false, ...over };
}

function at(path: string, { drawer = false, agent = null as string | null } = {}) {
  const wrapper = ({ children }: { children: ReactNode }) => <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>;
  const view = renderHook(
    () => ({
      rail: useRailPress({ presentation: drawer ? "drawer" : "desktop", scopedAgentId: agent, onShowChats, onNavigate }),
      path: useLocation().pathname,
      navigate: useNavigate(),
    }),
    { wrapper },
  );
  return {
    switchTo: (kind: AppRailEntryKind, ref: string, here = false) => act(() => view.result.current.rail.switchProject({ kind, ref, here })),
    press: (target: AppRailEntry, event?: object) => act(() => view.result.current.rail.press(target, event as never)),
    navigate: (to: string) => act(() => view.result.current.navigate(to)),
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
    expect(onShowChats).toHaveBeenCalledOnce();
    expect(app.path()).toBe("/dashboard");
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe("a press on a project or All", () => {
  const harbour = entry("project", "p-harbour");
  const all = entry("builtin", "all");

  it.each([CHAT, "/jobs", "/jobs/job-1", "/agents/wren", "/new-chat", "/dashboard"])(
    "opens that project's chats screen on desktop from %s",
    (from) => {
      const app = at(from);
      app.press(harbour);
      expect(held.project.setSelectedProjectId).toHaveBeenCalledWith("p-harbour");
      expect(held.session.resetChat).toHaveBeenCalledWith(undefined);
      expect(app.path()).toBe("/");
      expect(onNavigate).toHaveBeenCalledOnce();
    },
  );

  it("opens the scoped agent's chats screen when pressing a pinned project", () => {
    const app = at(CHAT, { agent: "wren" });
    app.press(harbour);
    expect(held.project.setSelectedProjectId).toHaveBeenCalledWith("p-harbour");
    expect(held.session.resetChat).toHaveBeenCalledWith("wren");
    expect(app.path()).toBe("/chat/wren");
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it("keeps a blank chat in place when pressing a concrete project on /", () => {
    const app = at("/");
    app.press(harbour);
    expect(held.project.setSelectedProjectId).toHaveBeenCalledWith("p-harbour");
    expect(held.session.resetChat).not.toHaveBeenCalled();
    expect(app.path()).toBe("/");
    expect(onNavigate).toHaveBeenCalledOnce();
  });

  it.each([[CHAT, CHAT], ["/dashboard", "/dashboard"], ["/jobs", "/jobs"], ["/", "/new-chat"], ["/chat/wren", "/new-chat"], ["/jobs/job-1", "/dashboard"]])(
    "chooses All projects from %s and stands on %s",
    (from, to) => {
      const app = at(from);
      app.press(all);
      expect(held.project.setAllProjects).toHaveBeenCalledWith(true);
      expect(app.path()).toBe(to);
      expect(onNavigate).toHaveBeenCalledTimes(from === to ? 0 : 1);
    },
  );

  it("from the Projects panel opens the picked project's chats screen, while All stays", () => {
    const app = at("/dashboard");
    app.switchTo("project", "p-kiln");
    expect(held.project.setSelectedProjectId).toHaveBeenCalledWith("p-kiln");
    expect(app.path()).toBe("/");

    const onChat = at(CHAT);
    onChat.switchTo("builtin", "all");
    expect(held.project.setAllProjects).toHaveBeenCalledWith(true);
    expect(onChat.path()).toBe(CHAT);
  });

  it("keeps the phone drawer's behaviour unchanged (stays on route and shows chats in drawer)", () => {
    writeSidebarProjectScope("all");
    const app = at("/jobs/job-1", { drawer: true });
    app.press({ ...harbour, here: true });
    expect(readSidebarProjectScope()).toBe("project");
    expect(held.project.setSelectedProjectId).not.toHaveBeenCalled();
    expect(app.path()).toBe("/jobs/job-1");
    expect(onShowChats).toHaveBeenCalledOnce();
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

  it("opens Dashboard directly on both desktop and phone drawer", () => {
    const dashboard = entry("builtin", "dashboard", { to: "/dashboard" });
    const desktop = at("/jobs");
    desktop.press(dashboard);
    expect(desktop.path()).toBe("/dashboard");
    expect(onNavigate).toHaveBeenCalledTimes(1);
    const drawer = at("/jobs", { drawer: true });
    drawer.press(dashboard);
    expect(drawer.path()).toBe("/dashboard");
    expect(onNavigate).toHaveBeenCalledTimes(2);
    expect(onShowChats).not.toHaveBeenCalled();
  });
});
