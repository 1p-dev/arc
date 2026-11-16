/** @vitest-environment jsdom */

// The "Response interrupted" badge, from the rows a transcript holds to what
// the chat draws.
//
// A Stop's notice is stored with the assistant role (runtime
// pi-embedded-runner/chat-abort-persistence.ts), after the rows of the reply it
// cut off. The converter used to merge it into that reply as one more message
// of it. The marker was dropped in the merge, so the badge was drawn from the
// notice's text inside the reply's body and showed no time, on a build whose
// stored row carried the time (mai, 2026-11-11). The badge's own tests passed
// throughout, because they hand `SystemNoticeCard` a marker directly.
//
// So every case here starts from stored rows, in the shape `chat.history` and
// the `session.message` push return them, goes through `mapRawChatMessages` and
// `convertToThreadMessages`, and is drawn by the components the thread uses:
// `SmartText` for a bubble's text, `InlineSystemTimeline` for the entries
// folded onto it, `SystemMessage` for a row of its own.

import type { Context } from "react";
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => ({
  MessageContext: null as unknown as Context<Record<string, unknown>>,
}));

vi.mock("@assistant-ui/react", async () => {
  const { createContext, useContext } = await import("react");
  harness.MessageContext = createContext<Record<string, unknown>>({});
  return { useMessage: () => useContext(harness.MessageContext) };
});
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: false } }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:dashboard:test" }),
  useChatIsCompacting: () => false,
  useChatCompactionBannerVisible: () => false,
}));

import { InlineSystemTimeline, SystemMessage } from "@/components/assistant-ui/thread/SystemMessage";
import { SmartText } from "@/components/assistant-ui/thread/smart-text";
import { formatClockTime } from "@/components/assistant-ui/thread/utils";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

type RawRow = Record<string, unknown>;

const ASKED_AT = Date.UTC(2026, 10, 11, 5, 4, 20);
/** When the stop was asked for: what the marker records. */
const STOPPED_AT = Date.UTC(2026, 10, 11, 5, 4, 29, 919);
/** When the notice's row was written, as the run unwound: later than the stop. */
const NOTICE_WRITTEN_AT = STOPPED_AT + 4_000;

const userRow = (seq: number, text: string, timestamp = ASKED_AT): RawRow => ({
  role: "user",
  timestamp,
  content: [{ type: "text", text }],
  __playerOne: { id: `entry-${seq}`, seq },
});

const replyRow = (seq: number, content: unknown[], timestamp = ASKED_AT + 3_000): RawRow => ({
  role: "assistant",
  timestamp,
  content,
  provider: "anthropic",
  model: "claude-opus-5-5",
  stopReason: "toolUse",
  usage: { input: 413, output: 380, cacheRead: 9_000, cacheWrite: 0 },
  __playerOne: { id: `entry-${seq}`, seq },
});

/** A row the runtime writes itself, as `buildGatewayInjectedAssistantMessage` shapes it. */
const injectedRow = (seq: number, text: string, timestamp: number, extra: RawRow = {}): RawRow => ({
  role: "assistant",
  timestamp,
  content: [{ type: "text", text }],
  stopReason: "stop",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
  api: "openai-responses",
  provider: "player-one",
  model: "gateway-injected",
  ...extra,
  __playerOne: { id: `entry-${seq}`, seq },
});

/** The Stop's notice, with the marker the Stop path writes. */
const stopNotice = (seq: number): RawRow =>
  injectedRow(seq, "[Response interrupted by user]", NOTICE_WRITTEN_AT, {
    idempotencyKey: "run-1:abort-notice",
    playerOneSystem: {
      type: "abort",
      severity: "info",
      forwardToModel: true,
      data: { reason: "user_stop", interruptedAt: STOPPED_AT },
    },
  });

/**
 * A turn stopped while its command ran, as the transcript holds it: the reply
 * and its tool call, the cancelled result, the empty row of the aborted model
 * call, the partial text the gateway keeps as a safety net, then the notice.
 */
const STOPPED_TURN: RawRow[] = [
  userRow(5, "Please run sleep 60 in the shell."),
  replyRow(6, [
    { type: "text", text: "Starting it now." },
    { type: "toolCall", id: "call-1", name: "exec", arguments: { command: "sleep 60" } },
  ]),
  {
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "exec",
    timestamp: STOPPED_AT + 1_000,
    content: [{ type: "text", text: "Command cancelled before it finished." }],
    __playerOne: { id: "entry-7", seq: 7 },
  },
  { ...replyRow(8, [], STOPPED_AT + 2_000), stopReason: "aborted" },
  injectedRow(9, "Starting it now.", STOPPED_AT + 3_000, {
    playerOneAbort: { aborted: true, origin: "rpc", runId: "run-1" },
  }),
  stopNotice(10),
];

type Converted = ReturnType<typeof convertToThreadMessages>[number];

function textParts(message: Converted): string[] {
  if (typeof message.content === "string") return [message.content];
  return message.content.flatMap((part) =>
    part.type === "text" && typeof (part as { text?: unknown }).text === "string" ? [(part as { text: string }).text] : [],
  );
}

/** One row as Thread.tsx lays it out: the bubble, then the entries folded onto it. */
function Row({ message }: { message: Converted }) {
  return (
    <harness.MessageContext.Provider value={message as unknown as Record<string, unknown>}>
      {message.role === "system" ? (
        <SystemMessage />
      ) : (
        <>
          <InlineSystemTimeline placement="before" />
          <div data-testid={`${message.role}-bubble`}>
            {textParts(message).map((text, index) => (
              <SmartText key={index} text={text} />
            ))}
          </div>
          <InlineSystemTimeline />
        </>
      )}
    </harness.MessageContext.Provider>
  );
}

function renderThread(mapped: ReturnType<typeof mapRawChatMessages>) {
  const messages = convertToThreadMessages(mapped);
  render(
    <>
      {messages.map((message) => (
        <Row key={message.id} message={message} />
      ))}
    </>,
  );
  return messages;
}

/** The one badge on screen, checked for its line and its time. */
function expectBadge(line: string, at: number, timeText = formatClockTime(new Date(at))) {
  const badges = screen.getAllByRole("status");
  expect(badges).toHaveLength(1);
  expect(badges[0].querySelector(".notice-text")?.textContent).toBe(line);
  const time = badges[0].querySelector("time");
  expect(time).toHaveAttribute("datetime", new Date(at).toISOString());
  expect(time?.textContent).toBe(timeText);
  return badges[0];
}

afterEach(() => cleanup());

describe("a Stop's notice is drawn from its marker, with the time the stop was asked for", () => {
  it("after a reload, when the notice follows the rows of the reply it cut off", () => {
    const messages = renderThread(mapRawChatMessages(STOPPED_TURN));

    expectBadge("Response interrupted: you stopped it", STOPPED_AT);

    // The notice is not one more message of the reply: the reply keeps its own
    // words and its own model, and the badge stands outside its body.
    const reply = messages.find((message) => message.role === "assistant");
    expect(textParts(reply as Converted)).toEqual(["Starting it now."]);
    expect((reply?.metadata?.custom as { model?: string }).model).toBe("claude-opus-5-5");
    const bubble = screen.getByTestId("assistant-bubble");
    expect(bubble).toHaveTextContent("Starting it now.");
    expect(within(bubble).queryByRole("status")).toBeNull();
  });

  it("live, when each row arrives as its own push while the chat is open", () => {
    // The session.message handler maps one pushed row at a time.
    renderThread(STOPPED_TURN.flatMap((row) => mapRawChatMessages([row])));

    expectBadge("Response interrupted: you stopped it", STOPPED_AT);
  });

  it("when the stop came before any reply, so the notice follows the person's message", () => {
    renderThread(mapRawChatMessages([userRow(5, "Please run sleep 60 in the shell."), stopNotice(6)]));

    expectBadge("Response interrupted: you stopped it", STOPPED_AT);
  });

  it("when a row an older build stored has no marker: the time is the row's own", () => {
    const stored = [...STOPPED_TURN.slice(0, 5), injectedRow(10, "[Response interrupted by user]", NOTICE_WRITTEN_AT)];

    renderThread(mapRawChatMessages(stored));

    expectBadge("Response interrupted: you stopped it", NOTICE_WRITTEN_AT);
    expect(within(screen.getByTestId("assistant-bubble")).queryByRole("status")).toBeNull();
  });
});

describe("the reply that follows a notice stays a reply", () => {
  const NEXT_REPLY_AT = NOTICE_WRITTEN_AT + 60_000;
  const nextReply = (seq: number) => replyRow(seq, [{ type: "text", text: "The command finished." }], NEXT_REPLY_AT);

  it("after a Stop, when the next run was started by an event and not by a message", () => {
    const messages = renderThread(mapRawChatMessages([...STOPPED_TURN, nextReply(11)]));

    expectBadge("Response interrupted: you stopped it", STOPPED_AT);
    const replies = messages.filter((message) => message.role === "assistant");
    expect(replies.map((message) => textParts(message))).toEqual([["Starting it now."], ["The command finished."]]);
    expect(screen.getByText("The command finished.")).toBeInTheDocument();
  });

  it("after the closer of a turn a restart cut off, whose row is the first of the pair", () => {
    // The closer (pi-embedded-runner/run/interrupted-turn.ts) follows the
    // message nobody answered. Merged with the reply after it, the pair was
    // drawn as the notice alone and the reply was not on screen.
    const cutOffAt = Date.UTC(2026, 10, 11, 14, 3, 22);
    const closer = injectedRow(
      6,
      "[Response interrupted at 2:03:22pm 11/Nov/2026 UTC: the gateway restarted before the previous run replied. " +
        "The user message above may not have been acted on. " +
        "Check whether its request was completed, and finish anything still outstanding.]",
      cutOffAt + 7 * 60_000,
      {
        playerOneSystem: {
          type: "abort",
          severity: "warn",
          forwardToModel: true,
          rollupKey: "interrupted-turn",
          data: { reason: "gateway_restart", interruptedAt: cutOffAt },
        },
      },
    );

    renderThread(mapRawChatMessages([userRow(5, "Please tidy the notes folder."), closer, nextReply(7)]));

    const badge = expectBadge("Response interrupted: the runtime restarted before a reply", cutOffAt);
    expect(badge).not.toHaveTextContent(/acted on|outstanding/);
    expect(screen.getByTestId("assistant-bubble")).toHaveTextContent("The command finished.");
  });
});
