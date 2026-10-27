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
});
