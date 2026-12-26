/** @vitest-environment jsdom */

// Several Stops in a row, from the rows a transcript holds to what the chat draws. The rows have the types and the
// order of the chat in which the operator saw four "you stopped it" boxes side by side (24 Dec 2026): every Stop had
// started the next waiting message, which was an agent's, or an agent's timer, and his chat folds both away.
//
// The converter, the thread's layout, TeamChatFold and the notices are the real ones. A stand-in draws the bubble.

import type { Context } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  MessageContext: null as unknown as Context<Record<string, unknown>>,
  messages: [] as unknown[],
  mode: "compact",
}));

vi.mock("@assistant-ui/react", async () => {
  const { createContext, useContext } = await import("react");
  h.MessageContext = createContext<Record<string, unknown>>({});
  return {
    MessagePrimitive: { Root: ({ children }: { children: React.ReactNode }) => <div>{children}</div> },
    useMessage: () => useContext(h.MessageContext),
  };
});
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean; messages: unknown[] } }) => unknown) =>
    selector({ thread: { isRunning: false, messages: h.messages } }),
}));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ request: vi.fn() }) }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ sessionKey: "agent:main:main" }),
  useChatIsCompacting: () => false,
  useChatCompactionBannerVisible: () => false,
}));
vi.mock("@/components/chat/hosted-chat-context", () => ({ useHostedChat: () => null }));
vi.mock("@/hooks/useChatTeamChatDisplay", () => ({ useChatTeamChatDisplay: () => ({ mode: h.mode, harnessChat: false }) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Front Desk" }] }));

import { InlineSystemTimeline, SystemMessage } from "@/components/assistant-ui/thread/SystemMessage";
import { TeamChatChip } from "@/components/chat/TeamChatChip";
import { TeamChatFold, TeamChatRunsProvider, useThreadRowView } from "@/components/chat/TeamChatRuns";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

type RawRow = Record<string, unknown>;
type Converted = ReturnType<typeof convertToThreadMessages>[number];

const AT = Date.UTC(2026, 11, 24, 13, 20, 0);
const at = (seq: number) => AT + seq * 10_000;
const row = (seq: number, record: RawRow): RawRow => ({ timestamp: at(seq), ...record, __playerOne: { id: `entry-${seq}`, seq } });
const words = (text: string) => [{ type: "text", text }];

const mine = (seq: number, text: string) => row(seq, { role: "user", content: words(text) });
const reply = (seq: number, text: string) =>
  row(seq, { role: "assistant", content: words(text), provider: "anthropic", model: "claude-opus-5-6", stopReason: "stop" });
/** The empty row of the reply a Stop cut off, then the Stop's notice. */
const stopped = (seq: number): RawRow[] => [
  row(seq, { role: "assistant", content: [{ type: "thinking", thinking: "" }], stopReason: "aborted" }),
  row(seq + 1, {
    role: "assistant",
    content: words("[Response interrupted by user]"),
    stopReason: "stop",
    provider: "player-one",
    model: "gateway-injected",
    playerOneSystem: { type: "abort", severity: "info", forwardToModel: true, data: { reason: "user_stop", interruptedAt: at(seq + 1) } },
  }),
];
const system = (seq: number, type: string, data?: RawRow) =>
  row(seq, {
    role: "user",
    content: "[system] For the agent.",
    provenance: { kind: "internal_system" },
    playerOneSystem: { type, severity: "info", forwardToModel: true, ...(data ? { data } : {}) },
  });
const fromAgent = (seq: number, text: string) =>
  row(seq, {
    role: "user",
    content: words(text),
    provenance: { kind: "inter_session", sourceTool: "teammate", sourceChannel: "webchat" },
    teamChat: {
      threadId: `thread-${seq}`,
      fromAgentId: "researcher",
      fromSessionKey: "agent:researcher:main",
      toAgentId: "main",
      deliveryMode: "wake",
      direction: "incoming",
    },
  });

/** Four Stops: after a reply, after two agents' messages, and after an agent's timer. */
const FOUR_STOPS: RawRow[] = [
  mine(1, "How were the December takings?"),
  reply(2, "The December takings are in."),
  ...stopped(3),
  system(5, "session-end"),
  system(6, "sidekick-mode-changed"),
  fromAgent(7, "The stock list is ready."),
  system(8, "team-chat-guidance"),
  ...stopped(9),
  fromAgent(11, "The bakery corner sold out."),
  system(12, "team-chat-guidance"),
  ...stopped(13),
  system(15, "timer-callback", { setBy: "agent", uiMessage: "Check the order" }),
  ...stopped(16),
  fromAgent(18, "The order went out."),
  reply(19, "The January order is placed."),
];

function Bubble({ message }: { message: Converted }) {
  const view = useThreadRowView(message.id as string);
  const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part as { text?: string }).text ?? "").join("");
  return (
    <div data-testid="bubble">
      {text}
      {view.chip ? <TeamChatChip tally={view.chip} placement="gutter" /> : null}
    </div>
  );
}

/** One row as Thread.tsx lays it out. */
function Row({ message }: { message: Converted }) {
  return (
    <h.MessageContext.Provider value={message as unknown as Record<string, unknown>}>
      {message.role === "system" ? (
        <SystemMessage />
      ) : (
        <>
          {message.role === "user" ? <InlineSystemTimeline placement="before" /> : null}
          <TeamChatFold>
            <Bubble message={message} />
          </TeamChatFold>
          <InlineSystemTimeline />
        </>
      )}
    </h.MessageContext.Provider>
  );
}

function renderChat(rows: RawRow[], mode = "compact") {
  h.mode = mode;
  const messages = convertToThreadMessages(mapRawChatMessages(rows));
  h.messages = messages;
  render(
    <TeamChatRunsProvider sessionKey="agent:main:main" agentId="main">
      {messages.map((message) => (
        <Row key={message.id} message={message} />
      ))}
    </TeamChatRunsProvider>,
  );
}

/** What is on screen from top to bottom: each bubble's words, and each notice as its line and the seconds since `AT`. */
const onScreen = () =>
  [...document.querySelectorAll('[data-testid="bubble"], [role="status"]')].map((element) => {
    if (element.getAttribute("data-testid")) return element.firstChild?.textContent;
    const time = element.querySelector("time")?.getAttribute("datetime");
    return `${element.querySelector(".notice-text")?.textContent}${time ? ` @${(Date.parse(time) - AT) / 1000}` : ""}`;
  });
const STOPPED = "Response interrupted: you stopped it";

afterEach(() => cleanup());

describe("several Stops in a row", () => {
  it("read as one, with the time of the latest, while the agents' messages between them are folded", () => {
    renderChat(FOUR_STOPS);

    expect(onScreen()).toEqual([
      "How were the December takings?",
      "The December takings are in.",
      `${STOPPED} @170`,
      "The January order is placed.",
    ]);
  });

  it("stand under their own messages again once the operator opens those, and fold back", () => {
    renderChat(FOUR_STOPS);
    const chip = () => screen.getByRole("button", { name: /3 / });

    fireEvent.click(chip());
    expect(onScreen()).toEqual([
      "How were the December takings?",
      "The December takings are in.",
      `${STOPPED} @40`,
      "The stock list is ready.",
      `${STOPPED} @100`,
      "The bakery corner sold out.",
      // The timer between the last two Stops is the agent's own, which the chat never draws.
      `${STOPPED} @170`,
      "The order went out.",
      "The January order is placed.",
    ]);

    fireEvent.click(chip());
    expect(screen.getAllByRole("status")).toHaveLength(1);
  });

  it("stay apart when a message the chat shows stands between them", () => {
    renderChat([mine(1, "Leave out the bakery corner."), ...stopped(2), mine(4, "Sorry, keep it in."), ...stopped(5)]);

    expect(onScreen()).toEqual(["Leave out the bakery corner.", `${STOPPED} @30`, "Sorry, keep it in.", `${STOPPED} @60`]);
  });

  it("stay two notices beside a restart, which is another fact", () => {
    renderChat([mine(1, "Order the flour."), ...stopped(2), system(4, "gateway-restart")]);

    // By the notice surface and not by role: a restart's notice has none.
    const notices = [...document.querySelectorAll("[data-notice]")].map((element) => element.textContent);
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain(STOPPED);
    expect(notices[1]).toContain("The runtime restarted mid-response");
  });

  it("read as one where no message stands above them, and each notice is a row of its own", () => {
    renderChat([...stopped(1), ...stopped(3), reply(5, "Good morning.")]);

    expect(onScreen()).toEqual([`${STOPPED} @40`, "Good morning."]);
  });
});
