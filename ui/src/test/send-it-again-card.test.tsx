/** @vitest-environment jsdom */

// Restart notices that ask the person to do something stay visible when a later
// restart notice arrives right after them, while passive restart notices still
// fold into the latest on either side, in both Compact and Full modes.

import { cleanup, render } from "@testing-library/react";
import type { Context } from "react";
import { MemoryRouter } from "react-router-dom";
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
vi.mock("@/hooks/useChatTeamChatDisplay", () => ({
  useChatTeamChatDisplay: () => ({ mode: h.mode, harnessChat: false }),
}));
vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Front Desk" }],
  useConnectedModels: () => ({ models: [], providers: [], loading: false }),
}));

import { InlineSystemTimeline, SystemMessage } from "@/components/assistant-ui/thread/SystemMessage";
import { TeamChatChip } from "@/components/chat/TeamChatChip";
import { TeamChatFold, TeamChatRunsProvider, useThreadRowView } from "@/components/chat/TeamChatRuns";
import { ChatModelProvider } from "@/contexts/ChatModelContext";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

type RawRow = Record<string, unknown>;
type Converted = ReturnType<typeof convertToThreadMessages>[number];

const AT = Date.UTC(2026, 11, 25, 8, 0, 0);
const at = (seq: number) => AT + seq * 10_000;
const row = (seq: number, record: RawRow): RawRow => ({
  timestamp: at(seq),
  ...record,
  __playerOne: { id: `entry-${seq}`, seq },
});
const words = (text: string) => [{ type: "text", text }];

const mine = (seq: number, text: string) => row(seq, { role: "user", content: words(text) });
const reply = (seq: number, text: string) =>
  row(seq, {
    role: "assistant",
    content: words(text),
    provider: "sample-provider",
    model: "sample-model",
    stopReason: "stop",
  });
const system = (seq: number, type: string, data?: RawRow) =>
  row(seq, {
    role: "user",
    content: "[system] For the agent.",
    provenance: { kind: "internal_system" },
    playerOneSystem: { type, severity: "warn", forwardToModel: true, ...(data ? { data } : {}) },
  });
const drainRefusal = (
  seq: number,
  attempt: { drainCause?: "stop" | "restart"; messageHeld?: boolean; nothingRan?: boolean },
  title: string,
  message: string,
) =>
  system(seq, "gateway-restart", {
    rawError: "Gateway is draining",
    modelFailure: {
      reason: "gateway_restarting",
      title,
      message,
      action: { label: "Back to the chat", path: "/" },
      attempts: [
        {
          provider: "sample-provider",
          model: "sample-model",
          error: "Gateway is draining",
          reason: "gateway_restarting",
          ...attempt,
        },
      ],
      availableProviders: [],
    },
  });

const SEND_IT_AGAIN_COPY =
  "It can't take new messages right now. Nothing is wrong with the model or the account. Send it again when Arc is running.";
const UNCERTAIN_COPY =
  "It can't take new messages right now. Nothing is wrong with the model or the account. If no answer comes once Arc is running again, send it again.";
const KEPT_COPY =
  "It can't take new messages right now. Nothing is wrong with the model or the account. Your message is kept. Arc will answer it when it is running again.";

function Bubble({ message }: { message: Converted }) {
  const view = useThreadRowView(message.id as string);
  const text =
    typeof message.content === "string"
      ? message.content
      : message.content.map((part) => (part as { text?: string }).text ?? "").join("");
  return (
    <div data-testid="bubble">
      {text}
      {view.chip ? <TeamChatChip tally={view.chip} placement="gutter" /> : null}
    </div>
  );
}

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

function renderChat(rows: RawRow[], mode: "compact" | "show") {
  h.mode = mode;
  const messages = convertToThreadMessages(mapRawChatMessages(rows));
  h.messages = messages;
  render(
    <MemoryRouter>
      <ChatModelProvider agentId="main">
        <TeamChatRunsProvider sessionKey="agent:main:main" agentId="main">
          {messages.map((message) => (
            <Row key={message.id} message={message} />
          ))}
        </TeamChatRunsProvider>
      </ChatModelProvider>
    </MemoryRouter>,
  );
}

const noticeTexts = () =>
  [...document.querySelectorAll("[data-notice]")].map((element) =>
    (element.textContent ?? "").replace(/\s+/g, " ").trim(),
  );

afterEach(() => cleanup());

describe.each(["compact", "show"] as const)("restart cards that ask for action (%s mode)", (mode) => {
  it("keeps a Send-it-again card visible when a later restart notice follows it", () => {
    renderChat(
      [
        mine(1, "Add the lease figures to the draft."),
        drainRefusal(
          2,
          { drainCause: "stop", nothingRan: true, messageHeld: false },
          "Arc is stopping",
          SEND_IT_AGAIN_COPY,
        ),
        system(3, "gateway-restart"),
      ],
      mode,
    );

    const notices = noticeTexts();
    expect(notices).toHaveLength(2);
    expect(notices[0]).toContain("Arc is stopping");
    expect(notices[0]).toContain("Send it again when Arc is running.");
    expect(notices[1]).toContain("The runtime restarted mid-response");
  });

  it("keeps two action-asking cards in a row and folds passive notices on either side", () => {
    renderChat(
      [
        mine(1, "Check the figures."),
        reply(2, "Checking now."),
        system(3, "gateway-restart", { interruptedBy: "stop" }),
        system(4, "gateway-restart"),
        drainRefusal(
          5,
          { drainCause: "stop", nothingRan: true, messageHeld: false },
          "Arc is stopping",
          SEND_IT_AGAIN_COPY,
        ),
        drainRefusal(6, { drainCause: "restart", nothingRan: true }, "Arc is restarting", UNCERTAIN_COPY),
        system(7, "gateway-restart", { interruptedBy: "stop" }),
        system(8, "gateway-restart"),
      ],
      mode,
    );

    const notices = noticeTexts();
    expect(notices).toHaveLength(4);
    expect(notices[0]).toContain("The runtime restarted mid-response");
    expect(notices[1]).toContain("Send it again when Arc is running.");
    expect(notices[2]).toContain("If no answer comes once Arc is running again, send it again.");
    expect(notices[3]).toContain("The runtime restarted mid-response");
  });

  it("still folds a kept-message card into a later restart notice", () => {
    renderChat(
      [
        mine(1, "Send the final report."),
        drainRefusal(2, { drainCause: "restart", nothingRan: true, messageHeld: true }, "Arc is restarting", KEPT_COPY),
        system(3, "gateway-restart"),
      ],
      mode,
    );

    const notices = noticeTexts();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("The runtime restarted mid-response");
    expect(notices[0]).not.toContain("Your message is kept");
  });

  it("keeps failed-resume, recovery-stopped, and expired-resume notices visible before a later restart", () => {
    renderChat(
      [
        mine(1, "Resume the build."),
        system(2, "gateway-restart", { interruptedBy: "stop" }),
        system(3, "gateway-restart", { resumeFailed: true, rawError: "Backend unavailable" }),
        system(4, "gateway-restart"),
      ],
      mode,
    );

    const failedNotices = noticeTexts();
    expect(failedNotices).toHaveLength(2);
    expect(failedNotices[0]).toContain("resuming this response failed");
    expect(failedNotices[0]).toContain("Retry");
    expect(failedNotices[1]).toContain("The runtime restarted mid-response");

    cleanup();

    renderChat(
      [
        mine(1, "Resume the build."),
        system(2, "gateway-restart", { interruptedBy: "stop" }),
        system(3, "gateway-restart", { restartCount: 4, recoveryStopped: true }),
        system(4, "gateway-restart"),
      ],
      mode,
    );
    const stoppedNotices = noticeTexts();
    expect(stoppedNotices).toHaveLength(2);
    expect(stoppedNotices[0]).toContain("Send a message to continue");
    expect(stoppedNotices[1]).toContain("The runtime restarted mid-response");

    cleanup();

    renderChat(
      [
        mine(1, "Resume the build."),
        system(2, "gateway-restart", { interruptedBy: "stop" }),
        system(3, "gateway-restart", { restartCount: 1, resumeExpired: true }),
        system(4, "gateway-restart"),
      ],
      mode,
    );
    const expiredNotices = noticeTexts();
    expect(expiredNotices).toHaveLength(2);
    expect(expiredNotices[0]).toContain("was not resumed automatically");
    expect(expiredNotices[0]).toContain("Send a message to continue");
    expect(expiredNotices[1]).toContain("The runtime restarted mid-response");
  });
});
