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
  AGENT_AUDIO_AUTOPLAY_GROUP,
  getLatestAutoplaySourcesByGroup,
} from "@/lib/chat-audio-autoplay";
import {
  convertToThreadMessages,
  mapRawChatMessages,
} from "@/lib/message-converter";

// #888: the runtime's trailing context is persisted after the operator's
// message as a hidden `agent-turn-context` entry, and chat.history returns it
// with the rest of the transcript. The converter drops it (it is for the model
// alone), and the notice card, which draws only the types it knows, would draw
// nothing for it anyway. These pin both.

const CONTEXT = "[Active surfaces: web chat]";

function contextEntry(seq: number) {
  return {
    role: "user",
    content: `[system] ${CONTEXT}`,
    provenance: { kind: "internal_system" },
    playerOneSystem: {
      type: "agent-turn-context",
      severity: "info",
      forwardToModel: true,
    },
    __playerOne: { seq },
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
          __playerOne: { seq: 1 },
        },
        contextEntry(2),
        {
          role: "assistant",
          content: [{ type: "text", text: "Yes." }],
          __playerOne: { seq: 3 },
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

    // Not even folded onto the operator's row: the timeline after it is empty.
    const timeline = (
      operator?.metadata?.custom as { timelineAfter?: unknown[] } | undefined
    )?.timelineAfter;
    expect(timeline ?? []).toHaveLength(0);
    assistantUi.message = operator as unknown as Record<string, unknown>;
    const { container } = render(<InlineSystemTimeline />);
    expect(container).toBeEmptyDOMElement();
  });

  it("is no row of its own", () => {
    expect(convertToThreadMessages(mapRawChatMessages([contextEntry(7)]))).toEqual([]);
  });

  it("draws nothing if a system row of its type ever reaches the card", () => {
    const [entry] = mapRawChatMessages([contextEntry(8)]);
    assistantUi.message = {
      role: "system",
      content: CONTEXT,
      metadata: { custom: { system: entry.system } },
    };
    const { container } = render(<SystemMessage />);
    expect(container).toBeEmptyDOMElement();
  });
});

// Speak back on the web chat, as chat.history returned it on mai on
// 2026-10-02: the run writes a second trailing-context copy after `audio_say`
// has spoken (without the "call audio_say first" block, #748), so the copy sits
// between the call and the reply text that follows it. It must not cut the
// reply in two: two rows drew the spoken words twice (the player's row adds
// them when its row holds no reply text) and made the text-only row the newest
// assistant row, which left the clip with no autoplay target.
describe("a trailing-context copy written in the middle of a reply", () => {
  const SPOKEN = "Yes, your voice message came through clearly.";
  const SRC = "workspace://voice-workspace/audio/clip.mp3";
  const AUDIO_TAG = `<audio controls data-compact="1" data-autoplay="1" src="${SRC}"></audio>`;

  function speakBackTurn() {
    return mapRawChatMessages([
      { role: "user", content: "Can you hear me?", __playerOne: { seq: 1 } },
      contextEntry(2),
      {
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "call-say",
            name: "audio_say",
            arguments: { text: SPOKEN },
          },
        ],
        __playerOne: { seq: 3 },
      },
      {
        role: "toolResult",
        toolCallId: "call-say",
        toolName: "audio_say",
        content: [{ type: "text", text: JSON.stringify({ audioTag: AUDIO_TAG }) }],
        isError: false,
        __playerOne: { seq: 4 },
      },
      contextEntry(5),
      {
        role: "assistant",
        content: [{ type: "text", text: SPOKEN }],
        __playerOne: { seq: 6 },
      },
    ]);
  }

  it("draws the reply as one row with one player and the words once", () => {
    const messages = convertToThreadMessages(speakBackTurn());
    const assistants = messages.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(1);

    const texts = (assistants[0].content as readonly { type: string; text?: string }[])
      .filter((part) => part.type === "text")
      .map((part) => part.text ?? "");
    expect(texts.filter((text) => text.includes("<audio"))).toHaveLength(1);
    expect(texts.join("\n").split(SPOKEN)).toHaveLength(2);
    for (const message of messages) {
      expect(textOf(message as { content?: unknown })).not.toContain(CONTEXT);
    }
  });

  it("keeps the clip on the newest assistant row, so it is the autoplay target", () => {
    const messages = convertToThreadMessages(speakBackTurn());
    expect(getLatestAutoplaySourcesByGroup(messages as never)[AGENT_AUDIO_AUTOPLAY_GROUP]).toEqual([SRC]);
  });
});
