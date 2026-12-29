/** @vitest-environment jsdom */

/**
 * A new turn must not remount what the thread already shows.
 *
 * Measured on mai on 2026-10-08 (private-repo/1p/plans/ui-cards/, open item
 * 1): a plain "reply ok" removed all six card mounts in a chat 301 ms after it
 * was sent and drew them again, so anything typed into an open card was lost.
 * The cause was the thread list: assistant-ui keys its rows by position, and
 * the chat's end-anchored window (lib/message-window.ts) slides by a row for
 * every row appended, so every row was handed a different message.
 *
 * Under test is the chat's own pipeline: the real window, the real converter,
 * the real assistant-ui external store, the thread's keyed list and the real
 * AssistantMessage drawing a `ui_show` call through its ui-card segment. The
 * card mount is a stand-in holding an uncontrolled input, so its DOM node, its
 * mount count and what was typed into it are what the assertions read.
 */

import { useEffect, useMemo } from "react";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type ThreadMessageLike as AuiThreadMessageLike,
} from "@assistant-ui/react";
import { buildOptimisticUserMessage } from "@/hooks/useChatSync";
import { convertToThreadMessages, type RawChatMessage } from "@/lib/message-converter";
import { INITIAL_WINDOW, sliceTailWindow } from "@/lib/message-window";
import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { ThreadMessageList, type ThreadRowComponents } from "@/components/assistant-ui/thread/ThreadMessageList";
import { resetSequencesForTest } from "@/lib/progress-line-motion";

const mounts = vi.hoisted(() => ({ card: new Map<string, number>(), reply: 0 }));

vi.mock("@/components/ui-cards/chat/UiCardEntry", async (importOriginal) => {
  const { useEffect: useMountEffect } = await import("react");
  return {
    // The thread asks the real reader whether a call's result names a card.
    readUiId: (await importOriginal<typeof import("@/components/ui-cards/chat/UiCardEntry")>()).readUiId,
    UiCardEntry: ({ toolCallId }: { toolCallId?: string }) => {
      const id = toolCallId ?? "?";
      useMountEffect(() => {
        mounts.card.set(id, (mounts.card.get(id) ?? 0) + 1);
      }, [id]);
      return (
        <div data-testid="card" data-call={id}>
          <input aria-label={`answer ${id}`} />
        </div>
      );
    },
  };
});
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:test" }),
  useChatIsCompacting: () => false,
}));
vi.mock("@/gateway/hooks", () => ({ useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Mai" }] }));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: () => "/mai.png", handleAvatarError: vi.fn() }));
vi.mock("@/components/chat/AudioMessagePart", () => ({ AudioMessagePart: () => null }));
vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));
vi.mock("@/contexts/SubagentInlineContext", () => ({ useSubagentInline: () => ({ showInline: false }) }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));
vi.mock("@/components/assistant-ui/thread/activity", () => ({
  CliConsole: () => null,
  UserPromptCardWrapper: () => null,
  ToolCallDetail: () => null,
  ReasoningDetail: () => null,
}));
vi.mock("@/components/assistant-ui/thread/message-parts", () => ({
  MessageCopyButton: () => null,
  MessageOverflowMenu: () => null,
  MessageTime: () => null,
  UserFilePart: () => null,
  UserImagePart: () => null,
}));
vi.mock("@/components/assistant-ui/thread/smart-text", () => ({
  SmartText: ({ text }: { text: string }) => <span>{text}</span>,
}));

function UserRow() {
  return <div data-testid="user-row" />;
}
function SystemRow() {
  return <div data-testid="system-row" />;
}
/** The assistant row, counting its own mounts: a remount of the reply shows here. */
function AssistantRow() {
  useEffect(() => {
    mounts.reply += 1;
  }, []);
  return <AssistantMessage />;
}

const ROWS: ThreadRowComponents = { UserMessage: UserRow, AssistantMessage: AssistantRow, SystemMessage: SystemRow };

const identity = (message: AuiThreadMessageLike): AuiThreadMessageLike => message;

function Harness({ rows, isRunning }: { rows: RawChatMessage[]; isRunning: boolean }) {
  // What AgentRuntimeProvider does: the end-anchored window, then the converter.
  const messages = useMemo(
    () => convertToThreadMessages(sliceTailWindow(rows, INITIAL_WINDOW)) as unknown as AuiThreadMessageLike[],
    [rows],
  );
  const runtime = useExternalStoreRuntime({ messages, isRunning, convertMessage: identity, onNew: async () => {} });
  return (
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantRuntimeProvider runtime={runtime}>
        <ThreadMessageList components={ROWS} />
      </AssistantRuntimeProvider>
    </MemoryRouter>
  );
}

const showArgs = (n: number) => ({ title: `Card ${n}`, components: [{ id: "root", component: "Text", text: `Card ${n}` }], finalActions: ["confirm"] });
const showResult = (n: number) => JSON.stringify({ uiId: `ui_card${String(n).padStart(16, "0")}`, status: "waiting", actions: ["confirm"], final: ["confirm"] });

/** One settled turn as the transcript holds it: the question, the ui_show call, its result, the reply's words. */
function turn(n: number): RawChatMessage[] {
  const seq = 100 + n * 4;
  return [
    { role: "user", content: `Question ${n}`, transcriptSeqs: [seq], messageId: `u-${n}` },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: `call-${n}`, name: "ui_show", arguments: showArgs(n) }],
      transcriptSeqs: [seq + 1],
      messageId: `a-${n}`,
    },
    {
      role: "toolResult",
      content: [{ type: "text", text: showResult(n) }],
      toolCallId: `call-${n}`,
      toolName: "ui_show",
      transcriptSeqs: [seq + 2],
      messageId: `t-${n}`,
    },
    { role: "assistant", content: `Here is card ${n}.`, transcriptSeqs: [seq + 3], messageId: `w-${n}` },
  ] as RawChatMessage[];
}

/**
 * A turn whose reply says something before it shows its card: the question, the reply's opening words, the ui_show
 * call, its result, the reply's last words. One reply row, keyed by its first entry.
 */
function turnWithPreamble(n: number): RawChatMessage[] {
  const seq = 500 + n * 5;
  return [
    { role: "user", content: `Question ${n}`, transcriptSeqs: [seq], messageId: `u-${n}` },
    { role: "assistant", content: `Let me put that in a card.`, transcriptSeqs: [seq + 1], messageId: `p-${n}` },
    {
      role: "assistant",
      content: [{ type: "toolCall", id: `call-${n}`, name: "ui_show", arguments: showArgs(n) }],
      transcriptSeqs: [seq + 2],
      messageId: `a-${n}`,
    },
    {
      role: "toolResult",
      content: [{ type: "text", text: showResult(n) }],
      toolCallId: `call-${n}`,
      toolName: "ui_show",
      transcriptSeqs: [seq + 3],
      messageId: `t-${n}`,
    },
    { role: "assistant", content: `Here is card ${n}.`, transcriptSeqs: [seq + 4], messageId: `w-${n}` },
  ] as RawChatMessage[];
}

/** A long chat: more rows than the window holds, so every appended row slides it. */
function history(turns: number): RawChatMessage[] {
  return Array.from({ length: turns }, (_, n) => turn(n)).flat();
}

/** The external store publishes after the render that received the messages. */
const settle = () =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

function cardNodes(): Map<string, HTMLElement> {
  return new Map(screen.getAllByTestId("card").map((node) => [node.getAttribute("data-call") ?? "?", node]));
}

function expectKept(before: Map<string, HTMLElement>, typed: Map<string, string>) {
  const after = cardNodes();
  for (const [call, node] of after) {
    const old = before.get(call);
    if (!old) continue;
    expect(node, `${call} kept its node`).toBe(old);
    expect(mounts.card.get(call), `${call} mounted once`).toBe(1);
  }
  for (const [call, value] of typed) {
    expect((screen.getByRole("textbox", { name: `answer ${call}` }) as HTMLInputElement).value, `${call} kept what was typed`).toBe(value);
  }
}

describe("the thread keeps its rows across a new turn", () => {
  beforeEach(() => {
    mounts.card.clear();
    mounts.reply = 0;
  });
  afterEach(() => {
    cleanup();
    resetSequencesForTest();
  });

  it("does not remount the cards above when a turn is sent and answered in a chat longer than the window", async () => {
    const past = history(14);
    expect(past.length).toBeGreaterThan(INITIAL_WINDOW);
    const { rerender } = render(<Harness rows={past} isRunning={false} />);
    await settle();
    const before = cardNodes();
    expect(before.size).toBeGreaterThanOrEqual(10);
    const typed = new Map([...before.keys()].slice(-2).map((call) => [call, `typed into ${call}`] as const));
    for (const [call, value] of typed) {
      fireEvent.change(screen.getByRole("textbox", { name: `answer ${call}` }), { target: { value } });
    }

    // The send: the optimistic bubble, and assistant-ui's reply placeholder while the run starts.
    const clientId = "4b1f0e1c-3e5a-4c1e-9d55-0d1a3c2b7f10";
    const optimistic = buildOptimisticUserMessage(clientId, "Thanks. Just reply with the word ok.");
    rerender(<Harness rows={[...past, optimistic]} isRunning />);
    await settle();
    expectKept(before, typed);

    // The durable rows: the operator's message, then the reply.
    const durableUser = { role: "user", content: "Thanks. Just reply with the word ok.", clientId, transcriptSeqs: [900] } as RawChatMessage;
    rerender(<Harness rows={[...past, durableUser]} isRunning />);
    await settle();
    expectKept(before, typed);
    const reply = { role: "assistant", content: "ok", transcriptSeqs: [901] } as RawChatMessage;
    rerender(<Harness rows={[...past, durableUser, reply]} isRunning={false} />);
    await settle();
    expectKept(before, typed);
    expect(screen.getByText("ok")).toBeInTheDocument();
  });

  it("keeps a card shown mid-reply, and the reply itself, through the placeholder, the stream and the durable rows", async () => {
    const past = history(2);
    const clientId = "0c7d1f9e-8a42-4f6b-b1a3-5e2d9c8b7a61";
    const optimistic = buildOptimisticUserMessage(clientId, "Show me a card.");
    const { rerender } = render(<Harness rows={[...past, optimistic]} isRunning />);
    await settle();
    const replyMounts = mounts.reply;

    // The stream: the overlay the hook builds (no transcript seq yet) with the
    // ui_show call and its result.
    const overlay = {
      role: "assistant",
      content: [
        { type: "tool_use", id: "call-live", name: "ui_show", input: showArgs(99) },
        { type: "tool_result", tool_use_id: "call-live", content: showResult(99) },
      ],
      createdAt: new Date(),
      liveTail: true,
    } as unknown as RawChatMessage;
    rerender(<Harness rows={[...past, optimistic, overlay]} isRunning />);
    await settle();
    const card = cardNodes().get("call-live");
    expect(card).toBeDefined();
    fireEvent.change(screen.getByRole("textbox", { name: "answer call-live" }), { target: { value: "half typed" } });

    // The durable rows land and the overlay is folded into them.
    const durable = [
      { role: "user", content: "Show me a card.", clientId, transcriptSeqs: [300] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "call-live", name: "ui_show", arguments: showArgs(99) }],
        transcriptSeqs: [301],
      },
      { role: "toolResult", content: [{ type: "text", text: showResult(99) }], toolCallId: "call-live", toolName: "ui_show", transcriptSeqs: [302] },
    ] as RawChatMessage[];
    rerender(<Harness rows={[...past, ...durable]} isRunning />);
    await settle();
    rerender(<Harness rows={[...past, ...durable, { role: "assistant", content: "Pick one.", transcriptSeqs: [303] } as RawChatMessage]} isRunning={false} />);
    await settle();

    const live = cardNodes().get("call-live");
    expect(live).toBe(card);
    expect(mounts.card.get("call-live")).toBe(1);
    expect((screen.getByRole("textbox", { name: "answer call-live" }) as HTMLInputElement).value).toBe("half typed");
    // The reply row was the placeholder's from the start: no row of the
    // running reply was mounted again.
    expect(mounts.reply).toBe(replyMounts);
  });

  it("never has a stopped reply's words out of the page as they go to a card of their own", async () => {
    const asked = { role: "user", content: "How are takings?", transcriptSeqs: [700] } as RawChatMessage;
    const step = { type: "text", text: "I'll read the reports first." };
    const words = "Saturdays are well ahead.";
    const running = { role: "assistant", content: [step, { type: "text", text: words, messageStart: true }], transcriptSeqs: [701] } as RawChatMessage;
    const { container, rerender } = render(<Harness rows={[asked, running]} isRunning={false} />);
    await settle();
    expect(screen.getByText(words)).toBeInTheDocument();
    const cards = mounts.reply;

    // Told after each commit, as the library's own observer is, which reads the layout.
    const seen: number[] = [];
    const observer = new MutationObserver(() => seen.push(container.textContent!.split(words).length - 1));
    observer.observe(container, { childList: true, subtree: true, characterData: true });
    const saved = [
      { role: "assistant", content: [step], transcriptSeqs: [701] },
      { role: "assistant", content: words, failedAttempt: { reason: "aborted" }, transcriptSeqs: [702] },
    ] as RawChatMessage[];
    rerender(<Harness rows={[asked, ...saved]} isRunning={false} />);
    await settle();
    observer.disconnect();

    expect(mounts.reply, "the words have a card of their own").toBe(cards + 1);
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([1]));
  });

  it("keeps the cards already shown when older history is loaded above them", async () => {
    const all = history(14);
    const recent = all.slice(-20);
    const { rerender } = render(<Harness rows={recent} isRunning={false} />);
    await settle();
    const before = cardNodes();
    rerender(<Harness rows={all.slice(-48)} isRunning={false} />);
    await settle();
    expect(cardNodes().size).toBeGreaterThan(before.size);
    expectKept(before, new Map());
  });

  it("keeps the reply and its card when older history brings in the reply's own earlier entries", async () => {
    // 8885b3a2 (the review of 2026-10-13): the opening page began inside the last reply, so the reply was keyed by its
    // card's call (msg-seq-<call>); the older page brought in its question and its opening words, and the converter
    // keyed the whole reply by those words. The row came back under an older id and remounted with its card.
    const all = [...history(1), ...turnWithPreamble(1)];
    const opening = all.slice(all.findIndex((row) => row.messageId === "a-1"));
    const { rerender } = render(<Harness rows={opening} isRunning={false} />);
    await settle();
    const before = cardNodes();
    expect([...before.keys()]).toEqual(["call-1"]);
    fireEvent.change(screen.getByRole("textbox", { name: "answer call-1" }), { target: { value: "half typed" } });

    rerender(<Harness rows={all} isRunning={false} />);
    await settle();
    expect(screen.getByText("Let me put that in a card.")).toBeInTheDocument();
    expect(cardNodes().size).toBe(2);
    expectKept(before, new Map([["call-1", "half typed"]]));
  });
});
