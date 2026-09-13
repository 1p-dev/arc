/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

const ROOT_KEY = "agent:main:aa:chat-1";

const state = vi.hoisted(() => ({
  agents: [
    { id: "main", name: "Mia" },
    { id: "designer", name: "Zoe", identity: { name: "Zoe - Designer" } },
    { id: "writer", name: "Bay" },
  ],
  group: null as null | {
    rootKey: string;
    activeKey: string;
    members: SessionGroupMemberRow[];
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => state.agents,
  useSessionGroup: () => state.group,
}));

import { AgentSlider, memberMessageCount, memberStatusLabel } from "@/components/chat/AgentSlider";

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

function renderStrip(activeKey = ROOT_KEY) {
  return render(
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
    </MemoryRouter>,
  );
}

describe("AgentSlider avatar strip", () => {
  beforeEach(() => {
    state.group = null;
  });
  afterEach(() => {
    cleanup();
  });

  it("renders an empty zero-height shell when the session has no group members", () => {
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
        member({ key: "agent:designer:aa:c1", agentId: "designer", parentKey: ROOT_KEY, startedAt: 1_000, status: "done", count: 231 }),
        member({ key: "agent:writer:aa:c2", agentId: "writer", parentKey: ROOT_KEY, startedAt: 2_000, status: "running", task: "Draft the launch email" }),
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
    expect(screen.getAllByText("Working · 57 messages").length).toBeGreaterThan(0);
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

  it("navigates to the member's chat route on click", () => {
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
    expect(screen.getByTestId("location")).toHaveTextContent("/chat/agent/designer/aa/c1");
  });

  it("folds children past the visible cap into a +N button whose popover lists and opens them", async () => {
    const children = Array.from({ length: 8 }, (_, i) =>
      member({
        key: `agent:writer:aa:c${i}`,
        agentId: "writer",
        parentKey: ROOT_KEY,
        startedAt: 100 - i,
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
    expect(within(strip).getAllByRole("img")).toHaveLength(6);
    const more = within(strip).getByRole("button", { name: "2 more agents" });
    expect(more).toHaveTextContent("+2");

    fireEvent.click(more);
    const listed = await screen.findByText("Task 6");
    expect(screen.getByText("Task 7")).toBeTruthy();
    fireEvent.click(listed);
    expect(screen.getByTestId("location")).toHaveTextContent("/chat/agent/writer/aa/c6");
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
