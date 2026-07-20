import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const assistantUi = vi.hoisted(() => ({
  message: {} as Record<string, unknown>,
}));

vi.mock("@assistant-ui/react", () => ({
  useMessage: () => assistantUi.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: false } }),
}));

import { InlineSystemTimeline } from "@/components/assistant-ui/thread/SystemMessage";

describe("InlineSystemTimeline", () => {
  beforeEach(() => {
    assistantUi.message = {};
  });

  it("renders a folded model marker from its containing message row", () => {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-11",
              content: "",
              createdAt: new Date(0),
              custom: {
                modelChange: {
                  provider: "anthropic",
                  modelId: "claude-opus-4-8",
                  thinkingLevel: "high",
                },
              },
            },
          ],
        },
      },
    };

    render(<InlineSystemTimeline />);

    expect(screen.getByTitle(/anthropic\/claude-opus-4-8/)).toHaveTextContent("Switched to");
    expect(screen.getByText("claude-opus-4-8")).toBeInTheDocument();
    expect(screen.getByText("High")).toBeInTheDocument();
  });

  it("renders a folded gateway restart notice", () => {
    assistantUi.message = {
      metadata: {
        custom: {
          timelineAfter: [
            {
              id: "msg-seq-12",
              content: "The gateway restarted while this conversation was mid-response.",
              createdAt: new Date(0),
              custom: {
                system: { type: "gateway-restart", severity: "warn" },
              },
            },
          ],
        },
      },
    };

    render(<InlineSystemTimeline />);

    expect(
      screen.getByText("The gateway restarted mid-response, the agent is aware of the situation"),
    ).toBeInTheDocument();
  });

  it("renders nothing when the row has no folded timeline", () => {
    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });
});
