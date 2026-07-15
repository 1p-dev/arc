import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const assistantUi = vi.hoisted(() => ({
  message: {} as Record<string, unknown>,
}));

vi.mock("@assistant-ui/react", () => ({
  useMessage: () => assistantUi.message,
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

  it("renders nothing when the row has no folded timeline", () => {
    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });
});
