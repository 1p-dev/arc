/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

/**
 * A call an agent confirmed instead of being refused (runtime agents/confirm, A-1126-37): the chat shows what it
 * reached and the agent's reason, so a confirmed call is never silent.
 */

afterEach(cleanup);

function renderEntry(data: Record<string, unknown>) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{ type: "agent-confirmed", severity: "info", data }}
        text="The agent confirmed reaching workspace 'Home Workspace' belongs to project Home; this chat is in project Default Project (workspace_write_file). Reason: filing the notes where Frank keeps them"
      />
    </MemoryRouter>,
  );
}

describe("a confirmed call in the chat", () => {
  it("shows the operator's own words when the entry carries them", () => {
    renderEntry({
      kind: "harness:agent-use",
      tool: "providers",
      summary: "that this would stop your agents using vendor:acct-1a2b3c4d5e",
      operatorSummary: "that this would stop your agents using vendor:pat-work",
      reason: "not for agents",
    });

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("vendor:pat-work");
    expect(notice).not.toHaveTextContent("acct-1a2b3c4d5e");
  });

  it("shows what the agent confirmed and its reason", () => {
    renderEntry({
      kind: "workspace:cross-project",
      tool: "workspace_write_file",
      summary: "reaching workspace 'Home Workspace' belongs to project Home; this chat is in project Default Project",
      reason: "filing the notes where Frank keeps them",
    });

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("Confirmed");
    expect(notice).toHaveTextContent("The agent confirmed reaching workspace 'Home Workspace'");
    expect(notice).toHaveTextContent("Reason: filing the notes where Frank keeps them");
  });

  it("falls back to the entry's own words when the data is missing", () => {
    renderEntry({});

    expect(screen.getByRole("status")).toHaveTextContent("The agent confirmed reaching workspace 'Home Workspace'");
  });
});
