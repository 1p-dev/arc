/** @vitest-environment jsdom */

// The Sidekick side panel in its agent-selected state: the header bar, the
// agent sub-bar, the sidebar's own chat list scoped to that agent, and the
// footer (private-repo/1p/plans/sidekick/sections/24-side-panel.md, "The page (site lane)").
//
// Everything the panel shows comes from the site's own parts, so those are
// what this stubs: the agents monitor, the agent usage store, the project
// scope, the session index cache, and the sidebar's chat list itself
// (SidebarRecentChats, stubbed to a few rows that report the scope the panel
// hands it). What is under test is the panel's composition and its routing,
// not a second copy of any of them.

import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { PresentationProvider } from "@/contexts/PresentationContext";

const HOUR = 3_600_000;
const now = Date.now();

const agents = [
  { id: "main", name: "Player One", isDefault: true, sessions: { count: 0 } },
  { id: "mai", name: "Mai", isDefault: false, sessions: { count: 0 }, profile: { strengths: "Main assistant" } },
  { id: "dina", name: "Dina", isDefault: false, sessions: { count: 0 } },
  {
    id: "nora",
    name: "Nora",
    isDefault: false,
    sessions: { count: 0 },
    profile: { description: "Writes the weekly note" },
  },
];

function row(key: string, label: string, updatedAt: number) {
  return {
    key,
    label,
    updatedAt,
    kind: "direct",
    agentId: "mai",
    projectId: "p1",
    isPinned: false,
    unread: false,
    unreadAgentCount: 0,
    pinLabel: null,
  };
}

const recentRows = [
  row("agent:mai:aa:r1", "Promo pages: what stays live", now - 18 * 60_000),
  row("agent:mai:aa:r2", "SEO pass: sitemap and noindex", now - 3 * HOUR),
];
const pinnedRows = [row("agent:mai:aa:p1", "Landing page copy review", now - 2 * 60_000)];


vi.mock("@/pages/Index", () => ({
  default: () => <div data-testid="compact-chat">the chat</div>,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentsMonitor: () => ({ data: { agents, defaultId: "main", mainKey: "agent:main:aa:x" }, loading: false }),
}));

vi.mock("@/hooks/useProjectLinks", () => ({
  useProjectScopedAgentsState: (all: unknown[]) => ({ agents: all, ready: true }),
}));

// The project scope the footer reads: every project by default, one project
// when a test flips it.
const projectScope = { allProjects: true };
const setAllProjects = vi.fn();
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    projects: [{ id: "p1", name: "Testing" }],
    allProjects: projectScope.allProjects,
    selectedProject: projectScope.allProjects ? null : { id: "p1", name: "Testing" },
    scopeProjectId: projectScope.allProjects ? undefined : "p1",
    lastProjectId: "p1",
    ready: true,
    setSelectedProjectId: vi.fn(),
    setAllProjects,
    pinnedProjectIds: new Set<string>(),
  }),
}));

vi.mock("@/hooks/useAgentUsage", async () => {
  const actual = await vi.importActual<typeof import("@/hooks/useAgentUsage")>("@/hooks/useAgentUsage");
  return {
    ...actual,
    useAgentUsage: () => ({
      usage: {
        nora: { count: 2, lastUsedAt: now - HOUR },
        dina: { count: 1, lastUsedAt: now - 10 * HOUR },
      },
      ready: true,
      record: vi.fn(),
    }),
  };
});

vi.mock("@/contexts/SiteSettingsContext", () => ({
  useSiteSettings: () => ({ settings: { siteName: "Player One", siteDescription: "" } }),
}));

vi.mock("@/hooks/useChatFolders", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/useChatFolders")>();
  return {
    ...actual,
    useAllProjectChatFolders: () => ({
      folders: [],
      assign: {},
      foldersHidden: false,
      folderOf: () => null,
      pinnedMode: "default",
      foldersForProject: () => [],
    }),
  };
});

vi.mock("@/components/sidebar/recent-chats/SidebarRecentChats", () => ({
  SidebarRecentChats: ({ sidekick }: { sidekick?: { agentId: string | null; activeKey: string | null; onOpen: (key: string) => void } }) => (
    <div data-testid="sidebar-list" data-agent={sidekick?.agentId ?? ""} data-active={sidekick?.activeKey ?? ""}>
      <div>Pinned</div>
      {pinnedRows.map((r) => (
        <button key={r.key} type="button" onClick={() => sidekick?.onOpen(r.key)}>{r.label}</button>
      ))}
      <div>Recent</div>
      {recentRows.map((r) => (
        <button key={r.key} type="button" onClick={() => sidekick?.onOpen(r.key)}>{r.label}</button>
      ))}
    </div>
  ),
}));

vi.mock("@/gateway/sessionIndexReadCache", () => ({
  useSessionIndexEntry: (key: string | null) => {
    const row = [...pinnedRows, ...recentRows].find((r) => r.key === key);
    return row ? { title: row.label, pinLabel: null } : null;
  },
}));

vi.mock("@/components/assistant-ui/thread/ChatHeaderControls", () => ({
  ChatHeaderControls: ({ sessionKey, flat }: { sessionKey: string; flat?: boolean }) => (
    <div data-testid="chat-controls" data-flat={flat ? "" : undefined}>{sessionKey}</div>
  ),
}));

const { default: SidekickPanel } = await import("@/pages/SidekickPanel");

const PANEL_QUERY = "?presentation=sidebar&surface=sidekick-desktop&os=Windows&osVersion=11";

function Url() {
  const location = useLocation();
  return <pre data-testid="url">{`${location.pathname}${location.search}`}</pre>;
}

function renderPanel(entry: string) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <TooltipProvider>
        <PresentationProvider>
          <Url />
          <Routes>
            <Route path="/sidekick/*" element={<SidekickPanel />} />
          </Routes>
        </PresentationProvider>
      </TooltipProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  projectScope.allProjects = true;
  setAllProjects.mockClear();
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("the side panel, agent selected", () => {
  it("keeps the chosen agent out of the header's shortcuts and puts it in the bar below", () => {
    const { queryByRole, getByRole, container } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    // No face for the open agent in the header: the row is the others.
    const faces = container.querySelector("[aria-label='Recent agents']") as HTMLElement;
    expect(within(faces).queryByRole("button", { name: /^Mai$/ })).toBeNull();
    expect(getByRole("button", { name: /^Player One$/ })).toBeTruthy();
    expect(getByRole("button", { name: /^Nora$/ })).toBeTruthy();
    expect(getByRole("button", { name: /^Dina$/ })).toBeTruthy();
    // The open agent is named in the bar below, with the picker's chevron.
    expect(container.textContent).toContain("Mai");
    expect(queryByRole("button", { name: "Choose an agent" })).not.toBeNull();
  });

  it("shows the agent sub-bar, then the sidebar's own list scoped to that agent", () => {
    const { getByText, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    expect(getByText("Main assistant")).toBeTruthy();
    // The list is the sidebar's (SidebarRecentChats), told which agent the
    // header has open and that nothing is open yet.
    const list = getByTestId("sidebar-list");
    expect(getByTestId("sidekick-chat-list").contains(list)).toBe(true);
    expect(list.getAttribute("data-agent")).toBe("mai");
    expect(list.getAttribute("data-active")).toBe("");
    const text = list.textContent ?? "";
    expect(text.indexOf("Pinned")).toBeLessThan(text.indexOf("Recent"));
  });

  it("has the project selector and New chat in the footer, and no chat open", () => {
    const { getByRole, queryByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    expect(getByRole("button", { name: "Project: All projects" })).toBeTruthy();
    const footer = getByRole("contentinfo");
    expect(within(footer).getByRole("button", { name: /New chat/ })).toBeTruthy();
    expect(queryByTestId("compact-chat")).toBeNull();
  });

  it("opens a chat on the panel's own route, keeping the presentation", () => {
    const { getByText, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    fireEvent.click(getByText("Promo pages: what stays live"));
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai/r1${PANEL_QUERY}`);
    // And the chat below the sub-bar is the site's compact chat, not a fork.
    expect(getByTestId("compact-chat")).toBeTruthy();
  });

  it("starts a new chat with the selected agent, on the panel, once a project is the scope", () => {
    projectScope.allProjects = false;
    const { getByRole, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    expect(getByRole("button", { name: "Project: Testing" })).toBeTruthy();
    const footer = getByRole("contentinfo");
    const newChat = within(footer).getByRole("button", { name: /New chat/ });
    expect(newChat.hasAttribute("disabled")).toBe(false);
    fireEvent.click(newChat);
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai/new${PANEL_QUERY}`);
  });

  it("moves to the scope's first agent when the route names one the scope does not have", () => {
    // The agents are the project's; a scope change can drop the route's agent
    // out, and the list would otherwise wait for it for ever, blank.
    const { getByTestId } = renderPanel(`/sidekick/ghost${PANEL_QUERY}`);
    const url = getByTestId("url").textContent ?? "";
    expect(url.startsWith("/sidekick/ghost")).toBe(false);
    expect(url).toMatch(/^\/sidekick\/(main|mai|dina|nora)\?/);
    expect(getByTestId("sidebar-list").getAttribute("data-agent")).not.toBe("ghost");
  });

  it("puts All projects back when a blank chat opened under it is left", () => {
    // Every project was the scope; the blank chat page opens (the shared
    // scope would have moved to the last project by now) and Back returns.
    const { getByRole, getByTestId } = renderPanel(`/sidekick/mai/new${PANEL_QUERY}`);
    expect(setAllProjects).not.toHaveBeenCalled();
    fireEvent.click(getByRole("button", { name: "Back to chats" }));
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai${PANEL_QUERY}`);
    expect(setAllProjects).toHaveBeenCalledWith(true);
  });

  it("leaves the scope alone when the blank chat was opened under one project", () => {
    projectScope.allProjects = false;
    const { getByRole } = renderPanel(`/sidekick/mai/new${PANEL_QUERY}`);
    fireEvent.click(getByRole("button", { name: "Back to chats" }));
    expect(setAllProjects).not.toHaveBeenCalled();
  });

  it("greys New chat out under All projects, since a new chat belongs to one", () => {
    const { getByRole, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const footer = getByRole("contentinfo");
    const newChat = within(footer).getByRole("button", { name: /New chat/ });
    expect(newChat.hasAttribute("disabled")).toBe(true);
    fireEvent.click(newChat);
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai${PANEL_QUERY}`);
  });

  it("starts a new chat with the open agent from the mark in the header, once a project is the scope", () => {
    projectScope.allProjects = false;
    const { getByRole, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const bar = getByRole("banner");
    fireEvent.click(within(bar).getByRole("button", { name: "New chat" }));
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai/new${PANEL_QUERY}`);
  });

  it("has the mark say why under All projects, looking no different, rather than starting one", async () => {
    const { getByRole, getByTestId, findByText } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const bar = getByRole("banner");
    const mark = within(bar).getByRole("button", { name: "New chat" });
    expect(mark.hasAttribute("disabled")).toBe(false);
    fireEvent.click(mark);
    expect(await findByText("Choose a project first: a new chat belongs to one.")).toBeTruthy();
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai${PANEL_QUERY}`);
  });

  it("switches agent through the faces without leaving the panel", () => {
    const { getByRole, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    fireEvent.click(getByRole("button", { name: /^Nora$/ }));
    expect(getByTestId("url").textContent).toBe(`/sidekick/nora${PANEL_QUERY}`);
  });

  it("names the open chat in the bar above it and carries the site's chat controls there", () => {
    const { getByText, getByTestId, queryByTestId, container } = renderPanel(`/sidekick/mai/r1${PANEL_QUERY}`);
    // The list is off screen with a chat open; the bar names the chat from
    // the session index, and holds the info and menu controls flat, whose
    // menu holds the pin (operator, 2026-09-13: "no need for the pin, because
    // the dropdown has it"). Nothing floats over the transcript.
    expect(queryByTestId("sidebar-list")).toBeNull();
    expect(getByTestId("compact-chat")).toBeTruthy();
    expect(getByText("Promo pages: what stays live")).toBeTruthy();
    const controls = getByTestId("chat-controls");
    expect(controls.textContent).toBe("agent:mai:aa:r1");
    expect(controls.getAttribute("data-flat")).toBe("");
    expect(container.querySelector("[data-sidekick-chat] [data-testid='chat-controls']")).toBeNull();
    expect(container.querySelector("button[aria-label='Pin this chat']")).toBeNull();
  });

  it("opens the ordinary URL of the current chat in a new window", () => {
    const open = vi.fn();
    vi.stubGlobal("open", open);
    const { getByRole } = renderPanel(`/sidekick/mai/r1${PANEL_QUERY}`);
    fireEvent.click(getByRole("button", { name: "Open in browser" }));
    // No presentation flag: the companion hands this to the default browser.
    expect(open).toHaveBeenCalledWith(
      `${window.location.origin}/chat/agent/mai/aa/r1`,
      "_blank",
    );
    vi.unstubAllGlobals();
  });

  it("remembers the agent and the chat per surface, so reopening lands back on it", () => {
    const { unmount } = renderPanel(`/sidekick/mai/r1${PANEL_QUERY}`);
    expect(JSON.parse(localStorage.getItem("aa:sidekickPanel:sidekick-desktop") ?? "{}")).toMatchObject({
      agentId: "mai",
      sessionKey: "agent:mai:aa:r1",
    });
    unmount();
    const { getByTestId } = renderPanel(`/sidekick${PANEL_QUERY}`);
    expect(getByTestId("url").textContent).toBe(`/sidekick/mai/r1${PANEL_QUERY}`);
  });

  it("wears the host's face by default and goes back to the site's on the toggle", () => {
    const { getByRole, container } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const panel = container.querySelector("[data-presentation='sidebar']") as HTMLElement;
    expect(panel.style.fontFamily).toContain("Segoe UI");
    fireEvent.click(getByRole("button", { name: "Use the Player One font" }));
    expect(panel.style.fontFamily).toContain("Inter");
    expect(JSON.parse(localStorage.getItem("aa:sidekickPanel:sidekick-desktop") ?? "{}").font).toBe("inter");
  });
});

// The panel hides itself when the person clicks away, and the pin says "stay".
// The window is the shell's, so the page mirrors the state into its own URL
// fragment -- the one channel both shells already watch (SIDEBAR.md).
describe("the side panel's pin", () => {
  it("writes `#pinned` into the page URL and takes it back out", () => {
    const { getByLabelText } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const pin = getByLabelText("Keep the panel open");
    expect(pin.getAttribute("aria-pressed")).toBe("false");
    expect(window.location.hash).toBe("");

    fireEvent.click(pin);
    expect(window.location.hash).toBe("#pinned");
    const pinned = getByLabelText("Let the panel close");
    expect(pinned.getAttribute("aria-pressed")).toBe("true");

    fireEvent.click(pinned);
    expect(window.location.hash).toBe("");
    expect(getByLabelText("Keep the panel open")).toBeTruthy();
  });

  it("is remembered per surface, so reopening the panel comes back pinned", () => {
    const first = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    fireEvent.click(first.getByLabelText("Keep the panel open"));
    cleanup();
    window.history.replaceState(null, "", "/");

    const again = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    expect(again.getByLabelText("Let the panel close").getAttribute("aria-pressed")).toBe("true");
    expect(window.location.hash).toBe("#pinned");
  });

  it("is not offered outside the side panel presentation", () => {
    // A bare `/sidekick` visit in an ordinary browser has no shell to honour it.
    const { queryByLabelText } = renderPanel("/sidekick/mai");
    expect(queryByLabelText("Keep the panel open")).toBeNull();
    expect(queryByLabelText("Let the panel close")).toBeNull();
  });
});

// Inside the Sidekick extension the panel is a frame in the browser's own side
// panel. No shell owns a window there: the extension cannot read `#close` from
// a frame of another origin, so the close is a message to the parent, and the
// pin is left out because a browser's side panel never closes by itself.
describe("the side panel inside the Sidekick extension", () => {
  const FRAMED_QUERY = "?presentation=sidebar&surface=sidekick-browser";
  let sent: Array<{ message: unknown; targetOrigin: string }>;

  beforeEach(() => {
    sent = [];
    const host = { postMessage: (message: unknown, targetOrigin: string) => sent.push({ message, targetOrigin }) };
    Object.defineProperty(window, "parent", { value: host, configurable: true });
  });

  afterEach(() => {
    Object.defineProperty(window, "parent", { value: window, configurable: true });
  });

  it("asks the extension to close the side panel, and leaves the address alone", () => {
    const { getByLabelText } = renderPanel(`/sidekick/mai${FRAMED_QUERY}`);
    fireEvent.click(getByLabelText("Close the panel"));
    expect(sent).toContainEqual({ message: { type: "sidekick:close-panel" }, targetOrigin: "*" });
    expect(window.location.hash).toBe("");
  });

  it("offers no pin", () => {
    const { queryByLabelText } = renderPanel(`/sidekick/mai${FRAMED_QUERY}`);
    expect(queryByLabelText("Keep the panel open")).toBeNull();
    expect(queryByLabelText("Let the panel close")).toBeNull();
  });
});

// The panel's chat reads at the desktop's own size, not the web app's 16 px
// (SIDEBAR.md, "Fonts"). The scale itself is CSS scoped to
// `[data-presentation="sidebar"] [data-sidekick-chat]` (ui/src/index.css); what
// the page owns, and what this covers, is where that scope is marked -- on the
// conversation, never on the header, the chat list or the footer, which are
// already at the right size.
describe("the side panel's type scale", () => {
  it("scopes the chat's own size to the conversation", () => {
    const { container } = renderPanel(`/sidekick/mai/r1${PANEL_QUERY}`);
    const panel = container.querySelector("[data-presentation='sidebar']");
    expect(panel).toBeTruthy();
    const scoped = container.querySelector("[data-sidekick-chat]");
    expect(scoped).toBeTruthy();
    // The conversation, and only it: the chrome around it sits outside.
    expect(scoped?.querySelector("[data-testid='compact-chat']")).toBeTruthy();
    expect(scoped?.querySelector("[data-testid='sidekick-chat-list']")).toBeNull();
  });

  it("leaves the chat list alone", () => {
    const { container, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    expect(getByTestId("sidekick-chat-list")).toBeTruthy();
    expect(container.querySelector("[data-sidekick-chat]")).toBeNull();
  });

  it("holds for the panel's page in an ordinary browser too", () => {
    // `/sidekick` with no presentation flag is the same page with no shell around
    // it, so it keeps the same scale rather than reverting to the web app's.
    const { container } = renderPanel("/sidekick/mai/r1");
    expect(container.querySelector("[data-presentation='sidebar']")).toBeTruthy();
    expect(container.querySelector("[data-sidekick-chat]")).toBeTruthy();
  });
});

// The page cannot start a window drag, so the header says which part of the
// page the shell should treat as the title bar (SIDEBAR.md, "Moving it to
// another display"). The `app-region` and the move cursor are CSS
// (ui/src/index.css); what the page owns is the marking.
describe("the side panel's header as the window's title bar", () => {
  it("marks the bar draggable and every control in it not", () => {
    const { container } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const bar = container.querySelector("header[data-sidekick-drag]");
    expect(bar).toBeTruthy();

    // The mark is a button now (a new chat), so it is out of the drag region
    // like every other control; the gaps between the controls stay in it.
    const mark = bar?.querySelector('button[aria-label="New chat"]');
    expect(mark).toBeTruthy();
    expect(mark?.querySelector("svg")).toBeTruthy();

    // Everything clickable: the mark, the agent faces, the "+", the font
    // toggle, the pin, Open in browser and Close. A face that started a window
    // move instead of switching agent is exactly what this guards.
    const controls = [...(bar?.querySelectorAll("button") ?? [])];
    // The mark, three faces, the "+", the font toggle, the pin, "Open in
    // browser" and "Close the panel".
    expect(controls.length).toBe(9);
    expect(bar?.querySelector('button[aria-label="Close the panel"]')).not.toBeNull();
    for (const control of controls) {
      expect(control.hasAttribute("data-sidekick-no-drag")).toBe(true);
    }
  });

  it("leaves an ordinary browser visit alone, where there is no window to move", () => {
    const { container } = renderPanel("/sidekick/mai");
    expect(container.querySelector("[data-sidekick-drag]")).toBeNull();
    expect(container.querySelector("header")).toBeTruthy();
  });
});

// The header's agents are faces and nothing else since 2026-09-13, the site's
// chat-input treatment brought to the panel (operator: "avatars are listed as
// just icons, and there's a + for more of them - and when you float over the
// avatar it shows a popup of details, can we do that for our panel too? ...
// trying to put the names is too much"). The name lives in the popup, which is
// what buys the bar room for five agents instead of three.
describe("the side panel's header agents", () => {
  it("shows faces with no names on the bar at all", () => {
    const { container } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const bar = container.querySelector("header") as HTMLElement;
    const faces = within(bar).getByRole("group", { name: "Recent agents" });
    // One face per recent agent, each named by its avatar rather than by text.
    // The open agent (Mai) is not among them: it sits in the bar below.
    expect(within(faces).getAllByRole("img").map((img) => img.getAttribute("alt"))).toEqual([
      "Player One",
      "Nora",
      "Dina",
    ]);
    // Nothing in the bar is spelled out: no agent name, no description.
    expect(bar.textContent).toBe("");
  });

  it("opens the details popup on hover, with the name and what the agent does", async () => {
    const { getByRole, getAllByText } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    expect(() => getAllByText("Writes the weekly note")).toThrow();
    fireEvent.pointerMove(getByRole("button", { name: /^Nora$/ }), { pointerType: "mouse" });
    await waitFor(() => {
      expect(getAllByText("Writes the weekly note").length).toBeGreaterThan(0);
    });
    // The name is in the popup, beside the line the rest of the site reads.
    expect(getAllByText("Nora").length).toBeGreaterThan(0);
    // The house nub, and it opens below the bar so the panel's top edge and
    // its 320 px width cannot cut it in half.
    const popup = document.querySelector("[data-radix-popper-content-wrapper] [data-side]");
    expect(popup?.getAttribute("data-side")).toBe("bottom");
    expect(document.querySelector('svg[viewBox="0 -2 20 12"]')).not.toBeNull();
  });

  it("opens the same popup for the keyboard, not only the pointer", async () => {
    const { getByRole, getAllByText } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    fireEvent.focus(getByRole("button", { name: /^Nora$/ }));
    await waitFor(() => {
      expect(getAllByText("Writes the weekly note").length).toBeGreaterThan(0);
    });
  });

  it("opens the site's agent picker from the '+', and picking switches the panel", () => {
    const { getByRole, getByLabelText, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    fireEvent.click(getByRole("button", { name: "All agents" }));
    // The site's own picker: a flush search box over avatar + name + line rows.
    const picker = getByLabelText("Search agents").closest(
      "[data-radix-popper-content-wrapper]",
    ) as HTMLElement;
    expect(picker).toBeTruthy();
    fireEvent.click(within(picker).getByRole("button", { name: /Dina/ }));
    expect(getByTestId("url").textContent).toBe(`/sidekick/dina${PANEL_QUERY}`);
  });

  it("hangs the picker off the open agent's avatar in the bar below, with a chevron", () => {
    const { getByRole, getByLabelText, getByTestId } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    fireEvent.click(getByRole("button", { name: "Choose an agent" }));
    const picker = getByLabelText("Search agents").closest(
      "[data-radix-popper-content-wrapper]",
    ) as HTMLElement;
    fireEvent.click(within(picker).getByRole("button", { name: /Nora/ }));
    expect(getByTestId("url").textContent).toBe(`/sidekick/nora${PANEL_QUERY}`);
  });

  it("keeps every face and the '+' out of the window's drag region", () => {
    const { container } = renderPanel(`/sidekick/mai${PANEL_QUERY}`);
    const faces = container.querySelector("[aria-label='Recent agents']") as HTMLElement;
    const controls = [...faces.querySelectorAll("button")];
    // The three other agents plus the "+".
    expect(controls.length).toBe(4);
    for (const control of controls) {
      expect(control.hasAttribute("data-sidekick-no-drag")).toBe(true);
    }
  });
});
