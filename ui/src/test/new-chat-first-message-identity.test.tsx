/** @vitest-environment jsdom */

/**
 * #837: the operator's first message in a new chat must stay the same bubble
 * when its transcript echo lands.
 *
 * The runtime writes a turn's own system entries (the Sidekick lines) just
 * before the turn's input, stamped with the same client id. On a chat's first
 * turn nothing sits above them to fold onto, so they used to take list slots
 * of their own ahead of the operator's message. assistant-ui keys the thread's
 * rows by POSITION, so the optimistic bubble at slot 0 was unmounted and a new
 * one mounted at slot 2 about a second after the send: the bubble vanished and
 * bounced back in, and the "Thinking" row below it was rebuilt too. Measured on
 * mai on 2026-09-25: the bubble's DOM node and its id
 * (`msg-client-<id>` -> `msg-client-<id>~<entry id>`) both changed when the
 * durable rows were committed.
 *
 * What is under test is the real converter feeding the thread's real list
 * (since 2026-10-08 the keyed `ThreadMessageList`, which keeps a row by its
 * message id; assistant-ui's position-keyed list is no longer drawn): the
 * bubble component must mount once across the hand-off.
 */

import { useEffect } from "react";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type ThreadMessageLike as AuiThreadMessageLike,
} from "@assistant-ui/react";
import { ThreadMessageList } from "@/components/assistant-ui/thread/ThreadMessageList";
import { buildOptimisticUserMessage } from "@/hooks/useChatSync";
import {
  convertToThreadMessages,
  mapRawChatMessages,
  type RawChatMessage,
  type UiSystemTimelineEntry,
} from "@/lib/message-converter";

const CLIENT_ID = "ab5f6feb-cf50-4eaf-839f-59aeaa2020cd";
const TEXT = "jump probe, please reply ok";
const SENT_AT = Date.parse("2026-09-25T00:20:51.993Z");

/** A Sidekick line as the runtime stores it: a user-role row with typed system
 *  meta, written for the turn and carrying that turn's client id. */
function sidekickLine(id: string, seq: number, line: string): Record<string, unknown> {
  return {
    role: "user",
    content: `[system] [${line}]`,
    timestamp: SENT_AT + seq,
    playerOneSystem: {
      type: "sidekick-mode-changed",
      severity: "info",
      rollupKey: `sidekick-mode:${id}`,
      data: { line },
    },
    __playerOne: { id, seq, ts: SENT_AT + seq, clientMessageId: CLIENT_ID },
  };
}

/** The first turn's durable rows, in the order the transcript holds them. */
function firstTurnDurableRows(): RawChatMessage[] {
  return mapRawChatMessages([
    sidekickLine("08b2fd16", 3, "Sidekick in a browser"),
    sidekickLine("cf210414", 4, "Sidekick on a computer"),
    {
      role: "user",
      content: [{ type: "text", text: TEXT }],
      timestamp: SENT_AT + 5,
      __playerOne: { id: "60a7cfd2", seq: 5, ts: SENT_AT + 5, turnNo: 1, clientMessageId: CLIENT_ID },
    },
  ]);
}

const identityConvertMessage = (message: AuiThreadMessageLike): AuiThreadMessageLike => message;

/** The external store publishes new messages to the thread list after the
 *  render that received them, so let that update land before asserting. */
const settle = () => act(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
});

let userBubbleMounts = 0;

function UserBubble() {
  useEffect(() => {
    userBubbleMounts += 1;
  }, []);
  return <div data-testid="user-bubble" />;
}

function AssistantRow() {
  return <div data-testid="assistant-row" />;
}

function SystemRow() {
  return <div data-testid="system-row" />;
}

function Harness({ rows }: { rows: RawChatMessage[] }) {
  const runtime = useExternalStoreRuntime({
    messages: convertToThreadMessages(rows) as unknown as AuiThreadMessageLike[],
    // The reply is on its way: assistant-ui adds its "Thinking" placeholder
    // after the operator's message, as it does in the live chat.
    isRunning: true,
    convertMessage: identityConvertMessage,
    onNew: async () => {},
  });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadMessageList
        components={{ UserMessage: UserBubble, AssistantMessage: AssistantRow, SystemMessage: SystemRow }}
      />
    </AssistantRuntimeProvider>
  );
}

describe("a new chat's first message across its transcript echo (#837)", () => {
  beforeEach(() => {
    userBubbleMounts = 0;
  });
  afterEach(() => cleanup());

  it("keeps the optimistic bubble's identity and position when the turn's system entries land ahead of it", () => {
    const optimistic = convertToThreadMessages([buildOptimisticUserMessage(CLIENT_ID, TEXT)]);
    const durable = convertToThreadMessages(firstTurnDurableRows());

    expect(optimistic.map((message) => message.id)).toEqual([`msg-client-${CLIENT_ID}`]);
    expect(durable.map((message) => [message.role, message.id])).toEqual([
      ["user", `msg-client-${CLIENT_ID}`],
    ]);
    const before = durable[0].metadata?.custom?.timelineBefore as UiSystemTimelineEntry[] | undefined;
    // The entries keep their own, distinct identities (they are React keys).
    expect(before?.map((entry) => entry.id)).toEqual(["msg-seq-3", "msg-seq-4"]);
    expect(before?.map((entry) => (entry.custom?.system as { type?: string } | undefined)?.type)).toEqual([
      "sidekick-mode-changed",
      "sidekick-mode-changed",
    ]);
  });

  it("does not remount the operator's bubble or the thinking row when the durable rows replace the preview", async () => {
    const { rerender } = render(<Harness rows={[buildOptimisticUserMessage(CLIENT_ID, TEXT)]} />);
    await settle();
    const bubble = screen.getByTestId("user-bubble");
    const thinking = screen.getByTestId("assistant-row");
    expect(userBubbleMounts).toBe(1);

    rerender(<Harness rows={firstTurnDurableRows()} />);
    await settle();

    expect(screen.getAllByTestId("user-bubble")).toHaveLength(1);
    expect(screen.getByTestId("user-bubble")).toBe(bubble);
    expect(screen.getByTestId("assistant-row")).toBe(thinking);
    expect(screen.queryByTestId("system-row")).toBeNull();
    expect(userBubbleMounts).toBe(1);
  });

  it("leaves a leading entry that belongs to no following message in its own row", () => {
    // Nothing to join yet (the operator's row has not landed, and no preview
    // exists in this tab): the entries keep today's standalone rows.
    const rows = firstTurnDurableRows().slice(0, 2);
    expect(convertToThreadMessages(rows).map((message) => [message.role, message.id])).toEqual([
      ["system", "msg-seq-3"],
      ["system", "msg-seq-4"],
    ]);

    // An entry of a different turn, or one with no client id, is not the
    // operator message's own, so it keeps its row ahead of that message.
    const [, , operatorRow] = firstTurnDurableRows();
    const unrelated: RawChatMessage = {
      role: "user",
      content: "[system] notice",
      system: { type: "restart", severity: "info" },
      messageId: "e1",
      transcriptSeqs: [2],
    };
    expect(convertToThreadMessages([unrelated, operatorRow]).map((message) => [message.role, message.id])).toEqual([
      ["system", "msg-seq-2"],
      ["user", `msg-client-${CLIENT_ID}`],
    ]);
  });
});
