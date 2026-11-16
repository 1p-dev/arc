/** @vitest-environment jsdom */

/**
 * The sidebar's chat search (Frank, 2026-11-15): "a small search bar for chats in the sidebar, that also dedupes ofc -
 * and works like the search (no second links/related/sub links though) - it should do what agents does and take the
 * sidebar when anything is typed in it, blank it immediately and show results ... when the input is empty the panel
 * for search ... is gone.. debounce too ofc", "search links to the agents selector, either all or one agent", "the
 * user sticky bar at the bottom also goes during search" and "we'll show max 15 results".
 *
 * The swap is read at every commit through a Profiler, as the project picker's is (shell-sidebar.test.tsx): no
 * commit, and so no frame, may have the results and the list both drawn, or both gone, or the card out of step.
 */
import { Profiler, useRef, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchHit } from "@/gateway/jobsApi";
import { withHiddenKickoff } from "@/lib/hiddenKickoff";

const gateway = vi.hoisted(() => ({
  status: "connected",
  hits: [] as unknown[],
  request: vi.fn(),
  onStatus: vi.fn(() => () => undefined),
  on: vi.fn(() => () => undefined),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

import { SEARCH_QUERY_SETTLE_MS } from "@/components/shell/useShellSearch";
import { SidebarChatSearch } from "@/components/sidebar/chat-search/SidebarChatSearch";
import { SIDEBAR_CHAT_SEARCH_LABEL } from "@/components/sidebar/chat-search/SidebarChatSearchField";
import { chatRowClassName } from "@/components/sidebar/recent-chats/ChatRow";
import {
  SIDEBAR_SEARCH_MAX_CHATS,
  sidebarChatSearchFilter,
  sidebarChatSearchRows,
} from "@/components/sidebar/chat-search/chat-search-results";

function hit(over: Partial<SearchHit> & { id: string; type: string }): SearchHit {
  return { source_id: over.id, title: "", body: "", ...over };
}
function message(id: string, sessionKey: string, title: string, body: string): SearchHit {
  return hit({ id, type: "session_message", session_key: sessionKey, session_title: title, body, _formatted: { body } });
}

beforeEach(() => {
  gateway.hits = [];
  gateway.request.mockReset();
  gateway.request.mockImplementation(async (method: string) => ({
    ok: true,
    payload: method === "search.query" ? { hits: gateway.hits, query: "", processingTimeMs: 1 } : {},
  }));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function searchCalls(): Array<Record<string, unknown>> {
  return gateway.request.mock.calls
    .filter(([method]) => method === "search.query")
    .map(([, params]) => params as Record<string, unknown>);
}

/** The sidebar around the search, as SidebarRecentChats and Sidebar wire it: the list below, the card at the foot. */
function Column({
  agentId = null,
  projectId,
  pickingAgent = false,
  onOpen = vi.fn(),
}: {
  agentId?: string | null;
  /** Undefined is All projects. */
  projectId?: string;
  pickingAgent?: boolean;
  onOpen?: (key: string, target: HTMLElement) => void;
}) {
  const [cardHidden, setCardHidden] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <MemoryRouter initialEntries={["/chat/main"]}>
    <Where />
    <div data-testid="scroller" ref={scrollRef}>
      <SidebarChatSearch
        enabled
        pickingAgent={pickingAgent}
        onOpenChange={setCardHidden}
        scope={{ agentId, projectId }}
        scopeReady
        activeKey="agent:main:chat-2"
        onOpen={onOpen}
        scrollRef={scrollRef}
        afterMenu={false}
        rowPicker={<button type="button" aria-label="Switch agent (current: All agents)">All agents</button>}
        rowEnd={<button type="button" aria-label="Filter chats (Lead)">≡</button>}
      >
        <div data-testid="list">{pickingAgent ? "agent list" : "Folders, Pinned, Recent"}</div>
      </SidebarChatSearch>
      <div data-testid="card" className={cardHidden ? "hidden" : "contents"}>Ada Example</div>
    </div>
    </MemoryRouter>
  );
}

function Where() {
  const location = useLocation();
  return <output data-testid="where">{location.pathname}{location.search}</output>;
}

const field = () => screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL });
const listHidden = () => screen.getByTestId("list").closest("[data-sidebar-chat-search-below]")!.classList.contains("hidden");
/** The pause after the last key, the search sent on the settled query, and its answer taken. */
const settle = async () => {
  await act(async () => { vi.advanceTimersByTime(SEARCH_QUERY_SETTLE_MS); });
  await act(async () => { vi.advanceTimersByTime(1); });
  await act(async () => { await Promise.resolve(); });
};

/** Answers to search.query held until the test releases them, by query. */
function holdSearches() {
  const held = new Map<string, (hits: SearchHit[]) => void>();
  gateway.request.mockImplementation((method: string, params?: { q?: string }) => {
    if (method !== "search.query") return Promise.resolve({ ok: true, payload: {} });
    return new Promise((resolve) => {
      held.set(String(params?.q ?? ""), (hits) => resolve({ ok: true, payload: { hits, query: params?.q, processingTimeMs: 1 } }));
    });
  });
  return {
    release: async (q: string, hits: SearchHit[]) => {
      await act(async () => {
        held.get(q)!(hits);
        await Promise.resolve();
      });
    },
  };
}
const rowTitles = () => [...document.querySelectorAll("[data-sidebar-chat-search-row] button")].map((button) => button.textContent);

describe("the sidebar's chat search results", () => {
  it("are one row per chat in the search's order, case and repeats folded, at most fifteen", () => {
    const hits: SearchHit[] = [
      message("m1", "agent:main:chat-2", "Pottery studio timetable", "the <mark>studio</mark> opens at nine"),
      message("m2", "agent:main:chat-3", "Trip to Lisbon", "a <mark>studio</mark> flat near the river"),
      message("m3", "agent:main:chat-2", "Pottery studio timetable", "the <mark>studio</mark> closes at six"),
      hit({ id: "s2", type: "session", source_id: "agent:main:chat-2", title: "Pottery <mark>studio</mark> timetable" }),
      message("m4", "AGENT:MAIN:CHAT-3", "Trip to Lisbon", "another <mark>studio</mark>"),
      hit({ id: "j1", type: "job", title: "Studio job" }),
    ];
    const rows = sidebarChatSearchRows(hits);
    expect(rows.map((row) => row.sessionKey)).toEqual(["agent:main:chat-2", "agent:main:chat-3"]);
    // The title alone, without the index's highlight (Frank, 2026-11-16: "title only").
    expect(rows[0]).toEqual({ sessionKey: "agent:main:chat-2", title: "Pottery studio timetable" });

    const many = Array.from({ length: 40 }, (_, index) => [
      message(`a${index}`, `agent:main:chat-${index}`, `Chat ${index}`, "<mark>x</mark>"),
      message(`b${index}`, `agent:main:chat-${index}`, `Chat ${index}`, "<mark>x</mark> again"),
    ]).flat();
    const capped = sidebarChatSearchRows(many);
    expect(capped).toHaveLength(SIDEBAR_SEARCH_MAX_CHATS);
    expect(SIDEBAR_SEARCH_MAX_CHATS).toBe(15);
    expect(new Set(capped.map((row) => row.sessionKey)).size).toBe(15);
    expect(capped.map((row) => row.title)).toEqual(Array.from({ length: 15 }, (_, index) => `Chat ${index}`));
  });

  it("drop the turns nobody sees, and keep the index's highlight out of the title", () => {
    const kickoff = (id: string, key: string) =>
      hit({ id, type: "session_message", session_key: key, session_title: "Setup", body: withHiddenKickoff("set up"), _formatted: { body: `${withHiddenKickoff("<mark>set up</mark>")}` } });
    // A chat whose only hit is a turn the chat never shows is no result; one with another hit keeps that one.
    const rows = sidebarChatSearchRows([
      kickoff("k1", "agent:main:only-hidden"),
      kickoff("k2", "agent:main:both"),
      message("m1", "agent:main:both", "Setup", "we <mark>set up</mark> the printer"),
    ]);
    expect(rows.map((row) => row.sessionKey)).toEqual(["agent:main:both"]);
    const titled = sidebarChatSearchRows([
      hit({ id: "s", type: "session", source_id: "agent:main:x", session_title: "<b>Notes</b> on <mark>setup</mark>", title: "" }),
    ]);
    // Only the index's own `<mark>` tags go; the chat's own words, `<b>` included, are drawn as text.
    expect(titled[0].title).toBe("<b>Notes</b> on setup");
  });

  it("ask for chats only, narrowed to the one agent the agent row shows, or to none under All agents", () => {
    expect(sidebarChatSearchFilter(null)).toBe(`(type = "session" OR type = "session_message" OR type = "compaction_report")`);
    expect(sidebarChatSearchFilter("scout")).toBe(
      `(type = "session" OR type = "session_message" OR type = "compaction_report") AND (agent_id = "scout")`,
    );
  });
});

describe("the sidebar's chat search", () => {
  it("takes the list's place and the card's in the render that types the first key, and gives both back when emptied", async () => {
    vi.useFakeTimers();
    const commits: string[] = [];
    const onCommit = () => {
      const panel = document.querySelector("[data-sidebar-chat-search-results]") ? "results" : "no results";
      const list = listHidden() ? "list hidden" : "list drawn";
      const card = screen.getByTestId("card").classList.contains("hidden") ? "card hidden" : "card drawn";
      commits.push(`${panel}, ${list}, ${card}`);
    };
    render(
      <Profiler id="sidebar" onRender={onCommit}>
        <Column />
      </Profiler>,
    );
    expect(commits.at(-1)).toBe("no results, list drawn, card drawn");

    fireEvent.change(field(), { target: { value: "s" } });
    expect(commits.at(-1)).toBe("results, list hidden, card hidden");

    // Deleting the last character gives everything back, in one render.
    fireEvent.change(field(), { target: { value: "" } });
    expect(commits.at(-1)).toBe("no results, list drawn, card drawn");

    // The ×.
    fireEvent.change(field(), { target: { value: "studio" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(commits.at(-1)).toBe("no results, list drawn, card drawn");
    expect(field()).toHaveValue("");

    // Escape.
    fireEvent.change(field(), { target: { value: "studio" } });
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(commits.at(-1)).toBe("no results, list drawn, card drawn");
    expect(field()).toHaveValue("");

    for (const commit of commits) {
      expect(["no results, list drawn, card drawn", "results, list hidden, card hidden"], commit).toContain(commit);
    }
  });

  it("fires one search for a quick run of keys, with the whole word, a pause after the last", async () => {
    vi.useFakeTimers();
    render(<Column />);
    for (const typed of ["l", "li", "lis", "lisb", "lisbo", "lisbon"]) {
      fireEvent.change(field(), { target: { value: typed } });
      await act(async () => { vi.advanceTimersByTime(60); });
    }
    expect(searchCalls()).toEqual([]);
    await settle();
    expect(searchCalls().map((params) => params.q)).toEqual(["lisbon"]);
  });

  it("follows the agent row and the project row: one agent narrows it, All agents does not, and a pick re-asks", async () => {
    vi.useFakeTimers();
    const { rerender } = render(<Column agentId="scout" projectId="project-1" />);
    fireEvent.change(field(), { target: { value: "notes" } });
    await settle();
    expect(searchCalls().at(-1)).toMatchObject({
      q: "notes",
      projectId: "project-1",
      filter: sidebarChatSearchFilter("scout"),
      limit: 80,
    });

    rerender(<Column agentId={null} projectId="project-1" />);
    await settle();
    expect(searchCalls().at(-1)).toMatchObject({ q: "notes", projectId: "project-1", filter: sidebarChatSearchFilter(null) });

    // All projects sends no project, as the list's own read does.
    rerender(<Column agentId={null} projectId={undefined} />);
    await settle();
    expect(searchCalls().at(-1)).toMatchObject({ q: "notes", filter: sidebarChatSearchFilter(null) });
    expect(searchCalls().at(-1)?.projectId).toBeUndefined();
  });

  it("draws one row per chat, at most fifteen, and opens a chat without leaving the search", async () => {
    vi.useFakeTimers();
    gateway.hits = Array.from({ length: 20 }, (_, index) => [
      message(`a${index}`, `agent:main:chat-${index}`, `Chat ${index}`, "the <mark>plan</mark>"),
      message(`b${index}`, `agent:main:chat-${index}`, `Chat ${index}`, "the <mark>plan</mark> again"),
    ]).flat();
    const onOpen = vi.fn();
    render(<Column onOpen={onOpen} />);
    fireEvent.change(field(), { target: { value: "plan" } });
    await settle();
    const rows = [...document.querySelectorAll<HTMLElement>("[data-sidebar-chat-search-row]")];
    expect(rows).toHaveLength(15);
    const buttons = rows.map((row) => row.querySelector("button")!);
    expect(buttons.map((button) => button.textContent)).toEqual(Array.from({ length: 15 }, (_, index) => `Chat ${index}`));
    // No "more from this chat", no sub-rows, no second line: one button per chat, its title and nothing else.
    const results = document.querySelector<HTMLElement>("[data-sidebar-chat-search-results]")!;
    expect(results.querySelectorAll("button")).toHaveLength(15);
    // Drawn as the list draws a chat: the chat row's own classes, and the open chat's row as the list's open row.
    expect(rows[0].className).toBe(chatRowClassName({ selectionMode: false, selectionDisabled: false, isSelected: false, isActive: false, isParent: false, isDragged: false }));
    expect(rows[2].className).toBe(chatRowClassName({ selectionMode: false, selectionDisabled: false, isSelected: false, isActive: true, isParent: false, isDragged: false }));
    expect(rows[2]).toHaveAttribute("data-sidebar-navigation-row");
    expect(buttons[2]).toHaveAttribute("aria-current", "page");

    fireEvent.click(buttons[4]);
    expect(onOpen).toHaveBeenCalledWith("agent:main:chat-4", buttons[4]);
    expect(field()).toHaveValue("plan");
    expect(document.querySelector("[data-sidebar-chat-search-results]")).not.toBeNull();
  });

  it("says No results when nothing matches, and nothing at all while a quick search is still out", async () => {
    vi.useFakeTimers();
    render(<Column />);
    fireEvent.change(field(), { target: { value: "zebra" } });
    expect(screen.queryByText("Searching…")).toBeNull();
    await settle();
    expect(screen.queryByText("Searching…")).toBeNull();
    expect(screen.getAllByText("No results").length).toBeGreaterThan(0);
  });

  it("keeps the last rows through a new search and swaps straight to a fast answer, with no blank and no status", async () => {
    // Frank, 2026-11-16: "the blank should wait 300ms also".
    vi.useFakeTimers();
    const searches = holdSearches();
    render(<Column />);
    fireEvent.change(field(), { target: { value: "plan" } });
    await settle();
    await searches.release("plan", [message("a", "agent:main:chat-1", "Plan A", "<mark>plan</mark>")]);
    expect(rowTitles()).toEqual(["Plan A"]);

    fireEvent.change(field(), { target: { value: "planet" } });
    await settle();
    // The request is out: the last rows stay, nothing says Searching.
    await act(async () => { vi.advanceTimersByTime(200); });
    expect(rowTitles()).toEqual(["Plan A"]);
    expect(screen.queryAllByText("Searching…")).toHaveLength(0);
    await searches.release("planet", [message("b", "agent:main:chat-2", "Planet B", "<mark>planet</mark>")]);
    expect(rowTitles()).toEqual(["Planet B"]);
    expect(screen.queryAllByText("Searching…")).toHaveLength(0);
  });

  it("blanks the rows and says Searching… together only once 300 ms pass with no answer, Open in search hidden meanwhile", async () => {
    vi.useFakeTimers();
    const searches = holdSearches();
    render(<Column />);
    fireEvent.change(field(), { target: { value: "plan" } });
    await settle();
    await searches.release("plan", [message("a", "agent:main:chat-1", "Plan A", "<mark>plan</mark>")]);

    fireEvent.change(field(), { target: { value: "planet" } });
    await settle();
    await act(async () => { vi.advanceTimersByTime(290); });
    expect(rowTitles()).toEqual(["Plan A"]);
    expect(screen.queryAllByText("Searching…")).toHaveLength(0);
    await act(async () => { vi.advanceTimersByTime(20); });
    expect(rowTitles()).toEqual([]);
    expect(screen.getAllByText("Searching…").length).toBeGreaterThan(0);
    expect(screen.queryByRole("link", { name: "Open in search" })).toBeNull();

    await searches.release("planet", [message("b", "agent:main:chat-2", "Planet B", "<mark>planet</mark>")]);
    expect(rowTitles()).toEqual(["Planet B"]);
    expect(screen.queryAllByText("Searching…")).toHaveLength(0);
    expect(screen.getByRole("link", { name: "Open in search" })).toBeInTheDocument();
  });

  it("drops an answer a newer query overtook", async () => {
    vi.useFakeTimers();
    const searches = holdSearches();
    render(<Column />);
    fireEvent.change(field(), { target: { value: "old" } });
    await settle();
    fireEvent.change(field(), { target: { value: "new" } });
    await settle();
    await searches.release("new", [message("n", "agent:main:chat-2", "New one", "<mark>new</mark>")]);
    expect(rowTitles()).toEqual(["New one"]);
    await searches.release("old", [message("o", "agent:main:chat-1", "Old one", "<mark>old</mark>")]);
    expect(rowTitles()).toEqual(["New one"]);
  });

  it("says the search's error when it fails, in place of the rows", async () => {
    vi.useFakeTimers();
    gateway.request.mockImplementation((method: string) => (method === "search.query"
      ? Promise.resolve({ ok: false, error: { message: "request timed out" } })
      : Promise.resolve({ ok: true, payload: {} })));
    render(<Column />);
    fireEvent.change(field(), { target: { value: "slow" } });
    await settle();
    expect(screen.getAllByText("Search service is not responding").length).toBeGreaterThan(0);
    expect(rowTitles()).toEqual([]);
  });

  it("leaves the list where it was scrolled, and spaces alone open nothing", () => {
    render(<Column />);
    const scroller = screen.getByTestId("scroller");
    scroller.scrollTop = 120;
    fireEvent.change(field(), { target: { value: "  " } });
    expect(listHidden()).toBe(false);
    fireEvent.change(field(), { target: { value: "  s" } });
    expect(listHidden()).toBe(true);
    // The browser clamps the scroll once the list is hidden.
    scroller.scrollTop = 0;
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(listHidden()).toBe(false);
    expect(scroller.scrollTop).toBe(120);
  });

  it("hides its results under the agent switcher's list in the render that opens it, and they come back with the text", async () => {
    // Frank, 2026-11-16: "when i select all agents it should cover the search as well (the agents results)".
    vi.useFakeTimers();
    gateway.hits = [message("g1", "agent:main:chat-7", "Garden plan", "raised <mark>garden</mark> beds")];
    const commits: string[] = [];
    const onCommit = () => {
      const fieldShown = Boolean(document.querySelector("label[data-sidebar-chat-search]"));
      const panel = document.querySelector("[data-sidebar-chat-search-panel]");
      const results = Boolean(panel) && !panel!.classList.contains("hidden");
      const picker = screen.getByTestId("list").textContent === "agent list" && !listHidden();
      commits.push(`${fieldShown ? "field" : "no field"}, ${results ? "results" : "no results"}, ${picker ? "picker" : "no picker"}`);
    };
    const tree = (pickingAgent: boolean) => (
      <Profiler id="sidebar" onRender={onCommit}>
        <Column pickingAgent={pickingAgent} />
      </Profiler>
    );
    const { rerender } = render(tree(false));
    fireEvent.change(field(), { target: { value: "garden" } });
    await settle();
    expect(commits.at(-1)).toBe("field, results, no picker");

    const opened = commits.length;
    rerender(tree(true));
    // The field is in the row above the list, so it stays; the results wait under the switcher's list.
    expect(commits.slice(opened)).toEqual(["field, no results, picker"]);

    const closed = commits.length;
    rerender(tree(false));
    expect(commits.slice(closed)).toEqual(["field, results, no picker"]);
    expect(field()).toHaveValue("garden");
    expect(document.querySelectorAll("[data-sidebar-chat-search-row]")).toHaveLength(1);
  });
});

describe("Open in search", () => {
  it("follows the results and No results, opening /search's Chats tab with the query and the agent, the sidebar's search left as it is", async () => {
    // Frank, 2026-11-16: "can we also add 'open in search' to below the results".
    vi.useFakeTimers();
    gateway.hits = [message("m1", "agent:scout:chat-4", "Notes from the Tuesday call", "the <mark>launch</mark>")];
    render(<Column agentId="scout" />);
    fireEvent.change(field(), { target: { value: "launch day" } });
    await settle();
    const link = screen.getByRole("link", { name: "Open in search" });
    const results = document.querySelector("[data-sidebar-chat-search-results]")!;
    // Below the last result.
    const rows = results.querySelectorAll("[data-sidebar-chat-search-row]");
    expect(rows[rows.length - 1].compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(link).toHaveAttribute("href", "/search?scope=sessions&q=launch+day&agent=scout");
    fireEvent.click(link);
    expect(screen.getByTestId("where")).toHaveTextContent("/search?scope=sessions&q=launch+day&agent=scout");
    expect(field()).toHaveValue("launch day");

    // Under No results too, and with All agents it names no agent.
    cleanup();
    gateway.hits = [];
    render(<Column />);
    fireEvent.change(field(), { target: { value: "zebra" } });
    await settle();
    expect(screen.getAllByText("No results").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "Open in search" })).toHaveAttribute("href", "/search?scope=sessions&q=zebra");
  });

  it("is reached by the arrow keys: down from the field into the results, down from the last result, up back to the field", async () => {
    vi.useFakeTimers();
    gateway.hits = [
      message("a", "agent:main:chat-1", "Chat one", "<mark>plan</mark>"),
      message("b", "agent:main:chat-2", "Chat two", "<mark>plan</mark>"),
    ];
    render(<Column />);
    act(() => { field().focus(); });
    fireEvent.change(field(), { target: { value: "plan" } });
    await settle();
    const buttons = [...document.querySelectorAll<HTMLElement>("[data-sidebar-chat-search-row] button")];
    const link = screen.getByRole("link", { name: "Open in search" });
    fireEvent.keyDown(field(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[0]);
    fireEvent.keyDown(buttons[0], { key: "ArrowDown" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1], { key: "ArrowDown" });
    expect(document.activeElement).toBe(link);
    fireEvent.keyDown(link, { key: "ArrowUp" });
    expect(document.activeElement).toBe(buttons[1]);
    fireEvent.keyDown(buttons[1], { key: "ArrowUp" });
    fireEvent.keyDown(buttons[0], { key: "ArrowUp" });
    expect(document.activeElement).toBe(field());
  });
});

const slot = () => document.querySelector<HTMLElement>("[data-sidebar-agent-switcher-slot]")!;
const fieldBox = () => document.querySelector<HTMLElement>("label[data-sidebar-chat-search]")!;
const toggle = () => screen.getByRole("button", { name: SIDEBAR_CHAT_SEARCH_LABEL });
const isOpen = () => fieldBox().classList.contains("visible");

describe("the agent scope row", () => {
  it("runs agent switcher, search icon, filter, in that order for focus too, the field closed (Frank, 2026-11-16)", () => {
    render(<Column />);
    const row = document.querySelector<HTMLElement>("[data-sidebar-scope-row]")!;
    const buttons = [...row.querySelectorAll<HTMLElement>("button")].map((el) => el.getAttribute("aria-label"));
    expect(buttons).toEqual(["Switch agent (current: All agents)", SIDEBAR_CHAT_SEARCH_LABEL, "Filter chats (Lead)"]);
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(isOpen()).toBe(false);
    expect(fieldBox()).toHaveClass("invisible");
    // The filter is outside the area the field opens across, so it stays in reach.
    const main = document.querySelector("[data-sidebar-scope-row-main]")!;
    expect(main.contains(screen.getByRole("button", { name: "Filter chats (Lead)" }))).toBe(false);
  });

  it("opens the field over the row from the search icon, with the caret, the switcher and the icon inert under it", () => {
    render(<Column />);
    fireEvent.click(toggle());
    expect(isOpen()).toBe(true);
    expect(fieldBox()).toHaveClass("w-[calc(100%-5px)]");
    expect(document.activeElement).toBe(field());
    expect(slot()).toHaveAttribute("aria-hidden", "true");
    expect(slot()).toHaveAttribute("inert");
    expect(document.querySelector("[data-sidebar-chat-search-toggle]")).toHaveAttribute("inert");
    expect(document.querySelector("[data-sidebar-chat-search-toggle]")).toHaveAttribute("aria-expanded", "true");
  });

  it("closes on Escape when empty, giving the caret back to the icon, and on letting go while empty", () => {
    render(<Column />);
    fireEvent.click(toggle());
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle());
    expect(slot()).not.toHaveAttribute("inert");

    fireEvent.click(toggle());
    expect(isOpen()).toBe(true);
    act(() => { field().blur(); });
    expect(isOpen()).toBe(false);
  });

  it("stays open while it holds text, even let go; the × and a first Escape clear it and keep the caret, a second Escape closes it", () => {
    render(<Column />);
    fireEvent.click(toggle());
    fireEvent.change(field(), { target: { value: "lisbon" } });
    act(() => { field().blur(); });
    expect(isOpen()).toBe(true);

    act(() => { field().focus(); });
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }), { detail: 1 });
    expect(field()).toHaveValue("");
    expect(document.activeElement).toBe(field());
    expect(isOpen()).toBe(true);

    fireEvent.change(field(), { target: { value: "lisbon" } });
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(field()).toHaveValue("");
    expect(isOpen()).toBe(true);
    fireEvent.keyDown(field(), { key: "Escape" });
    expect(isOpen()).toBe(false);
    expect(document.activeElement).toBe(toggle());
  });
});

function Plain({ children }: { children: ReactNode }) {
  return <>{children}</>;
}

describe("where the list has no field", () => {
  it("draws the list as it is (the Sidekick panel)", () => {
    render(
      <Plain>
        <SidebarChatSearch enabled={false} pickingAgent={false} scope={{ agentId: null, projectId: undefined }} scopeReady activeKey={null} onOpen={vi.fn()} afterMenu={false} rowPicker={null} rowEnd={null}>
          <div data-testid="list">rows</div>
        </SidebarChatSearch>
      </Plain>,
    );
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.getByTestId("list")).toBeVisible();
  });
});
