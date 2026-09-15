/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionGroupMemberRow } from "@/monitors/hooks";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mia" }],
}));

const { MemberDetail, summarise } = await import("@/components/chat/AgentSlider");

const AGENT = { id: "main", name: "Mia", isDefault: false } as never;

function row(overrides: Partial<SessionGroupMemberRow>): SessionGroupMemberRow {
  return {
    key: "agent:main:subagent:helper",
    agentId: "main",
    childKeys: [],
    role: "child",
    depth: 1,
    ...overrides,
  };
}

afterEach(cleanup);

describe("a helper chat's popup leads with the title the spawner gave it", () => {
  it("shows the title over the description, and drops the spawn label", () => {
    const member = row({
      displayName: "Working on UI",
      description: "Rebuilding the settings page so it loads without a flash.",
      label: "team-chat-main-9535a455",
    });
    render(<MemberDetail member={{ m: member, agent: AGENT, name: "Mia", isParent: false, ...summarise(member, false) }} now={0} />);

    expect(screen.getByText("Working on UI")).toBeTruthy();
    expect(screen.getByText("Rebuilding the settings page so it loads without a flash.")).toBeTruthy();
    // The machine handle is not a name, so it is not shown once there is one.
    expect(screen.queryByText("team-chat-main-9535a455")).toBeNull();
  });

  it("falls back to the spawn label when nobody titled the chat", () => {
    const member = row({ label: "team-chat-main-9535a455" });
    expect(summarise(member, false)).toMatchObject({ summary: "team-chat-main-9535a455" });
  });

  it("shows nothing extra when there is no description", () => {
    const member = row({ displayName: "Working on UI" });
    expect(summarise(member, false).description).toBeUndefined();
  });
});
