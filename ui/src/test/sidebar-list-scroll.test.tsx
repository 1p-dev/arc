/** @vitest-environment jsdom */

/**
 * Scroll behaviour of the chat list when the top controls stay in view:
 * - switching filter or agent starts the new list at 0;
 * - pressing the already-chosen filter leaves the list where it is;
 * - opening the agent picker shows it from 0 and dismissing without picking restores the list's scroll;
 * - opening a chat holds the scroll, while a filter, agent pick, search or agent picker right after opening
 *   a chat breaks that lock so it never pulls the list back.
 */
import { useRef, useState } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ status: "connected", request: vi.fn(async () => ({ ok: true, payload: { hits: [] } })), on: vi.fn(() => () => undefined) }),
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useFeatures: () => null,
}));
vi.mock("@/gateway/useOrchestrationEvents", () => ({
  useOrchestrationEvents: () => undefined,
}));
vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/a.png",
  handleAvatarError: () => undefined,
}));

import { SidebarChatSearch } from "@/components/sidebar/chat-search/SidebarChatSearch";
import { SIDEBAR_CHAT_SEARCH_LABEL } from "@/components/sidebar/chat-search/SidebarChatSearchField";
import { SidebarAgentPicker } from "@/components/sidebar/recent-chats/SidebarAgentPicker";
import { useAgentPickerOpen } from "@/components/sidebar/recent-chats/useAgentPickerOpen";
import { SCROLL_LOCK_MS, useChatListScroll } from "@/components/sidebar/recent-chats/useChatListScroll";
import { DEFAULT_SIDEBAR_FILTER, sidebarFilterScopeKey, type SidebarFilter } from "@/lib/sidebarFilter";
import type { AgentEntry } from "@/monitors/agents";

const AGENTS = [
  { id: "main", name: "Mai" },
  { id: "scout", name: "Scout" },
] as AgentEntry[];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function ScrollableChatList({ initialFilter = DEFAULT_SIDEBAR_FILTER }: { initialFilter?: SidebarFilter }) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [filter, setFilterState] = useState<SidebarFilter>(initialFilter);
  const [agentId, setAgentId] = useState<string | null>(null);
  const [activeKey, setActiveKey] = useState<string>("agent:main:chat-1");
  const nextChatRef = useRef(9);
  const [searchOpen, setSearchOpen] = useState(false);
  const [tick, setTick] = useState(0);
  const { open: pickingAgent, setOpen: setPickingAgent, panelRef: agentPickerRef } = useAgentPickerOpen();
  const listScroll = useChatListScroll({ scrollRef, activeKey, pickingAgent, searchOpen });

  const setFilter = (next: SidebarFilter) => {
    if (sidebarFilterScopeKey(filter) !== sidebarFilterScopeKey(next)) {
      listScroll.resetToTop();
    }
    setFilterState(next);
  };
  const pickAgent = (id: string | null) => {
    if (id !== agentId) {
      listScroll.resetToTop();
    }
    setAgentId(id);
    setPickingAgent(false);
  };
  const openPicker = () => {
    listScroll.beforeOpenAgentPicker();
    setPickingAgent(true);
  };

  const agentName = AGENTS.find((a) => a.id === agentId)?.name ?? null;

  return (
    <MemoryRouter initialEntries={["/chat/agent/main/chat-1"]}>
      <div data-testid="outside">outside</div>
      <button
        type="button"
        onClick={() => {
          const n = nextChatRef.current++;
          setActiveKey(`agent:main:chat-${n}`);
        }}
      >
        Open chat
      </button>
      <button type="button" onClick={() => { setAgentId("scout"); setActiveKey("agent:scout:helper-1"); }}>Open helper</button>
      <button type="button" onClick={() => setTick((n) => n + 1)}>Rerender</button>
      <button type="button" onClick={() => setFilter({ chats: "helpers", status: "any" })}>Menu Helpers</button>
      <div data-sidebar-chat-list data-tick={tick}>
        <SidebarChatSearch
          enabled
          pickingAgent={pickingAgent}
          onOpenChange={(open) => {
            setSearchOpen(open);
            listScroll.onSearchOpenChange(open);
          }}
          onScrollRestored={listScroll.noteScroll}
          scope={{ agentId, projectId: undefined }}
          scopeReady
          activeKey={activeKey}
          onOpen={vi.fn()}
          scrollRef={scrollRef}
          filterMenu={(
            <button type="button" data-sidebar-filter-trigger onClick={openPicker}>
              Open agents
            </button>
          )}
          quickFilters={{
            filter,
            onFilter: setFilter,
            unread: 2,
            agentName,
            onDropAgent: () => pickAgent(null),
          }}
          wrapBody={(body) => (
            <div
              data-testid="scroller"
              ref={scrollRef}
              onScroll={(e) => listScroll.onScroll(e.currentTarget.scrollTop)}
            >
              {body}
            </div>
          )}
        >
          {pickingAgent ? (
            <div
              ref={agentPickerRef}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                setPickingAgent(false);
              }}
            >
              <SidebarAgentPicker agents={AGENTS} currentAgentId={agentId} onPick={pickAgent} />
            </div>
          ) : (
            <div data-testid="rows">rows</div>
          )}
        </SidebarChatSearch>
      </div>
    </MemoryRouter>
  );
}

function scrollTo(top: number) {
  const scroller = screen.getByTestId("scroller");
  scroller.scrollTop = top;
  fireEvent.scroll(scroller);
  return scroller;
}

describe("chat list scroll on filter, agent, search and chat changes", () => {
  it("resets scroll to 0 on another quick filter, a menu filter change, a picked agent, or its ×", () => {
    render(<ScrollableChatList />);
    const scroller = scrollTo(420);

    fireEvent.click(screen.getByRole("button", { name: /^Unread/ }));
    expect(scroller.scrollTop).toBe(0);

    scrollTo(310);
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(scroller.scrollTop).toBe(0);

    scrollTo(280);
    fireEvent.click(screen.getByRole("button", { name: "Menu Helpers" }));
    expect(scroller.scrollTop).toBe(0);

    scrollTo(360);
    fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
    fireEvent.click(screen.getByRole("button", { name: "Mai" }));
    expect(scroller.scrollTop).toBe(0);

    scrollTo(340);
    fireEvent.click(screen.getByRole("button", { name: "Show all agents, not only Mai" }));
    expect(scroller.scrollTop).toBe(0);
  });

  it("does not move when pressing the filter that is already chosen", () => {
    render(<ScrollableChatList initialFilter={{ chats: "all", status: "unread" }} />);
    const scroller = scrollTo(410);

    // Under All, status is suppressed: pressing All keeps the exact same scope and scroll.
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(scroller.scrollTop).toBe(410);

    fireEvent.click(screen.getByRole("button", { name: "My chats" }));
    expect(scroller.scrollTop).toBe(0);
    scrollTo(395);
    fireEvent.click(screen.getByRole("button", { name: "My chats" }));
    expect(scroller.scrollTop).toBe(395);
  });

  it("shows the agent picker from 0 and restores the list's scroll on Escape or press outside", () => {
    render(<ScrollableChatList />);
    const scroller = scrollTo(430);

    fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
    expect(scroller.scrollTop).toBe(0);
    // Simulate browser clamping firing scrollTop=0 while the picker is open.
    fireEvent.scroll(scroller);

    fireEvent.keyDown(screen.getByRole("button", { name: "All agents" }), { key: "Escape" });
    expect(scroller.scrollTop).toBe(430);

    fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
    expect(scroller.scrollTop).toBe(0);
    fireEvent.pointerDown(screen.getByTestId("outside"));
    expect(scroller.scrollTop).toBe(430);

    // Picking the already-chosen agent ("All agents") is also a no-op and restores 430.
    fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "All agents" }));
    expect(scroller.scrollTop).toBe(430);
  });

  it("holds scroll when opening a chat, and breaks that lock when a filter, agent picker or search happens right after", () => {
    render(<ScrollableChatList />);
    const scroller = scrollTo(450);

    // Opening a chat locks the scroll at 450 across transient clamping commits.
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    scroller.scrollTop = 120;
    fireEvent.click(screen.getByRole("button", { name: "Rerender" }));
    expect(scroller.scrollTop).toBe(450);

    // Immediately pressing another filter within SCROLL_LOCK_MS breaks the lock and stays at 0.
    act(() => { vi.advanceTimersByTime(50); });
    fireEvent.click(screen.getByRole("button", { name: "All" }));
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Rerender" }));
    expect(scroller.scrollTop).toBe(0);

    // Open a chat again at 380, then immediately open search: lock must not pull results back to 380.
    act(() => { vi.advanceTimersByTime(SCROLL_LOCK_MS + 10); });
    scrollTo(380);
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    act(() => { vi.advanceTimersByTime(50); });
    fireEvent.change(screen.getByRole("searchbox", { name: SIDEBAR_CHAT_SEARCH_LABEL }), { target: { value: "studio" } });
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Rerender" }));
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(scroller.scrollTop).toBe(380);

    // Open a chat again at 380, then immediately open the agent picker: stays at 0, Escape restores 380.
    fireEvent.click(screen.getByRole("button", { name: "Open chat" }));
    act(() => { vi.advanceTimersByTime(50); });
    fireEvent.click(screen.getByRole("button", { name: "Open agents" }));
    expect(scroller.scrollTop).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Rerender" }));
    expect(scroller.scrollTop).toBe(0);
    fireEvent.keyDown(screen.getByRole("button", { name: "All agents" }), { key: "Escape" });
    expect(scroller.scrollTop).toBe(380);

    // Opening a helper chat swaps the agent scope without user picker action: scroll must stay locked, not reset to 0.
    act(() => { vi.advanceTimersByTime(SCROLL_LOCK_MS + 10); });
    scrollTo(370);
    fireEvent.click(screen.getByRole("button", { name: "Open helper" }));
    scroller.scrollTop = 0;
    fireEvent.click(screen.getByRole("button", { name: "Rerender" }));
    expect(scroller.scrollTop).toBe(370);
  });
});
