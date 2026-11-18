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
 * Under test is the real runtime and the real keyed list, and two ways into the moment: the provider drawing again
 * while the store's own update is still queued (its commit moves the clients and tells nobody), and a listener of the
 * store that draws a row's descendant ahead of the list (`flushSync`). Anything drawing for its own reason, a layout
 * effect's state or a measurement, is such a draw.
 */

import { Component, useEffect, useSyncExternalStore, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { useAui, useAuiState, type AssistantClient } from "@assistant-ui/store";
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

const renders = { count: 0 };

/** What a row draws: the id of the message it is scoped to. */
function RowId() {
  renders.count += 1;
  useSyncExternalStore(redraw.subscribe, redraw.get);
  const id = useAuiState((s) => s.message.id);
  return <div data-testid="row-id">{id}</div>;
}
const ID_ROWS: ThreadRowComponents = { UserMessage: RowId, AssistantMessage: RowId, SystemMessage: RowId };

/** The store's listener in the moment: it draws a row's descendant before the list has heard of the change. */
const moment: { armed: boolean; drawn: { rows: number; shown: string[] } | null } = { armed: false, drawn: null };
function DrawInTheMoment() {
  const aui = useAui();
  useEffect(
    () =>
      aui.subscribe(() => {
        if (!moment.armed) return;
        moment.armed = false;
        const before = renders.count;
        flushSync(() => redraw.bump());
        moment.drawn = { rows: renders.count - before, shown: rowIds() };
      }),
    [aui],
  );
  return null;
}

/** The store's client as the thread's reader sees it, to say where the thread is while the rows are not. */
const reader: { aui: AssistantClient | null } = { aui: null };
function Reader() {
  reader.aui = useAui();
  return null;
}
const threadIds = () => (reader.aui?.thread().getState().messages ?? []).map((message) => message.id);

function Chat({ messages, isRunning, rows }: { messages: ThreadMessageLike[]; isRunning: boolean; rows: ThreadRowComponents }) {
  const runtime = useExternalStoreRuntime({ messages, isRunning, convertMessage: identity, onNew: async () => {} });
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Reader />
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
  moment.drawn = null;
  reader.aui = null;
  vi.restoreAllMocks();
});

/** Every argument of every console.error: React and the notifier log the error itself after their own words. */
const loggedErrors = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");

describe("a row whose message left the thread", () => {
  const actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  const setActEnvironment = (value: boolean | undefined) => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = value;
  };
  afterEach(() => setActEnvironment(actEnvironment));

  it("keeps drawing what it had when the provider draws again before the store's own update lands", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(tree([user("u1", "Hello")], true, ID_ROWS));
    await act(async () => {
      await sleep(0);
    });
    const first = rowIds();
    expect(first).toHaveLength(2);
    expect(first[0]).toBe("u1");
    expect(first[1]).toMatch(/^__optimistic__/);

    // A store update with the reply still pending (a history reload after a reconnect): the same rows in a new array,
    // so the placeholder is made again under a fresh id. The store publishes on a macrotask, which these synchronous
    // renders do not reach.
    const reloaded = [user("u1", "Hello")];
    rerender(tree(reloaded, true, ID_ROWS));
    // The provider draws again (anything above it drawing does it): its commit moves the clients to the runtime's
    // state, and nobody is told, because the store's own update is still queued.
    rerender(tree(reloaded, true, ID_ROWS));
    expect(threadIds(), "the thread has moved on").not.toContain(first[1]);
    expect(rowIds(), "and the rows have not heard").toEqual(first);

    // A row's descendant draws for its own reason in that moment.
    act(() => redraw.bump());
    expect(screen.queryByTestId("app-crashed")?.textContent ?? null).toBeNull();
    expect(screen.queryByText("This message could not be displayed.")).toBeNull();
    expect(rowIds()).toEqual(first);

    // Once the store publishes, the row is handed the new placeholder and draws it.
    await act(async () => {
      await sleep(30);
    });
    const settled = rowIds();
    expect(settled).toHaveLength(2);
    expect(settled[1]).toMatch(/^__optimistic__/);
    expect(settled[1]).not.toBe(first[1]);
    expect(settled[1]).toBe(threadIds()[1]);
    expect(loggedErrors(errors)).not.toContain("not found");
  });

  it("keeps drawing what it had when the store's listener draws a row ahead of the list", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { rerender } = render(tree([user("u1", "Hello")], true, ID_ROWS));
    // Real scheduling from here on, as the page has it: the store publishes on a macrotask and React follows in a
    // microtask.
    setActEnvironment(false);
    await sleep(30);
    const first = rowIds();
    expect(first).toHaveLength(2);
    expect(first[1]).toMatch(/^__optimistic__/);

    rerender(tree([user("u1", "Hello")], true, ID_ROWS));
    moment.armed = true;
    await sleep(30);

    expect(moment.armed, "the listener ran").toBe(false);
    expect(moment.drawn?.rows, "a row drew in the moment").toBeGreaterThan(0);
    expect(moment.drawn?.shown, "while the list still held the old placeholder").toEqual(first);
    expect(screen.queryByTestId("app-crashed")?.textContent ?? null).toBeNull();
    expect(screen.queryByText("This message could not be displayed.")).toBeNull();
    const settled = rowIds();
    expect(settled).toHaveLength(2);
    expect(settled[1]).not.toBe(first[1]);
    expect(loggedErrors(errors)).not.toContain("not found");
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
