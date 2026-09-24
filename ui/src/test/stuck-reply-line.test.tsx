/** @vitest-environment jsdom */

// The quiet line under a reply the runtime says has stopped moving (#778).
// It says the reply looks stuck and points at Stop; it draws nothing otherwise.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ stuck: false }));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatReplyStuck: () => state.stuck,
}));

import { StuckReplyLine } from "@/components/chat/StuckReplyLine";

afterEach(() => {
  cleanup();
  state.stuck = false;
});

describe("the stuck reply line", () => {
  it("draws nothing while the reply is moving", () => {
    const { container } = render(<StuckReplyLine />);
    expect(container).toBeEmptyDOMElement();
  });

  it("says the reply looks stuck and points at Stop", () => {
    state.stuck = true;
    render(<StuckReplyLine />);
    const line = screen.getByRole("status");
    expect(line).toHaveTextContent(/looks stuck/);
    expect(line).toHaveTextContent(/Stop/);
  });
});
