/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

const ROOT_KEY = "agent:main:aa:chat-1";

const state = vi.hoisted(() => ({
  agents: [
    { id: "main", name: "Mia" },
    { id: "designer", name: "Zoe - Designer" },
    { id: "writer", name: "Bay" },
  ],
  group: null as null | {
    rootKey: string;
    activeKey: string;
    members: SessionGroupMemberRow[];
  },
  /** What the strip asked the team hook for, on its last render. */
  lastRead: undefined as undefined | { allHelpers?: boolean; minHelpers?: number; helperLimit?: number },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => state.agents,
}));

/**
 * The strip reads useSessionTeam now, not useSessionGroup: one hook for the
 * strip, the sidebar's team view and the tree modal.
 *
 * Every fixture and assertion below is unchanged. Only the shape the mock hands
 * back is adapted, from a flat member list to the same members arranged as a
 * team -- which is the point: the same fixture must still produce the same
 * pills, timelines and ordering.
 */
vi.mock("@/hooks/useSessionTeam", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useSessionTeam")>()),
  useSessionTeam: (_key: unknown, options?: typeof state.lastRead) => {
    state.lastRead = options;
    const group = state.group;
    if (!group) return { team: null, loading: false, invalidate: () => {} };
    const current = group.members.find((m) => m.key === group.activeKey) ?? null;
    return {
      team: {
        rootKey: group.rootKey,
        depthMax: 0,
        leads: group.members.filter((m) => m.key === current?.parentKey),
        current,
        helpers: {
          active: group.members.filter((m) => m.parentKey === group.activeKey),
          moreCount: 0,
        },
        totalHelpers: group.members.filter((m) => m.parentKey === group.activeKey).length,
      },
      loading: false,
      invalidate: () => {},
    };
  },
}));

import {
  ACTIVE_LINGER_MS,
  AgentSlider,
  STALE_AFTER_MS,
  STRIP_HELPER_LIMIT,
  TIDY_INTERVAL_MS,
  arrangeStrip,
  isRecentlyActive,
  isStale,
  memberMessageCount,
  memberStatusLabel,
  memberTimeline,
} from "@/components/chat/AgentSlider";

const member = (overrides: Partial<SessionGroupMemberRow>): SessionGroupMemberRow => ({
  key: "agent:main:aa:chat-1",
  agentId: "main",
  childKeys: [],
  role: "child",
  depth: 1,
  ...overrides,
});

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}</div>;
}

function stripTree(activeKey: string) {
  return (
    <MemoryRouter initialEntries={["/chat/main/aa/chat-1"]}>
      <Routes>
        <Route
          path="*"
          element={
            <>
              <AgentSlider sessionKey={activeKey} />
              <LocationProbe />
            </>
          }
        />
      </Routes>
    </MemoryRouter>
  );
}

/** Renders the strip; `rerender()` re-renders the SAME tree so the strip's
 *  state survives (a different tree shape would remount it). */
function renderStrip(activeKey = ROOT_KEY) {
    const view = render(stripTree(activeKey));
    return { ...view, rerender: () => view.rerender(stripTree(activeKey)) };
}

describe("AgentSlider avatar strip", () => {
  beforeEach(() => {
    state.group = null;
  });
  afterEach(() => {
    cleanup();
  });

  it("renders an empty shell when the session has no group members", () => {
    state.group = { rootKey: ROOT_KEY, activeKey: ROOT_KEY, members: [member({ key: ROOT_KEY, role: "root", depth: 0 })] };
    const { container } = renderStrip();
    expect(screen.queryByRole("group", { name: "Agents in this chat" })).toBeNull();
    expect((container.firstElementChild as HTMLElement).style.height).toBe("0px");
  });

  it("shows one avatar button per spawned child, newest first, named by the agent", () => {
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: ["agent:designer:aa:c1", "agent:writer:aa:c2"] }),
        member({ key: "agent:designer:aa:c1", agentId: "designer", parentKey: ROOT_KEY, startedAt: Date.now() - 2_000, status: "done", count: 231 }),
        member({ key: "agent:writer:aa:c2", agentId: "writer", parentKey: ROOT_KEY, startedAt: Date.now() - 1_000, status: "running", task: "Draft the launch email" }),
      ],
    };
    renderStrip();
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    const buttons = within(strip).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("aria-label") ?? within(b).getByRole("img").getAttribute("alt"))).toEqual([
      "Bay",
      "Zoe - Designer",
    ]);
    // The working agent wears the compositor-spun activity ring under the
    // face, and carries a text status too, so colour is not the only cue.
    expect(buttons[0].querySelector(".avatar-activity-host .avatar-activity-ring")).not.toBeNull();
    expect(buttons[0]).toHaveTextContent("working");
    expect(buttons[1].querySelector(".avatar-activity-host")).toBeNull();
    expect(buttons[1].querySelector(".avatar-activity-ring")).toBeNull();
    expect(buttons[1]).not.toHaveTextContent("working");
    // Compact chrome: no card, no visible count badge on the avatar itself.
    expect(within(strip).queryByText("231")).toBeNull();
  });

  it("opens the nub popup with name, task, status and message count on focus", async () => {
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: ["agent:writer:aa:c2"] }),
        member({
          key: "agent:writer:aa:c2",
          agentId: "writer",
          parentKey: ROOT_KEY,
          status: "running",
          startedAt: Date.now() - 2 * 60_000,
          runtimeMs: 12 * 60_000,
          label: "Launch email",
          task: "Draft the launch email for the September release",
          count: 57,
        }),
      ],
    };
    renderStrip();
    fireEvent.focus(screen.getByRole("button", { name: /Bay/ }));
    await waitFor(() => {
      expect(screen.getAllByText("Launch email").length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText("Draft the launch email for the September release").length).toBeGreaterThan(0);
    expect(screen.getAllByText("Working, started 2m ago · 12m active · 57 messages").length).toBeGreaterThan(0);
    // The house-style nub.
    expect(document.querySelector('svg[viewBox="0 -2 20 12"]')).not.toBeNull();
  });

  it("pins the parent chat first, apart from the children, when the active session was spawned", async () => {
    const childKey = "agent:designer:aa:c1";
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: childKey,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: [childKey], count: 555 }),
        member({ key: childKey, agentId: "designer", parentKey: ROOT_KEY, childKeys: ["agent:writer:aa:g1"] }),
        member({ key: "agent:writer:aa:g1", agentId: "writer", parentKey: childKey }),
      ],
    };
    renderStrip(childKey);
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    const buttons = within(strip).getAllByRole("button");
    expect(buttons.map((b) => within(b).getByRole("img").getAttribute("alt"))).toEqual(["Mia", "Bay"]);
    // The anchors are fixed 32px flex items in every state, so the neighbours
    // never move; the face inside grows by inset. The parent's face is 40px
    // permanently (-inset-1) with one more step for hover; the children rest
    // at inset-0 and grow on hover. Real sizes, never transforms: sharp.
    const face = (b: HTMLElement) => b.firstElementChild as HTMLElement;
    for (const b of buttons) {
      expect(b.className).toMatch(/(^|\s)h-8(\s|$)/);
      expect(b.className).not.toMatch(/scale-|hover:h-/);
    }
    expect(face(buttons[0]).className).toMatch(/(^|\s)-inset-1(\s|$)/);
    expect(face(buttons[0]).className).toMatch(/(^|\s)group-hover:-inset-1\.5(\s|$)/);
    // ...and the resting inset must be GONE, not merely accompanied: both
    // present left the stylesheet order to decide, and the parent rendered small.
    expect(face(buttons[0]).className).not.toMatch(/(^|\s)inset-0(\s|$)/);
    expect(face(buttons[0]).className).not.toMatch(/(^|\s)group-hover:-inset-1(\s|$)/);
    expect(face(buttons[1]).className).toMatch(/(^|\s)inset-0(\s|$)/);
    expect(face(buttons[1]).className).toMatch(/(^|\s)group-hover:-inset-1(\s|$)/);

    fireEvent.focus(buttons[0]);
    await waitFor(() => {
      expect(screen.getAllByText("Parent chat").length).toBeGreaterThan(0);
    });
    expect(screen.getAllByText("This chat was started from there.").length).toBeGreaterThan(0);
    expect(screen.getAllByText("555 messages").length).toBeGreaterThan(0);
  });

  it("navigates to the member's chat route on click", async () => {
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: ["agent:designer:aa:c1"] }),
        member({ key: "agent:designer:aa:c1", agentId: "designer", parentKey: ROOT_KEY }),
      ],
    };
    renderStrip();
    fireEvent.click(screen.getByRole("button", { name: /Zoe - Designer/ }));
    // The strip opens a chat the way a sidebar row does: paint first, then
    // the route (useOpenChat), so the location lands a frame later.
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/chat/agent/designer/aa/c1"));
  });

  it("folds children past the visible cap into a +N button whose popover lists and opens them", async () => {
    const children = Array.from({ length: 10 }, (_, i) =>
      member({
        key: `agent:writer:aa:c${i}`,
        agentId: "writer",
        parentKey: ROOT_KEY,
        startedAt: Date.now() - 1_000 * (i + 1),
        label: `Task ${i}`,
      }),
    );
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: children.map((c) => c.key) }), ...children],
    };
    renderStrip();
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    expect(within(strip).getAllByRole("img")).toHaveLength(8);
    const more = within(strip).getByRole("button", { name: "2 more agents" });
    expect(more).toHaveTextContent("+2");

    fireEvent.click(more);
    const listed = await screen.findByText("Task 8");
    expect(screen.getByText("Task 9")).toBeTruthy();
    fireEvent.click(listed);
    await waitFor(() => expect(screen.getByTestId("location")).toHaveTextContent("/chat/agent/writer/aa/c8"));
  });

  it("closes the +N list when a face's tooltip opens (operator, 2026-09-15)", async () => {
    const children = Array.from({ length: 10 }, (_, i) =>
      member({
        key: `agent:writer:aa:c${i}`,
        agentId: "writer",
        parentKey: ROOT_KEY,
        startedAt: Date.now() - 1_000 * (i + 1),
        label: `Task ${i}`,
      }),
    );
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: children.map((c) => c.key) }), ...children],
    };
    renderStrip();
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    fireEvent.click(within(strip).getByRole("button", { name: "2 more agents" }));
    expect(await screen.findByText("Task 9")).toBeTruthy();
    // A focus opens a face's tooltip at once; the list goes with it.
    fireEvent.focus(within(strip).getAllByRole("button")[0]);
    await waitFor(() => expect(screen.queryByText("Task 9")).toBeNull());
  });

  it("names the ACP harness for coding-harness children instead of the raw agent id", () => {
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0, childKeys: ["agent:claude:acp:abc"] }),
        member({ key: "agent:claude:acp:abc", agentId: "claude", parentKey: ROOT_KEY }),
      ],
    };
    renderStrip();
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    expect(within(strip).getByRole("img").getAttribute("alt")).not.toBe("claude");
  });
});

describe("AgentSlider active-agent spacing", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  const rowOf = (key: string) =>
    member({ key, agentId: "writer", parentKey: ROOT_KEY, childKeys: [], role: "child", depth: 1 });

  it("gives a working agent its own space, clear on both sides, and overlaps the rest", () => {
    const now = Date.now();
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0 }),
        { ...rowOf("agent:writer:aa:c1"), startedAt: now - 4000, status: "done", endedAt: now - 3 * ACTIVE_LINGER_MS },
        { ...rowOf("agent:writer:aa:c2"), startedAt: now - 3000, status: "running" },
        { ...rowOf("agent:writer:aa:c3"), startedAt: now - 2000, status: "done", endedAt: now - 2 * ACTIVE_LINGER_MS },
        { ...rowOf("agent:writer:aa:c4"), startedAt: now - 1000, status: "done", endedAt: now - 2 * ACTIVE_LINGER_MS },
      ],
    };
    renderStrip();
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    // By latest activity: the working c2 leads although c4 and c3 spawned
    // later; c4 and c3 stopped at the same time, so spawn order breaks the
    // tie; c1 stopped longest ago. The first item has no margin; the item
    // after the working one takes the gap.
    const buttons = within(strip).getAllByRole("button");
    expect(buttons.map((b) => b.getAttribute("data-flip-key"))).toEqual([
      "agent:writer:aa:c2",
      "agent:writer:aa:c4",
      "agent:writer:aa:c3",
      "agent:writer:aa:c1",
    ]);
    expect(buttons.map((b) => b.className.match(/(^|\s)(-mr-2|mr-1)(\s|$)/)?.[2] ?? null)).toEqual([
      null,
      "mr-1",
      "-mr-2",
      "-mr-2",
    ]);
    // Moves are FLIP slides, so nothing rests under a transform or a margin
    // transition class.
    for (const b of buttons) {
      expect(b.style.transform).toBe("");
      expect(b.className).not.toMatch(/transition-\[margin\]/);
    }
  });

  it("keeps the space for the linger window after the agent stops, then folds it back", () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0 }),
        { ...rowOf("agent:writer:aa:c1"), startedAt: now - 3 * ACTIVE_LINGER_MS, status: "done", endedAt: now - 2 * ACTIVE_LINGER_MS },
        { ...rowOf("agent:writer:aa:c2"), startedAt: now - 1000, status: "done", endedAt: now - ACTIVE_LINGER_MS / 2 },
      ],
    };
    renderStrip();
    const strip = screen.getByRole("group", { name: "Agents in this chat" });
    const second = () => within(strip).getAllByRole("button")[1];
    // c2 (first, newest) stopped half a window ago: c1 beside it keeps the gap.
    expect(second().className).toMatch(/(^|\s)mr-1(\s|$)/);
    act(() => {
      vi.advanceTimersByTime(ACTIVE_LINGER_MS / 2 + TIDY_INTERVAL_MS);
    });
    expect(second().className).toMatch(/(^|\s)-mr-2(\s|$)/);
  });

  it("resets the window when the agent works again and stops again", () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    const c1 = { ...rowOf("agent:writer:aa:c1"), startedAt: now - 3 * ACTIVE_LINGER_MS, status: "done", endedAt: now - 2 * ACTIVE_LINGER_MS };
    const c2 = { ...rowOf("agent:writer:aa:c2"), startedAt: now - 1000, status: "done", endedAt: now - ACTIVE_LINGER_MS + 1000 };
    state.group = { rootKey: ROOT_KEY, activeKey: ROOT_KEY, members: [member({ key: ROOT_KEY, role: "root", depth: 0 }), c1, c2] };
    const view = renderStrip();
    const strip = () => screen.getByRole("group", { name: "Agents in this chat" });
    const second = () => within(strip()).getAllByRole("button")[1];
    expect(second().className).toMatch(/(^|\s)mr-1(\s|$)/);

    // Back to work with the old endedAt still on the row: active, and the
    // stale expiry must not fold it away.
    state.group = { ...state.group, members: [member({ key: ROOT_KEY, role: "root", depth: 0 }), c1, { ...c2, status: "running" }] };
    view.rerender();
    act(() => {
      vi.advanceTimersByTime(2 * ACTIVE_LINGER_MS);
    });
    expect(second().className).toMatch(/(^|\s)mr-1(\s|$)/);

    // Stops again: a fresh endedAt restarts the window from now.
    const later = Date.now();
    state.group = { ...state.group, members: [member({ key: ROOT_KEY, role: "root", depth: 0 }), c1, { ...c2, status: "done", endedAt: later }] };
    view.rerender();
    act(() => {
      vi.advanceTimersByTime(ACTIVE_LINGER_MS - 2 * TIDY_INTERVAL_MS);
    });
    expect(second().className).toMatch(/(^|\s)mr-1(\s|$)/);
    act(() => {
      vi.advanceTimersByTime(3 * TIDY_INTERVAL_MS);
    });
    expect(second().className).toMatch(/(^|\s)-mr-2(\s|$)/);
  });

  it("holds the order while the pointer is on the row, and catches up on leave", () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    const c1 = { ...rowOf("agent:writer:aa:c1"), startedAt: now - 3 * ACTIVE_LINGER_MS, status: "done", endedAt: now - 2 * ACTIVE_LINGER_MS };
    const c2 = { ...rowOf("agent:writer:aa:c2"), startedAt: now - 1000, status: "done", endedAt: now - 800 };
    state.group = { rootKey: ROOT_KEY, activeKey: ROOT_KEY, members: [member({ key: ROOT_KEY, role: "root", depth: 0 }), c1, c2] };
    const view = renderStrip();
    const strip = () => screen.getByRole("group", { name: "Agents in this chat" });
    const row = () => within(strip()).getAllByRole("button")[0].parentElement!;
    const keys = () => within(strip()).getAllByRole("button").map((b) => b.getAttribute("data-flip-key"));
    expect(keys()).toEqual(["agent:writer:aa:c2", "agent:writer:aa:c1"]);

    // The pointer arrives; then c1 starts working, which would move it first.
    fireEvent.mouseEnter(row());
    state.group = { ...state.group, members: [member({ key: ROOT_KEY, role: "root", depth: 0 }), { ...c1, status: "running" }, c2] };
    view.rerender();
    act(() => {
      vi.advanceTimersByTime(2 * TIDY_INTERVAL_MS);
    });
    expect(keys()).toEqual(["agent:writer:aa:c2", "agent:writer:aa:c1"]);

    fireEvent.mouseLeave(row());
    expect(keys()).toEqual(["agent:writer:aa:c1", "agent:writer:aa:c2"]);
  });

  it("asks for every helper, not the day's window, so a day-old team is its +N list and not an empty strip", () => {
    // The gateway's default team read is the same day. The strip's rule below
    // retires a day-old face to the "+N" list, which only holds if the read
    // brings the day-old faces at all: at 0.3.246 it did not, and a chat with
    // twenty-seven helpers, none from that day, showed nothing (tenant-1a2b3c4e,
    // 2026-09-17). The strip's read is pinned here, by name.
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0 }),
        member({ key: "agent:designer:subagent:old", agentId: "designer", parentKey: ROOT_KEY, startedAt: 1, endedAt: 2 }),
      ],
    };
    renderStrip();
    expect(state.lastRead).toEqual({ allHelpers: true, helperLimit: STRIP_HELPER_LIMIT });
    expect(STRIP_HELPER_LIMIT).toBeGreaterThanOrEqual(8);
  });

  it("retires a day-old agent to the +N list and stops the tidy clock when the strip empties", () => {
    vi.useFakeTimers();
    const now = Date.now();
    vi.setSystemTime(now);
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: ROOT_KEY,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0 }),
        { ...rowOf("agent:writer:aa:old"), startedAt: now - 2 * STALE_AFTER_MS, status: "done", endedAt: now - 2 * STALE_AFTER_MS, label: "Old task" },
        { ...rowOf("agent:writer:aa:new"), startedAt: now - 1000, status: "done", endedAt: now - 900, label: "New task" },
        { ...rowOf("agent:writer:aa:edge"), startedAt: now - STALE_AFTER_MS + 2000, status: "done", endedAt: now - STALE_AFTER_MS + 2000, label: "Edge task" },
      ],
    };
    const view = renderStrip();
    const strip = () => screen.getByRole("group", { name: "Agents in this chat" });
    expect(within(strip()).getAllByRole("img")).toHaveLength(2);
    expect(within(strip()).getByRole("button", { name: "1 more agent" })).toBeTruthy();
    // The edge case crosses the day on the next tick and joins the list.
    act(() => {
      vi.advanceTimersByTime(2 * TIDY_INTERVAL_MS);
    });
    expect(within(strip()).getAllByRole("img")).toHaveLength(1);
    expect(within(strip()).getByRole("button", { name: "2 more agents" })).toBeTruthy();

    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("arranges the row in one pass: cap, stale to the list, active spaced", () => {
    const now = 10 * STALE_AFTER_MS;
    // Eleven children in spawn order. k1 is working; k5 stopped a day and a
    // half ago (stale, despite its rank); k9 stopped more recently than k8.
    const rows = Array.from({ length: 11 }, (_, i) => ({
      m: member({
        key: `k${i}`,
        status: i === 1 ? "running" : "done",
        endedAt: i === 5 ? now - 1.5 * STALE_AFTER_MS : i === 9 ? now - 2 * ACTIVE_LINGER_MS : now - (i + 1) * ACTIVE_LINGER_MS,
      }),
    }));
    const out = arrangeStrip(rows, now);
    // Eight on the bar by latest activity: the working k1, then k0 (1 window
    // ago), k9 (2), k2 (3) and so on; the stale k5 skipped.
    expect(out.visible.map((r) => r.m.key)).toEqual(["k1", "k0", "k9", "k2", "k3", "k4", "k6", "k7"]);
    // The list continues the same order: k8 (9 windows ago), k10 (11), then the stale k5.
    expect(out.overflow.map((r) => r.m.key)).toEqual(["k8", "k10", "k5"]);
    // k0 stopped exactly one window ago: on the boundary, so no longer spaced.
    expect(out.spaced).toEqual([true, false, false, false, false, false, false, false]);
  });

  it("derives staleness from the last activity, never for a working agent", () => {
    const now = 10 * STALE_AFTER_MS;
    expect(isStale(member({ status: "done", endedAt: now - STALE_AFTER_MS - 1 }), now)).toBe(true);
    expect(isStale(member({ status: "done", startedAt: now - STALE_AFTER_MS - 1 }), now)).toBe(true);
    expect(isStale(member({ status: "done", endedAt: now - 1000 }), now)).toBe(false);
    expect(isStale(member({ status: "running", endedAt: now - 2 * STALE_AFTER_MS }), now)).toBe(false);
    expect(isStale(member({}), now)).toBe(false);
  });

  it("derives activity from status and the linger window", () => {
    const now = 1_000_000;
    expect(isRecentlyActive(member({ status: "running" }), now)).toBe(true);
    expect(isRecentlyActive(member({ status: "done", endedAt: now - 1000 }), now)).toBe(true);
    expect(isRecentlyActive(member({ status: "done", endedAt: now - ACTIVE_LINGER_MS }), now)).toBe(false);
    expect(isRecentlyActive(member({ status: "done" }), now)).toBe(false);
  });
});

describe("AgentSlider in a narrow chat", () => {
  /** The width the strip has to stand in; its right end is 24px in from it (`right-6`). */
  let columnWidth = 0;
  let resized: Array<() => void> = [];
  let layoutReads = 0;

  // jsdom lays nothing out, so the strip's place is worked out from what it draws: 6px of padding at each end, 32px a
  // face, and the gaps its classes ask for.
  const gapOf = (el: HTMLElement) => {
    if (el.classList.contains("mr-3")) return 12;
    if (el.classList.contains("mr-1")) return 4;
    return el.classList.contains("-mr-2") ? -8 : 0;
  };
  const stripWidth = (strip: HTMLElement) =>
    [...strip.querySelectorAll<HTMLElement>("button, div")].reduce(
      (sum, el) => sum + gapOf(el) + (el.tagName === "BUTTON" ? 32 : 0),
      12,
    );
  const strip = () => screen.getByRole("group", { name: "Agents in this chat" });
  /** Where the first thing drawn in the strip starts, past its own padding. */
  const leftEnd = () => columnWidth - 24 - stripWidth(strip()) + 6;
  const faces = () => within(strip()).getAllByRole("img");

  beforeEach(() => {
    resized = [];
    layoutReads = 0;
    vi.spyOn(HTMLElement.prototype, "offsetParent", "get").mockImplementation(() => document.body);
    vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockImplementation(function (this: HTMLElement) {
      if (!this.dataset.agentStripVisible) return 0;
      layoutReads += 1;
      return columnWidth - 24 - stripWidth(this);
    });
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          resized.push(callback);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  /** A chat with a parent chat and ten helpers, the first `working` of them working. */
  const team = (working: number) => {
    const chat = "agent:designer:aa:lead";
    const now = Date.now();
    state.group = {
      rootKey: ROOT_KEY,
      activeKey: chat,
      members: [
        member({ key: ROOT_KEY, role: "root", depth: 0 }),
        member({ key: chat, agentId: "designer", parentKey: ROOT_KEY }),
        ...Array.from({ length: 10 }, (_, i) =>
          member({
            key: `agent:writer:aa:c${i}`,
            agentId: "writer",
            parentKey: chat,
            startedAt: now - 3 * ACTIVE_LINGER_MS - i,
            ...(i < working ? { status: "running" } : { status: "done", endedAt: now - 2 * ACTIVE_LINGER_MS - i }),
          }),
        ),
      ],
    };
    return chat;
  };

  it.each([
    [390, 0],
    [390, 4],
    [390, 10],
    [360, 0],
    [360, 4],
    [360, 10],
  ])("keeps the whole row on a %ipx screen with %i of ten helpers working", (width, working) => {
    columnWidth = width;
    renderStrip(team(working));
    expect(leftEnd()).toBeGreaterThanOrEqual(0);
    // The parent chat is always there, and every helper without a face is in the "+N" list.
    const helpers = faces().length - 1;
    expect(helpers).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /more agent/ })).toHaveTextContent(`+${10 - helpers}`);
    // No fewer than fit: one more face would not have the room.
    if (helpers < 8) expect(leftEnd()).toBeLessThan(36);
  });

  it("shows eight faces where they fit, and follows the width as it changes", () => {
    columnWidth = 800;
    renderStrip(team(10));
    expect(faces()).toHaveLength(9);

    columnWidth = 360;
    act(() => resized.forEach((callback) => callback()));
    expect(faces().length).toBeLessThan(9);
    expect(leftEnd()).toBeGreaterThanOrEqual(0);

    columnWidth = 800;
    act(() => resized.forEach((callback) => callback()));
    expect(faces()).toHaveLength(9);
  });

  it("does not read the layout again when it is only drawn again", () => {
    columnWidth = 390;
    const view = renderStrip(team(4));
    const before = layoutReads;
    expect(before).toBeGreaterThan(0);
    view.rerender();
    view.rerender();
    expect(layoutReads).toBe(before);
  });
});

describe("agent strip popup facts", () => {
  it("shows the real catalog count when one exists", () => {
    expect(memberMessageCount(member({ count: 4 }))).toBe(4);
    expect(memberMessageCount(member({ key: "agent:codex:acp:abc", agentId: "codex", count: 7 }))).toBe(7);
  });

  it("falls back to a stopgap 1 for ACP rows indexed before external turns fed the catalog", () => {
    expect(memberMessageCount(member({ key: "agent:claude:acp:abc", agentId: "claude", count: 0 }))).toBe(1);
    expect(memberMessageCount(member({ key: "agent:codex:acp:abc", agentId: "codex" }))).toBe(1);
  });

  it("keeps teammate/embedded rows exactly as before: no count without a count", () => {
    expect(memberMessageCount(member({ count: 0 }))).toBeUndefined();
    expect(memberMessageCount(member({}))).toBeUndefined();
  });

  it("tells when and for how long a member worked, from absolute times", () => {
    const now = 10 * STALE_AFTER_MS;
    expect(memberTimeline(member({ status: "running", startedAt: now - 3 * 60_000, runtimeMs: 90_000 }), now)).toEqual([
      "Working, started 3m ago",
      "1m active",
    ]);
    expect(memberTimeline(member({ status: "done", endedAt: now - 2 * 3_600_000, runtimeMs: 45_000 }), now)).toEqual([
      "Finished 2h ago",
      "45s active",
    ]);
    expect(memberTimeline(member({ status: "failed", endedAt: now - 30_000 }), now)).toEqual(["Failed just now"]);
    expect(memberTimeline(member({ status: "done", startedAt: now - 26 * 3_600_000 }), now)).toEqual(["Started 1d ago"]);
    expect(memberTimeline(member({ status: "killed" }), now)).toEqual(["Stopped"]);
    expect(memberTimeline(member({}), now)).toEqual([]);
  });

  it("maps the registry status vocabulary to operator wording", () => {
    expect(memberStatusLabel("running")).toBe("Working");
    expect(memberStatusLabel("done")).toBe("Finished");
    expect(memberStatusLabel("failed")).toBe("Failed");
    expect(memberStatusLabel("timeout")).toBe("Timed out");
    expect(memberStatusLabel("killed")).toBe("Stopped");
    expect(memberStatusLabel(undefined)).toBeUndefined();
    expect(memberStatusLabel("something-new")).toBeUndefined();
  });
});
