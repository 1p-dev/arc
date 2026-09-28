import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const assistantUi = vi.hoisted(() => ({
  message: {} as Record<string, unknown>,
}));

vi.mock("@assistant-ui/react", () => ({
  useMessage: () => assistantUi.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (
    selector: (state: { thread: { isRunning: boolean } }) => unknown,
  ) => selector({ thread: { isRunning: false } }),
}));

import {
  InlineSystemTimeline,
  SystemMessage,
} from "@/components/assistant-ui/thread/SystemMessage";
import {
  convertToThreadMessages,
  mapRawChatMessages,
} from "@/lib/message-converter";

// #888: the runtime's trailing context is persisted after the operator's
// message as a hidden `agent-turn-context` entry, and chat.history returns it
// with the rest of the transcript. What keeps it off the screen is the notice
// card, which draws only the types it knows and nothing for any other. These
// pin that, in both places a system entry can be drawn.

const CONTEXT = "[Active surfaces: web chat]";

function contextEntry(seq: number) {
  return {
    role: "user",
    content: `[system] ${CONTEXT}`,
    provenance: { kind: "internal_system" },
    openclawSystem: {
      type: "agent-turn-context",
      severity: "info",
      forwardToModel: true,
    },
    __openclaw: { seq },
  };
}

function textOf(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => (part as { text?: unknown }).text ?? "")
    .join("");
}

describe("the hidden trailing-context entry", () => {
  beforeEach(() => {
    assistantUi.message = {};
  });

  it("draws nothing after the operator's message it follows, and never joins its bubble", () => {
    const messages = convertToThreadMessages(
      mapRawChatMessages([
        {
          role: "user",
          content: "Is the rollout done?",
          __openclaw: { seq: 1 },
        },
        contextEntry(2),
        {
          role: "assistant",
          content: [{ type: "text", text: "Yes." }],
          __openclaw: { seq: 3 },
        },
      ]),
    );

    const operator = messages.find((message) => message.role === "user");
    expect(operator).toBeDefined();
    expect(textOf(operator as { content?: unknown })).toBe(
      "Is the rollout done?",
    );
    for (const message of messages) {
      expect(textOf(message as { content?: unknown })).not.toContain(CONTEXT);
    }

    // Folded onto the operator's row as its trailing timeline, which draws it
    // as nothing.
    const timeline = (
      operator?.metadata?.custom as { timelineAfter?: unknown[] } | undefined
    )?.timelineAfter;
    expect(timeline).toHaveLength(1);
    assistantUi.message = operator as unknown as Record<string, unknown>;
    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });

  it("draws nothing as a row of its own", () => {
    const [entry] = convertToThreadMessages(
      mapRawChatMessages([contextEntry(7)]),
    );
    expect(entry).toBeDefined();

    assistantUi.message = entry as unknown as Record<string, unknown>;
    const { container } = render(<SystemMessage />);
    expect(container).toBeEmptyDOMElement();
  });
});
