/** @vitest-environment jsdom */

/**
 * The list of agents opens on the project picker's recessed panel.
 *
 * Operator, 2026-10-27: "make all agents panel darker (same as projects)".
 * Pinned: the panel and its rows take the shared tones (panel-tone.ts), All
 * agents leads, and the current choice is marked and has the focus.
 */

import { readFileSync } from "node:fs";
import { useLayoutEffect, useRef, useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_PANEL_ROW_HOVER, SIDEBAR_PANEL_TONE } from "@/components/sidebar/panel-tone";
import { SidebarAgentPicker } from "@/components/sidebar/recent-chats/SidebarAgentPicker";
import { SidebarQuickFilters } from "@/components/sidebar/recent-chats/SidebarQuickFilters";
import { focusAfterAgentChange, useAgentPickerOpen, type AgentFocusTarget } from "@/components/sidebar/recent-chats/useAgentPickerOpen";
import { DEFAULT_SIDEBAR_FILTER } from "@/lib/sidebarFilter";
import type { AgentEntry } from "@/monitors/agents";

afterEach(cleanup);

vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: () => "/a.png", handleAvatarError: () => undefined }));

const agents = [
  { id: "main", name: "Mai" },
  { id: "writer", name: "Writer" },
] as AgentEntry[];

describe("the sidebar's agent picker", () => {
  it("opens on the same recessed panel as the project picker, its rows on the panel's hover tone", () => {
    const { container } = render(<SidebarAgentPicker agents={agents} currentAgentId={null} onPick={vi.fn()} />);
    const panel = container.querySelector<HTMLElement>("[data-sidebar-agent-picker]")!;
    expect(panel.className).toContain(SIDEBAR_PANEL_TONE);
    expect(panel).toHaveClass("rounded-[12px]", "p-1");
    for (const row of screen.getAllByRole("button")) {
      expect(row.className).toContain(SIDEBAR_PANEL_ROW_HOVER);
      expect(row.className).not.toContain("hover:bg-sidebar-accent");
    }
  });

  it("leads with All agents, and marks the current choice, which takes the focus", () => {
    const onPick = vi.fn();
    render(<SidebarAgentPicker agents={agents} currentAgentId="writer" onPick={onPick} />);
    const names = screen.getAllByRole("button").map((row) => row.textContent);
    expect(names).toEqual(["All agents", "Mai", "Writer"]);
    const current = screen.getAllByRole("button").filter((row) => row.getAttribute("aria-current") === "true");
    expect(current.map((row) => row.textContent)).toEqual(["Writer"]);
    expect(document.activeElement).toBe(current[0]);
    fireEvent.click(screen.getByRole("button", { name: "All agents" }));
    expect(onPick).toHaveBeenCalledWith(null);
    fireEvent.click(screen.getByRole("button", { name: "Mai" }));
    expect(onPick).toHaveBeenCalledWith("main");
  });

  describe("closing on a press outside (operator, 2026-11-15)", () => {
    /** The sidebar's wiring: the filter menu opens it, a pick closes it, and the list sits in the panel's ref. */
    function Switcher() {
      const { open, setOpen, panelRef } = useAgentPickerOpen();
      return (
        <>
          <button type="button" aria-expanded={open} onClick={() => setOpen(true)}>Switch agent</button>
          <div data-testid="outside" />
          {open && (
            <div ref={panelRef}>
              <SidebarAgentPicker agents={agents} currentAgentId={null} onPick={() => setOpen(false)} />
            </div>
          )}
        </>
      );
    }
    const trigger = () => screen.getByRole("button", { name: "Switch agent" });

    /** jsdom has no PointerEvent: a pointerdown that says it is a finger. */
    const touchDown = (target: Element) => {
      const event = new Event("pointerdown", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "pointerType", { value: "touch" });
      target.dispatchEvent(event);
    };

    it("closes on a press outside and keeps a press inside", () => {
      render(<Switcher />);
      fireEvent.click(trigger());
      const panel = document.querySelector("[data-sidebar-agent-picker]")!;

      // Inside the list: a press keeps it open.
      fireEvent.pointerDown(panel);
      fireEvent.pointerDown(screen.getByRole("button", { name: "Mai" }));
      expect(panel).toBeInTheDocument();

      // Anywhere else closes it.
      fireEvent.pointerDown(screen.getByTestId("outside"));
      expect(document.querySelector("[data-sidebar-agent-picker]")).not.toBeInTheDocument();
      expect(trigger()).toHaveAttribute("aria-expanded", "false");
    });

    it("still closes on choosing an agent", () => {
      render(<Switcher />);
      fireEvent.click(trigger());
      fireEvent.pointerDown(screen.getByRole("button", { name: "Writer" }));
      fireEvent.click(screen.getByRole("button", { name: "Writer" }));
      expect(document.querySelector("[data-sidebar-agent-picker]")).not.toBeInTheDocument();
    });

    it("closes a touch outside on its click, so a scroll that starts there leaves it open", () => {
      render(<Switcher />);
      fireEvent.click(trigger());
      const outside = screen.getByTestId("outside");
      const panel = document.querySelector("[data-sidebar-agent-picker]")!;

      // A finger down outside that turns into a scroll brings no click.
      touchDown(outside);
      expect(panel).toBeInTheDocument();
      // The next press, inside, drops that wait: its click keeps the list.
      touchDown(panel);
      fireEvent.click(panel);
      expect(panel).toBeInTheDocument();

      // A tap outside closes it on its click.
      touchDown(outside);
      fireEvent.click(outside);
      expect(panel).not.toBeInTheDocument();
    });
  });

  describe("keeping keyboard focus when a picked agent's controls appear or leave", () => {
    function Harness({ searching = false }: { searching?: boolean }) {
      const [agentId, setAgentId] = useState<string | null>(null);
      const { open, setOpen, panelRef } = useAgentPickerOpen();
      const listRef = useRef<HTMLDivElement>(null);
      const pending = useRef<AgentFocusTarget | null>(null);
      const agentName = agents.find((agent) => agent.id === agentId)?.name ?? null;
      useLayoutEffect(() => {
        const target = pending.current;
        if (!target || open) return;
        pending.current = null;
        focusAfterAgentChange(listRef.current, target);
      }, [open, agentId, agentName]);
      return (
        <div ref={listRef}>
          <button type="button" data-sidebar-filter-trigger onClick={() => setOpen(true)}>Filter</button>
          <SidebarQuickFilters
            filter={DEFAULT_SIDEBAR_FILTER}
            onFilter={vi.fn()}
            unread={2}
            agentName={agentName}
            searching={searching}
            onDropAgent={() => {
              pending.current = "dropped-agent";
              setAgentId(null);
            }}
          />
          {open ? (
            <div ref={panelRef}>
              <SidebarAgentPicker
                agents={agents}
                currentAgentId={agentId}
                onPick={(id) => {
                  pending.current = id !== null ? "picked-agent" : "all-agents";
                  setAgentId(id);
                  setOpen(false);
                }}
              />
            </div>
          ) : null}
        </div>
      );
    }

    it("moves focus to the agent chip on pick, to the next filter chip on ×, and to the filter button on All agents", () => {
      render(<Harness />);
      fireEvent.click(screen.getByRole("button", { name: "Filter" }));
      fireEvent.click(screen.getByRole("button", { name: "Writer" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show all agents, not only Writer" }));

      fireEvent.click(screen.getByRole("button", { name: "Show all agents, not only Writer" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "My chats" }));

      fireEvent.click(screen.getByRole("button", { name: "Filter" }));
      fireEvent.click(screen.getByRole("button", { name: "All agents" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Filter" }));
    });

    it("falls back to the filter button when × is pressed while searching and the quick filters are hidden", () => {
      render(<Harness searching />);
      fireEvent.click(screen.getByRole("button", { name: "Filter" }));
      fireEvent.click(screen.getByRole("button", { name: "Mai" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Show all agents, not only Mai" }));

      fireEvent.click(screen.getByRole("button", { name: "Show all agents, not only Mai" }));
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Filter" }));
    });

    it("is wired into the chat list for picking, clearing × and Escape", () => {
      const source = readFileSync("src/components/sidebar/recent-chats/SidebarRecentChats.tsx", "utf8");
      expect(source).toContain("focusAfterAgentChange");
    });
  });
});
