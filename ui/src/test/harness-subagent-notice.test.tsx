/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it } from "vitest";

import { HarnessSubagentNotice } from "@/components/chat/HarnessSubagentNotice";

/**
 * Where a harness subagent's composer would be (Frank, 2026-11-21): a notice naming the harness, from its id, and
 * "the main chat" opening the harness chat that runs it. The chat is read-only, so it has no composer
 * (`pages/Index.tsx` passes `readOnly` with this as its notice).
 */

afterEach(cleanup);

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>;
}

describe("a harness subagent's notice", () => {
  it("names its harness and opens the main chat", () => {
    render(
      <MemoryRouter initialEntries={["/chat/agent/claude/subagent/harness-x"]}>
        <Routes>
          <Route
            path="*"
            element={
              <>
                <HarnessSubagentNotice harness="claude" parentSessionKey="agent:claude:acp:4f1c" />
                <Where />
              </>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText(/Claude Code doesn't let you chat with its subagents directly/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "the main chat" }));
    expect(screen.getByTestId("where").textContent).toBe("/chat/agent/claude/acp/4f1c");
  });
});
