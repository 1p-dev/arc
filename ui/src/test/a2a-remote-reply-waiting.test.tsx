/** @vitest-environment jsdom */

// The quiet wait in a chat with an agent on another installation.
//
// Two facts decide it and both are needed. The transcript says whose turn it is;
// the runtime's reply window says whether an answer is still expected, because
// Stop writes nothing into the chat and nothing fires when the window passes.
// The cases that BITE are the two the transcript alone gets wrong: a stopped
// chat and an old unanswered one must not say "waiting" for ever.

import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  cancel: vi.fn(),
  waitingFor: null as string | null,
  threadIsRunning: false,
}));

vi.mock("@assistant-ui/react", () => {
  const Passthrough = ({ children }: { children?: ReactNode }) => <>{children}</>;
  const Cancel = ({ children, ...props }: { children?: ReactNode; className?: string; "aria-label"?: string }) => (
    <button type="button" onClick={() => state.cancel()} {...props}>
      {children}
    </button>
  );
  return {
    ComposerPrimitive: new Proxy({}, { get: (_target, key) => (key === "Cancel" ? Cancel : Passthrough) }),
    AttachmentPrimitive: new Proxy({}, { get: () => Passthrough }),
  };
});

vi.mock("@assistant-ui/store", () => ({
  useAui: () => ({}),
  useAuiState: (select: (s: unknown) => unknown) =>
    select({ thread: { isRunning: state.threadIsRunning, messages: [] }, composer: { isEmpty: true } }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ isQueuePaused: false, queuedMessages: [], queuedCount: 0 }),
  useChatIsCompacting: () => false,
  useChatUploadProgress: () => ({ active: false }),
  useChatRemoteReplyWaiting: () => state.waitingFor,
}));

vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));

vi.mock("@/components/chat/ComposerActionTooltip", () => ({
  ComposerActionTooltip: ({ children }: { children: ReactNode }) => children,
}));

import { SendOrCancel } from "@/components/assistant-ui/thread/composer";
import { RemoteReplyWaitingLine } from "@/components/chat/RemoteReplyWaitingLine";
import { lastMessageAwaitsRemoteReply, useRemoteReplyWaiting } from "@/hooks/useRemoteReplyWaiting";
import type { RawChatMessage } from "@/lib/message-converter";

const person = (text: string): RawChatMessage => ({ role: "user", content: text });
const reply = (text: string): RawChatMessage => ({ role: "assistant", content: text });
const delivery = (a2aDelivery: string): RawChatMessage => ({
  role: "system",
  content: "That message did not reach the other instance: socket hang up",
  system: { type: "a2a-delivery-failed", severity: "warn", data: { a2aDelivery } },
});
const notice = (type: string): RawChatMessage => ({
  role: "system",
  content: "something else happened",
  system: { type, severity: "info" },
});

beforeEach(() => {
  vi.clearAllMocks();
  state.waitingFor = null;
  state.threadIsRunning = false;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("whose turn the transcript says it is", () => {
  it("waits on the person's message and stops on a reply", () => {
    expect(lastMessageAwaitsRemoteReply([])).toBe(false);
    expect(lastMessageAwaitsRemoteReply([reply("hello"), person("are the numbers ready?")])).toBe(true);
    expect(lastMessageAwaitsRemoteReply([person("are the numbers ready?"), reply("yes")])).toBe(false);
  });

  it("stops on a line saying the message did not go through, in either state", () => {
    expect(lastMessageAwaitsRemoteReply([person("hello?"), delivery("failed")])).toBe(false);
    expect(lastMessageAwaitsRemoteReply([person("hello?"), delivery("unknown")])).toBe(false);
  });

  it("reads past an entry that answers nothing, the two retired states included", () => {
    expect(lastMessageAwaitsRemoteReply([person("hello?"), delivery("pending")])).toBe(true);
    expect(lastMessageAwaitsRemoteReply([person("hello?"), delivery("recovered")])).toBe(true);
    expect(lastMessageAwaitsRemoteReply([person("hello?"), notice("connection-status")])).toBe(true);
    // And past one to the reply behind it.
    expect(lastMessageAwaitsRemoteReply([person("hello?"), reply("yes"), notice("connection-status")])).toBe(false);
  });
});

describe("whether an answer is still expected", () => {
  const waitingWith = (props: { remoteAgent?: boolean; repliesAllowedUntil: number | null }) =>
    renderHook(
      (current: { remoteAgent?: boolean; repliesAllowedUntil: number | null }) =>
        useRemoteReplyWaiting({
          remoteAgent: current.remoteAgent ?? true,
          messages: [person("are the numbers ready?")],
          repliesAllowedUntil: current.repliesAllowedUntil,
        }),
      { initialProps: props },
    );

  it("waits while the window is open", () => {
    expect(waitingWith({ repliesAllowedUntil: Date.now() + 60_000 }).result.current).toBe(true);
  });

  // THE TWO THAT BITE.
  it("does not wait once Stop has closed the window, though the transcript has not changed", () => {
    const { result, rerender } = waitingWith({ repliesAllowedUntil: Date.now() + 60_000 });
    expect(result.current).toBe(true);
    rerender({ repliesAllowedUntil: null });
    expect(result.current).toBe(false);
  });

  it("stops waiting when the window passes, on its own timer", () => {
    vi.useFakeTimers();
    const { result } = waitingWith({ repliesAllowedUntil: Date.now() + 60_000 });
    expect(result.current).toBe(true);
    act(() => {
      vi.advanceTimersByTime(60_001);
    });
    expect(result.current).toBe(false);
  });

  it("never waits on a window that passed before the chat was opened", () => {
    expect(waitingWith({ repliesAllowedUntil: Date.now() - 1 }).result.current).toBe(false);
  });

  it("control: a local agent's chat never waits, whatever its session carries", () => {
    expect(waitingWith({ remoteAgent: false, repliesAllowedUntil: Date.now() + 60_000 }).result.current).toBe(false);
  });
});

describe("what the person sees", () => {
  it("draws one quiet line naming the agent, and nothing when nobody is waited for", () => {
    const { container, rerender } = render(<RemoteReplyWaitingLine />);
    expect(container).toBeEmptyDOMElement();

    state.waitingFor = "Acme Researcher";
    rerender(<RemoteReplyWaitingLine />);
    expect(screen.getByRole("status")).toHaveTextContent("Waiting for Acme Researcher");
  });

  it("offers Stop from the wait, with no run, and the press reaches the cancel", () => {
    state.waitingFor = "Acme Researcher";
    render(<SendOrCancel onSend={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "Stop reply" }));
    expect(state.cancel).toHaveBeenCalledTimes(1);
  });

  it("control: offers no Stop in an idle chat that waits for nobody", () => {
    render(<SendOrCancel onSend={() => {}} />);
    expect(screen.queryByRole("button", { name: "Stop reply" })).toBeNull();
  });
});
