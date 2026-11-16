/** @vitest-environment jsdom */

/**
 * The agent switcher's list opens on the project picker's recessed panel.
 *
 * Operator, 2026-10-27: "make all agents panel darker (same as projects)".
 * Pinned: the panel and its rows take the shared tones (panel-tone.ts), the
 * current agent is left out, and All agents leads once an agent is chosen.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SIDEBAR_PANEL_ROW_HOVER, SIDEBAR_PANEL_TONE } from "@/components/sidebar/panel-tone";
import { SidebarAgentPicker } from "@/components/sidebar/recent-chats/SidebarAgentPicker";
import { useAgentPickerOpen } from "@/components/sidebar/recent-chats/useAgentPickerOpen";
import type { AgentEntry } from "@/monitors/agents";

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

  it("leaves out the current agent and leads with All agents once one is chosen", () => {
    const onPick = vi.fn();
    render(<SidebarAgentPicker agents={agents} currentAgentId="writer" onPick={onPick} />);
    const names = screen.getAllByRole("button").map((row) => row.textContent);
    expect(names).toEqual(["All agents", "Mai"]);
    fireEvent.click(screen.getByRole("button", { name: "All agents" }));
    expect(onPick).toHaveBeenCalledWith(null);
    fireEvent.click(screen.getByRole("button", { name: "Mai" }));
    expect(onPick).toHaveBeenCalledWith("main");
  });

  describe("closing on a press outside (operator, 2026-11-15)", () => {
    /** The sidebar's wiring: the trigger toggles, a pick closes, the list sits in the panel's ref. */
    function Switcher() {
      const { open, setOpen, triggerRef, panelRef } = useAgentPickerOpen();
      return (
        <>
          <button ref={triggerRef} type="button" aria-expanded={open} onClick={() => setOpen(!open)}>Switch agent</button>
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

    it("closes on a press outside, keeps a press inside, and leaves the trigger to its own toggle", () => {
      render(<Switcher />);
      fireEvent.click(trigger());
      const panel = document.querySelector("[data-sidebar-agent-picker]")!;

      // Inside the list: a press keeps it open.
      fireEvent.pointerDown(panel);
      fireEvent.pointerDown(screen.getByRole("button", { name: "Mai" }));
      expect(panel).toBeInTheDocument();

      // The trigger's press is its own: its click toggles it shut, not shut and open.
      fireEvent.pointerDown(trigger());
      expect(panel).toBeInTheDocument();
      fireEvent.click(trigger());
      expect(panel).not.toBeInTheDocument();

      // Anywhere else closes it.
      fireEvent.click(trigger());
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
});
