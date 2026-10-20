/** @vitest-environment jsdom */

import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

/**
 * A command the agent confirmed itself ran (runtime agents/exec-confirm,
 * operator ruling 2026-10-20): the chat shows that it ran and the agent's
 * reason, so a confirmed delete is never silent.
 */

afterEach(cleanup);

function renderEntry(data: Record<string, unknown>) {
  return render(
    <MemoryRouter>
      <SystemNoticeCard
        system={{ type: "exec-confirmed", severity: "info", data }}
        text="The agent confirmed a recursive forced delete and it ran: rm -rf build (in /work). Reason: a clean build"
      />
    </MemoryRouter>,
  );
}

describe("a confirmed delete in the chat", () => {
  it("shows what ran and the agent's reason", () => {
    renderEntry({
      classId: "recursive-force-delete",
      command: "rm -rf build",
      cwd: "/work",
      reason: "clearing the old build before a clean one",
    });

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("Confirmed delete");
    expect(notice).toHaveTextContent("Ran rm -rf build");
    expect(notice).toHaveTextContent("Reason: clearing the old build before a clean one");
  });

  it("falls back to the entry's own words when the data is missing", () => {
    renderEntry({});

    expect(screen.getByRole("status")).toHaveTextContent("The agent confirmed a recursive forced delete and it ran");
  });
});
