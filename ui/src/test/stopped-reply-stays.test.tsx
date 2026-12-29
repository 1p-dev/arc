/** @vitest-environment jsdom */

/**
 * A stopped reply stays on screen until its saved words have been read.
 *
 * Drives the real chat hook against a stand-in gateway that does what the runtime does at a stop: it says so first, and
 * writes the words down later. Every render is recorded, since the fault was a moment without the reply.
 */

import type { ReactNode } from "react";
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GatewayContext } from "@/gateway/store";
import { useChatSync } from "@/hooks/useChatSync";
import type { RawChatMessage } from "@/lib/message-converter";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

type Wire = Record<string, unknown> & { __playerOne: { id: string; seq: number } };

const wire = (seq: number, role: string, text: string, extra: Record<string, unknown> = {}): Wire => ({
  role,
  content: [{ type: "text", text }],
  timestamp: 1_700_000_000_000 + seq,
  __playerOne: { id: `row-${seq}`, seq },
  ...extra,
});
const stoppedRow = (seq: number, text: string) => wire(seq, "assistant", text, { stopReason: "aborted" });
const gatewayCopy = (seq: number, text: string, runId: string) =>
  wire(seq, "assistant", text, { playerOneAbort: { aborted: true, origin: "rpc", runId } });
const notice = (seq: number) =>
  wire(seq, "assistant", "[Response interrupted by user]", {
    playerOneSystem: { type: "abort", severity: "info", data: { reason: "user_stop" } },
  });

class StopGateway {
  status = "connected";
  error = null;
  httpBaseUrl = "mock://stopped-reply";
  snapshot = null;
  serverInfo = null;
  features = { methods: ["chat.history.page"], events: [] };
  rows: Wire[] = [];
  lineage = "lineage-1";
  historyFails = false;
  /** Holds the answer to `chat.abort` or to a history read until it resolves. */
  abortGate: Promise<void> | null = null;
  historyGate: Promise<void> | null = null;
  calls: string[] = [];
  private handlers = new Map<string, Set<(payload: unknown) => void>>();

  private page(params: Record<string, unknown>) {
    const latestSeq = this.rows.reduce((max, row) => Math.max(max, row.__playerOne.seq), 0);
    const after = typeof params.after === "number" ? params.after : null;
    const reset = typeof params.afterLineage === "string" && params.afterLineage !== this.lineage;
    const messages = reset ? [] : after === null ? this.rows : this.rows.filter((row) => row.__playerOne.seq > after);
    return {
      sessionId: "session-1",
      messages: [...messages],
      hasMore: false,
      oldestSeq: messages[0]?.__playerOne.seq ?? null,
      latestSeq,
      totalCount: latestSeq,
      lineage: this.lineage,
      throughSeq: latestSeq,
      rev: `${this.lineage}:${this.rows.length}`,
      resetRequired: reset,
      ...(reset ? { resetReason: "history_rewritten" } : {}),
    };
  }

  private queue = (sessionKey: unknown) => ({ sessionKey, paused: false, pauseReason: null, revision: 0, items: [] });

  request = async (method: string, params: Record<string, unknown> = {}) => {
    this.calls.push(method);
    const activity = { status: null, activeRunId: null, sessionActivity: { state: "idle", active: false } };
    switch (method) {
      case "sessions.messages.open": {
        const history = this.page({});
        return {
          ok: true,
          payload: {
            subscribed: true, key: params.key, history, activity, composerQueue: this.queue(params.key), watermark: history,
          },
        };
      }
      case "chat.history.page":
        if (this.historyGate) await this.historyGate;
        if (this.historyFails) return { ok: false, error: { message: "unavailable" } };
        return { ok: true, payload: this.page(params) };
      case "chat.history":
        return this.historyFails
          ? { ok: false, error: { message: "unavailable" } }
          : { ok: true, payload: { messages: this.rows } };
      case "chat.activity":
        return { ok: true, payload: activity };
      case "chat.queue.list":
        return { ok: true, payload: this.queue(params.sessionKey) };
      case "chat.abort":
        if (this.abortGate) await this.abortGate;
        return { ok: true, payload: { ok: true, aborted: true } };
      case "agent":
        return { ok: true, payload: { runId: "run-next" } };
      case "orchestration.events.cursor":
        return { ok: true, payload: { cursor: 0 } };
      case "orchestration.events.since":
        return { ok: true, payload: { events: [], nextCursor: 0 } };
      default:
        return { ok: true, payload: params };
    }
  };

  on = (event: string, handler: (payload: unknown) => void) => {
    const set = this.handlers.get(event) ?? new Set();
    this.handlers.set(event, set.add(handler));
    return () => set.delete(handler);
  };
  onStatus = () => () => {};

  emit(event: string, payload: Record<string, unknown>) {
    for (const handler of [...(this.handlers.get(event) ?? [])]) handler(payload);
  }
}

const KEY = "agent:test:aa:stopped-reply";
const textsOf = (messages: RawChatMessage[]) =>
  messages.map((message) =>
    typeof message.content === "string"
      ? message.content
      : message.content.map((block) => block.text ?? "").join(""),
  );
const times = (messages: RawChatMessage[], words: string) => textsOf(messages).join("\n").split(words).length - 1;

function gate() {
  let open!: () => void;
  const held = new Promise<void>((resolve) => (open = resolve));
  return { held, open };
}
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 30))));

async function openChat(rows: Wire[] = [wire(1, "user", "Check the rates")]) {
  const gateway = new StopGateway();
  gateway.rows = rows;
  const frames: RawChatMessage[][] = [];
  const view = renderHook(
    ({ sessionKey }: { sessionKey: string }) => {
      const chat = useChatSync(sessionKey, { agentId: "test" });
      frames.push(chat.messages);
      return chat;
    },
    {
      initialProps: { sessionKey: KEY },
      wrapper: ({ children }: { children: ReactNode }) => (
        <GatewayContext.Provider value={gateway as never}>{children}</GatewayContext.Provider>
      ),
    },
  );
  await waitFor(() => expect(view.result.current.messages).toHaveLength(rows.length));

  const agent = (runId: string, stream: string, data: Record<string, unknown>) =>
    act(() => gateway.emit("agent", { sessionKey: KEY, runId, stream, data }));
  return {
    gateway,
    frames,
    view,
    agent,
    chat: () => view.result.current,
    /** A run that has shown `text` so far. */
    async reply(text: string, runId = "run-1") {
      const before = times(view.result.current.messages, text);
      agent(runId, "lifecycle", { phase: "start" });
      agent(runId, "assistant", { text });
      await waitFor(() => expect(times(view.result.current.messages, text)).toBe(before + 1));
    },
    stopEvent: (runId = "run-1") =>
      act(() => gateway.emit("chat", { sessionKey: KEY, runId, state: "aborted", abortReason: "user_stop" })),
    save(...saved: Wire[]) {
      for (const row of saved) {
        gateway.rows = [...gateway.rows, row];
        const { id, seq } = row.__playerOne;
        act(() => gateway.emit("session.message", { sessionKey: KEY, messageId: id, messageSeq: seq, message: row }));
      }
    },
  };
}

const WORDS = "The first rate went up in March";

describe("a stopped reply", () => {
  it("stays through the stop and its saved row takes over, on the page that pressed Stop", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    const abort = gate();
    page.gateway.abortGate = abort.held;
    page.frames.length = 0;

    act(() => void page.chat().cancelRun());
    // The stop itself waits for nothing: the run is over before the runtime has answered.
    expect(page.chat().isRunning).toBe(false);
    expect(times(page.chat().messages, WORDS)).toBe(1);

    page.stopEvent();
    abort.open();
    await settle();
    page.save(stoppedRow(2, WORDS), gatewayCopy(3, WORDS, "run-1"), notice(4));
    await settle();

    expect(page.frames.map((messages) => times(messages, WORDS)).filter((count) => count !== 1)).toEqual([]);
    expect(page.chat().messages.find((message) => message.messageId === "row-2")?.failedAttempt).toBeTruthy();
    expect(page.chat().messages.some((message) => message.liveTail)).toBe(false);
  });

  it("is kept once when a tool of the stopped run reports after Stop was pressed", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    const abort = gate();
    page.gateway.abortGate = abort.held;
    act(() => void page.chat().cancelRun());

    act(() =>
      page.gateway.emit("session.tool", {
        sessionKey: KEY, runId: "run-1", stream: "tool",
        data: { phase: "result", toolCallId: "call-9", name: "exec", args: {}, result: "ok" },
      }),
    );
    expect(page.chat().isRunning).toBe(false);
    page.stopEvent();
    abort.open();
    page.save(stoppedRow(2, WORDS), notice(3));
    await settle();
    expect(textsOf(page.chat().messages)).toEqual(["Check the rates", WORDS, "[Response interrupted by user]"]);
  });

  it("stays the same way on another page that has the chat open", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    page.frames.length = 0;

    page.stopEvent();
    expect(page.chat().isRunning).toBe(false);
    await settle();
    page.save(stoppedRow(2, WORDS), notice(3));
    await settle();

    expect(page.frames.map((messages) => times(messages, WORDS)).filter((count) => count !== 1)).toEqual([]);
  });

  it("leaves nothing behind when it was stopped before the first word", async () => {
    const page = await openChat();
    page.agent("run-1", "lifecycle", { phase: "start" });
    page.stopEvent();
    await settle();
    expect(textsOf(page.chat().messages)).toEqual(["Check the rates"]);
  });

  it("stays above a message sent right after the stop, and so does its saved row", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    const abort = gate();
    page.gateway.abortGate = abort.held;
    act(() => void page.chat().cancelRun());
    page.frames.length = 0;

    // The send does not wait for the stop's answer, nor for the words to be saved.
    await act(async () => void (await page.chat().sendMessage("Only March")));
    expect(page.gateway.calls).toContain("agent");
    expect(textsOf(page.chat().messages).slice(0, 3)).toEqual(["Check the rates", WORDS, "Only March"]);

    page.save(stoppedRow(2, WORDS), notice(3));
    await settle();
    const order = textsOf(page.chat().messages);
    expect(order.indexOf(WORDS)).toBeLessThan(order.indexOf("Only March"));
    expect(page.frames.map((messages) => times(messages, WORDS)).filter((count) => count !== 1)).toEqual([]);
    abort.open();
    await settle();
  });

  it("stays above a queued message that joins after the stop", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    page.stopEvent();
    page.save(wire(2, "user", "And April?"));
    expect(textsOf(page.chat().messages)).toEqual(["Check the rates", WORDS, "And April?"]);
  });

  it("stays when the chat can't be read, until a later row brings the words", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    page.gateway.historyFails = true;
    page.frames.length = 0;
    page.stopEvent();
    await settle();
    expect(times(page.chat().messages, WORDS)).toBe(1);

    page.save(stoppedRow(2, WORDS));
    await settle();
    expect(page.frames.map((messages) => times(messages, WORDS)).filter((count) => count !== 1)).toEqual([]);
  });

  it("stays above the notice when the words are never saved, and goes when the chat is left", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    page.stopEvent();
    page.save(notice(2));
    await settle();
    expect(textsOf(page.chat().messages)).toEqual(["Check the rates", WORDS, "[Response interrupted by user]"]);

    page.frames.length = 0;
    page.view.rerender({ sessionKey: "agent:test:aa:another-chat" });
    await settle();
    expect(page.frames.every((messages) => times(messages, WORDS) === 0)).toBe(true);
  });

  it("goes when the chat's history is rewritten", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    const read = gate();
    page.gateway.historyGate = read.held;
    page.stopEvent();
    expect(times(page.chat().messages, WORDS)).toBe(1);

    page.gateway.lineage = "lineage-2";
    page.gateway.rows = [wire(1, "user", "A fresh start")];
    read.open();
    await waitFor(() => expect(textsOf(page.chat().messages)).toEqual(["A fresh start"]));
  });

  it("keeps an unfinished tool call with its words, and neither twice", async () => {
    const page = await openChat();
    await page.reply(WORDS);
    page.agent("run-1", "tool", { phase: "start", toolCallId: "call-1", name: "exec", args: { command: "sleep 60" } });
    page.stopEvent();
    const calls = () =>
      page.chat().messages.flatMap((message) => (Array.isArray(message.content) ? message.content : []))
        .filter((block) => (block.type === "tool_use" || block.type === "toolCall") && block.id === "call-1");
    expect(times(page.chat().messages, WORDS)).toBe(1);
    expect(calls()).toHaveLength(1);

    page.save({
      ...stoppedRow(2, WORDS),
      content: [{ type: "text", text: WORDS }, { type: "toolCall", id: "call-1", name: "exec", arguments: {} }],
    });
    await settle();
    expect(times(page.chat().messages, WORDS)).toBe(1);
    expect(calls()).toHaveLength(1);
  });

  it("is not taken for an earlier reply with the same words", async () => {
    const page = await openChat([wire(1, "user", "a"), wire(2, "assistant", "Done."), wire(3, "user", "b")]);
    await page.reply("Done.");
    page.stopEvent();
    await settle();
    expect(textsOf(page.chat().messages)).toEqual(["a", "Done.", "b", "Done."]);
  });

  it.each([
    ["the same words", "Yes", "Yes"],
    ["words that hold the first ones", "Yes", "Yes, all of it"],
  ])("finds its own row when the next reply is stopped too, with %s", async (_what, first, second) => {
    const page = await openChat([wire(1, "user", "a")]);
    await page.reply(first);
    page.stopEvent();
    page.save(wire(4, "user", "b"));
    await page.reply(second, "run-2");
    page.stopEvent("run-2");
    await settle();
    expect(textsOf(page.chat().messages)).toEqual(["a", first, "b", second]);

    // The rows of the first stop land late, in their own place, then those of the second.
    page.save(stoppedRow(2, first), notice(3), stoppedRow(5, second), notice(6));
    await settle();
    const words = textsOf(page.chat().messages).filter((text) => text === first || text === second);
    expect(words).toEqual([first, second]);
  });
});
