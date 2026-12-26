/** @vitest-environment jsdom */

// The quiet line under a reply the runtime says has stopped moving (#778).
// It says the reply looks stuck and points at Stop; it draws nothing otherwise.

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

type Queued = { kind: "message" | "session-settings"; agentRead?: boolean };
const state = vi.hoisted(() => ({ stuck: false as boolean | "starting", paused: false, queued: [] as Queued[] }));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatReplyStuck: () => state.stuck,
  useChatComposer: () => ({ queuedMessages: state.queued, isQueuePaused: state.paused }),
}));

import { StuckReplyLine } from "@/components/chat/StuckReplyLine";

afterEach(() => {
  cleanup();
  state.stuck = false;
  state.paused = false;
  state.queued = [];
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
    expect(line).toHaveTextContent(/send your message again/);
  });

  it("says a queued message goes next, and does not ask for it again", () => {
    state.stuck = true;
    state.queued = [{ kind: "message" }];
    render(<StuckReplyLine />);
    const line = screen.getByRole("status");
    expect(line).toHaveTextContent(/your queued message goes next/);
    expect(line).not.toHaveTextContent(/again/);
  });

  it("says a turn has not started yet, and points neither at Stop nor at the queue as the way on", () => {
    state.stuck = "starting";
    state.queued = [{ kind: "message" }];
    render(<StuckReplyLine />);
    const line = screen.getByRole("status");
    expect(line).toHaveTextContent("This reply looks stuck: it hasn't started yet.");
    expect(line).not.toHaveTextContent(/Press Stop|goes next/);
  });

  it("promises nothing for a paused queue, a message already read or a settings change", () => {
    state.stuck = true;
    state.paused = true;
    state.queued = [{ kind: "message" }];
    const { rerender } = render(<StuckReplyLine />);
    expect(screen.getByRole("status")).not.toHaveTextContent(/goes next/);

    state.paused = false;
    state.queued = [{ kind: "message", agentRead: true }, { kind: "session-settings" }];
    rerender(<StuckReplyLine />);
    expect(screen.getByRole("status")).not.toHaveTextContent(/goes next/);
  });
});
