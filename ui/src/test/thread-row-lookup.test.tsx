/** @vitest-environment jsdom */

/**
 * A row keeps drawing through the moment its message leaves the thread, and a row that cannot draw does not take the
 * app with it.
 *
 * Sidekick panel, 2026-11-17: `Error: tapClientLookup: Key "__optimistic__ZGMoKUa" not found`, thrown from a message
 * lookup during a render, reached the app's boundary and blanked the whole view. The key is assistant-ui's "Thinking"
 * placeholder, which takes a fresh random id on every store update while a reply is pending (a reconnect that reloads
 * history is one). The store moves first and React follows, so for a moment a row's id is no longer in the thread, and
 * any read through the row in that moment asked for a key that was gone (ThreadMessageList.tsx).
 *
 * Under test is the real runtime and the real keyed list. The moment is made reachable by a sibling that listens to the
 * store ahead of the list and draws a row's descendant at once (`flushSync`), as anything drawing for its own reason
 * would.
 */

import { Component, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { useAui, useAuiState } from "@assistant-ui/store";
import { ThreadMessageList, type ThreadRowComponents } from "@/components/assistant-ui/thread/ThreadMessageList";

const identity = (message: ThreadMessageLike): ThreadMessageLike => message;

/** The app's own boundary: what a row's throw must not reach. */
class AppBoundary extends Component<{ children: ReactNode }, { crashed: string | null }> {
  state = { crashed: null as string | null };
  static getDerivedStateFromError(error: Error) {
    return { crashed: error.message };
  }
  render() {
    return this.state.crashed === null ? this.props.children : <div data-testid="app-crashed">{this.state.crashed}</div>;
  }
}

/** Something outside the thread that makes a row's descendant draw again. */
const redraw = (() => {
  const listeners = new Set<() => void>();
  let count = 0;
  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get: () => count,
    bump: () => {
      count += 1;
      for (const listener of [...listeners]) listener();
    },
  };
})();

/** What a row draws: the id of the message it is scoped to. */
function RowId() {
  useSyncExternalStore(redraw.subscribe, redraw.get);
  const id = useAuiState((s) => s.message.id);
  return <div data-testid="row-id">{id}</div>;
}
const ID_ROWS: ThreadRowComponents = { UserMessage: RowId, AssistantMessage: RowId, SystemMessage: RowId };

/** The store's listener in the moment: it draws a row's descendant before the list has heard of the change. */
const moment = { armed: false };
function DrawInTheMoment() {
  const aui = useAui();
  useEffect(
    () =>
      aui.subscribe(() => {
        if (!moment.armed) return;
        moment.armed = false;
        flushSync(() => redraw.bump());
      }),
    [aui],
  );
  return null;
}

function Chat({ messages, isRunning, rows }: { messages: ThreadMessageLike[]; isRunning: boolean; rows: ThreadRowComponents }) {
  const runtime = useExternalStoreRuntime({ messages, isRunning, convertMessage: identity, onNew: async () => {} });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <DrawInTheMoment />
      <ThreadMessageList components={rows} />
    </AssistantRuntimeProvider>
  );
}

const tree = (messages: ThreadMessageLike[], isRunning: boolean, rows: ThreadRowComponents) => (
  <AppBoundary>
    <Chat messages={messages} isRunning={isRunning} rows={rows} />
  </AppBoundary>
);

const user = (id: string, text: string): ThreadMessageLike => ({ id, role: "user", content: [{ type: "text", text }], createdAt: new Date(0) });
const reply = (id: string, text: string): ThreadMessageLike => ({
  id,
  role: "assistant",
  content: [{ type: "text", text }],
  createdAt: new Date(0),
  status: { type: "complete", reason: "stop" },
});

/** The tap store publishes on a macrotask and React follows in a microtask: real time, as the page has it. */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rowIds = () => screen.queryAllByTestId("row-id").map((node) => node.textContent ?? "");

afterEach(() => {
  cleanup();
  moment.armed = false;
  vi.restoreAllMocks();
});

describe("a row whose message left the thread", () => {
  it("keeps drawing what it had when something draws it before the list hears of the change", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(tree([user("u1", "Hello")], true, ID_ROWS));
    // The pending reply's placeholder takes its first random id.
    const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    try {
      await sleep(30);
      const first = rowIds();
      expect(first).toHaveLength(2);
      expect(first[0]).toBe("u1");
      expect(first[1]).toMatch(/^__optimistic__/);

      // A store update with the reply still pending (a history reload after a reconnect): same rows, a new array,
      // so the placeholder is made again under a fresh id.
      act(() => rerender(tree([user("u1", "Hello")], true, ID_ROWS)));
      moment.armed = true;
      await sleep(30);

      expect(moment.armed, "the row was drawn in the moment").toBe(false);
      expect(screen.queryByTestId("app-crashed")?.textContent ?? null).toBeNull();
      expect(screen.queryByText("This message could not be displayed.")).toBeNull();
      // And once React has followed, the row is scoped to the new placeholder.
      const settled = rowIds();
      expect(settled).toHaveLength(2);
      expect(settled[1]).toMatch(/^__optimistic__/);
      expect(settled[1]).not.toBe(first[1]);
      expect(errors.mock.calls.map((call) => String(call[0])).join("\n")).not.toContain("not found");
    } finally {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = actEnvironment;
    }
  });
});

describe("a row that cannot draw", () => {
  /** Draws the reply's words, and throws on the ones that cannot be drawn. */
  function Words() {
    const text = useAuiState((s) => s.message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
    if (text === "cannot be drawn") throw new Error("this message's card is malformed");
    return <div data-testid="words">{text}</div>;
  }
  const WORD_ROWS: ThreadRowComponents = { UserMessage: Words, AssistantMessage: Words, SystemMessage: Words };
  const words = () => screen.queryAllByTestId("words").map((node) => node.textContent);

  it("shows a notice in its own place and leaves the other rows and the app standing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(tree([user("u1", "First"), reply("a1", "cannot be drawn"), user("u2", "Second"), reply("a2", "Third")], false, WORD_ROWS));
    await act(async () => {
      await sleep(0);
    });
    expect(screen.queryByTestId("app-crashed")).toBeNull();
    expect(screen.getByText("This message could not be displayed.")).toBeInTheDocument();
    expect(words()).toEqual(["First", "Second", "Third"]);
  });

  it("tries again when the list hands the row another message", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(tree([user("u1", "First"), reply("a1", "cannot be drawn")], false, WORD_ROWS));
    await act(async () => {
      await sleep(0);
    });
    expect(screen.getByText("This message could not be displayed.")).toBeInTheDocument();

    // The reply is replaced in place (the row's slot, its role, no transcript entry): the row keeps its key and
    // is handed the new id.
    rerender(tree([user("u1", "First"), reply("a1b", "A reply that can")], false, WORD_ROWS));
    await act(async () => {
      await sleep(0);
    });
    expect(screen.queryByText("This message could not be displayed.")).toBeNull();
    expect(words()).toEqual(["First", "A reply that can"]);
  });
});
