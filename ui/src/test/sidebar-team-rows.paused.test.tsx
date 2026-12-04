/** @vitest-environment jsdom */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { SidebarTeamRows } from "@/components/sidebar/recent-chats/SidebarTeamRows";
import type { SessionTeam } from "@/hooks/useSessionTeam";

describe("SidebarTeamRows paused: disk badge (T-1202)", () => {
  it("shows paused: disk on a helper row whose turn is held for disk", () => {
    const team: SessionTeam = {
      rootKey: "agent:ops-manager:subagent:a2a-lead",
      depthMax: 1,
      leads: [],
      current: {
        key: "agent:ops-manager:subagent:a2a-lead",
        agentId: "ops-manager",
        childKeys: ["agent:daedalus:subagent:a2a-roller"],
        role: "root",
        depth: 0,
        displayName: "Ops lead",
        status: "running",
        rootKey: "agent:ops-manager:subagent:a2a-lead",
        lastActiveAt: null,
        messageCount: 10,
      },
      helpers: {
        active: [
          {
            key: "agent:daedalus:subagent:a2a-roller",
            agentId: "daedalus",
            parentKey: "agent:ops-manager:subagent:a2a-lead",
            childKeys: [],
            role: "child",
            depth: 1,
            displayName: "Roll 42 roller",
            status: "paused",
            pauseReason: "disk",
            rootKey: "agent:ops-manager:subagent:a2a-lead",
            lastActiveAt: null,
            messageCount: 3,
          },
        ],
        moreCount: 0,
      },
      totalHelpers: 1,
    };

    render(
      <MemoryRouter>
        <SidebarTeamRows team={team} />
      </MemoryRouter>,
    );

    const badge = screen.getByTestId("team-row-paused");
    expect(badge.textContent).toBe("paused: disk");
  });
});
