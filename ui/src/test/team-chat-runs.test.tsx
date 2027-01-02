/** @vitest-environment jsdom */

/**
 * The operator's team message display, drawn: a chat whose messages between
 * agents show in full (`show`), fold into one line per run (`compact`), or
 * leave only a small marker (`hide`), and change the moment the card does.
 *
 * The complaint behind it: an operator asked their main agent again and again
 * to stop showing the agents' messages, and it could not, because the cards
 * are the platform's to draw. The rows here stand in for the real message
 * components; what is under test is which of them the thread draws.
 */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  MessageContext: undefined as unknown as React.Context<{ id: string }>,
  messages: [] as unknown[],
  mode: undefined as string | undefined,
  contactsChanged: undefined as undefined | ((ids: ReadonlySet<string>) => void),
  request: vi.fn(),
  gateway: undefined as unknown,
  // Each chat's catalogue row as `session_index.get` answers it: its own mode, and whether a harness started it.
  rows: new Map<string, Record<string, unknown>>(),
  listeners: new Map<string, Set<(payload: unknown) => void>>(),
}));

vi.mock("@assistant-ui/react", async () => {
  const { createContext, useContext } = await import("react");
  const MessageContext = createContext<{ id: string }>({ id: "" });
  h.MessageContext = MessageContext;
  return {
    MessagePrimitive: {
      Root: ({ children, className }: { children: ReactNode; className?: string }) => {
        const message = useContext(MessageContext);
        return (
          <div className={className} data-message-id={message.id}>
            {children}
          </div>
        );
      },
    },
    useMessage: () => useContext(MessageContext),
  };
});

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { messages: unknown[] } }) => unknown) =>
    selector({ thread: { messages: h.messages } }),
}));

// One gateway object for the life of the file, as the real hook gives: the
// provider re-reads the card whenever its gateway changes.
h.gateway = {
  status: "connected",
  request: (...args: unknown[]) => h.request(...args),
  on: (event: string, listener: (payload: unknown) => void) => {
    const set = h.listeners.get(event) ?? new Set();
    set.add(listener);
    h.listeners.set(event, set);
    return () => set.delete(listener);
  },
};
const emit = (event: string, payload: unknown) => {
  for (const listener of h.listeners.get(event) ?? []) listener(payload);
};

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/gateway/contactsApi", () => ({
  onContactsChanged: (_gateway: unknown, handler: (ids: ReadonlySet<string>) => void) => {
    h.contactsChanged = handler;
    return () => {};
  },
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Mai" },
    { id: "researcher", name: "Rex" },
  ],
}));

vi.mock("@/components/chat/hosted-chat-context", () => ({ useHostedChat: () => null }));

// The catalogue row is read again on `sessions.changed`; the domain event tail is not under test.
vi.mock("@/gateway/useOrchestrationEvents", () => ({ useOrchestrationEvents: () => {} }));

import { OperatorIdentityProvider, useOperatorTeamChatDisplay } from "@/contexts/OperatorIdentityContext";
import { useContext } from "react";
import { LatestTodoCallsContext } from "@/components/assistant-ui/thread/contexts";
import { ChatItemsProvider } from "@/components/chat-items/ChatItemsProvider";
import { todoCallRenderKey } from "@/components/chat/todo-visibility";
import type { PanelsApi } from "@/components/panels/usePanels";
import { TeamChatChip } from "@/components/chat/TeamChatChip";
import { TeamChatFold, TeamChatRunsProvider, useThreadRowView } from "@/components/chat/TeamChatRuns";
import { clearSessionIndexReadCache } from "@/gateway/sessionIndexReadCache";
import { registerGhostLayer } from "@/lib/leaving-ghost";
import { useChatTeamChatDisplay } from "@/hooks/useChatTeamChatDisplay";

const record = (from: string, to: string, direction: "incoming" | "outgoing") => ({
  threadId: "t-1",
  fromAgentId: from,
  fromSessionKey: `agent:${from}:main`,
  toAgentId: to,
  deliveryMode: "wake",
  direction,
});

type Row = { id: string; role: string; content: unknown[]; metadata?: unknown; status?: unknown; label: string };

const operator = (id: string, label: string): Row => ({ id, role: "user", content: [{ type: "text", text: label }], label });
const answer = (id: string, label: string): Row => ({
  id,
  role: "assistant",
  content: [{ type: "text", text: label }],
  status: { type: "complete" },
  label,
});
const card = (id: string, direction: "incoming" | "outgoing", label: string): Row => ({
  id,
  role: "user",
  content: [{ type: "text", text: label }],
  metadata: {
    custom: { teamChat: direction === "incoming" ? record("researcher", "main", direction) : record("main", "researcher", direction) },
  },
  label,
});
const step = (id: string): Row => ({
  id,
  role: "assistant",
  content: [{ type: "tool-call", toolName: "teammate", toolCallId: `call-${id}`, args: {} }],
  status: { type: "complete" },
  label: "messaged a teammate",
});

/** A reply that only loaded tools: steps and no words, which used to cut a run in two. */
const toolsLoad = (id: string): Row => ({
  id,
  role: "assistant",
  content: [{ type: "tool-call", toolName: "tools_load", toolCallId: `call-${id}`, args: {} }],
  status: { type: "complete" },
  label: "loaded tools",
});

/** A harness's report into the chat (`manager_respond`), as the converter carries it. */
const harnessCard = (id: string, label: string): Row => ({
  id,
  role: "user",
  content: [{ type: "text", text: label }],
  metadata: {
    custom: {
      remotePeer: {
        author: {
          kind: "agent",
          displayName: "agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45",
          peerId: "mcp:agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45",
        },
      },
    },
  },
  label,
});

const CHAT: Row[] = [
  operator("u1", "research X for me"),
  answer("a1", "Asking the researcher."),
  card("t1", "outgoing", "please research X"),
  card("t2", "incoming", "first findings"),
  step("s1"),
  card("t3", "outgoing", "also check Y"),
  answer("a2", "Here is what we found."),
];

/** Stands in for the Chat settings choice (All chats › Display), which calls the same `setMode`. */
function ModeChoice() {
  const { setMode } = useOperatorTeamChatDisplay();
  return (
    <>
      {(["show", "compact", "hide"] as const).map((mode) => (
        <button key={mode} type="button" data-choose={mode} onClick={() => void setMode(mode)}>
          choose {mode}
        </button>
      ))}
    </>
  );
}

/** Stands in for This chat › Messages (and the chat's actions menu), which call the same `setOwn`. */
function ChatModeChoice({ sessionKey }: { sessionKey: string }) {
  const { setOwn } = useChatTeamChatDisplay(sessionKey);
  return (
    <>
      {([null, "show", "compact", "hide"] as const).map((mode) => (
        <button key={mode ?? "all"} type="button" data-choose-own={mode ?? "all"} onClick={() => void setOwn(mode)}>
          this chat {mode ?? "all chats"}
        </button>
      ))}
    </>
  );
}

/**
 * A row's stand-in: what the thread's layout told it about its footer and its name, and, as the reply card does, the
 * chip it draws for its turn's messages between agents.
 */
function RowProbe({ row }: { row: Row }) {
  const view = useThreadRowView(row.id);
  return (
    <div data-testid={`row-${row.id}`} data-footer={view.footer} data-name={view.showName === false ? "left-out" : "shown"} className="relative">
      {row.label}
      {view.chip ? <TeamChatChip tally={view.chip} placement="gutter" /> : null}
    </div>
  );
}

function Thread({ rows, sessionKey = "agent:main:main" }: { rows: Row[]; sessionKey?: string }) {
  const Provider = h.MessageContext.Provider;
  return (
    <OperatorIdentityProvider>
      <ModeChoice />
      <ChatModeChoice sessionKey={sessionKey} />
      <TeamChatRunsProvider sessionKey={sessionKey} agentId="main">
        {rows.map((row) => (
          <Provider key={row.id} value={row}>
            <TeamChatFold>
              <RowProbe row={row} />
            </TeamChatFold>
          </Provider>
        ))}
      </TeamChatRunsProvider>
    </OperatorIdentityProvider>
  );
}

function renderChat(rows: Row[] = CHAT, sessionKey?: string) {
  h.messages = rows;
  return render(<Thread rows={rows} sessionKey={sessionKey} />);
}

const shown = () => screen.queryAllByTestId(/^row-/).map((el) => el.getAttribute("data-testid")!.slice(4));

async function settled(mode: string | undefined) {
  h.mode = mode;
  await waitFor(() => expect(h.request).toHaveBeenCalledWith("contacts.operator.get", {}));
}

function answerRequest(method: string, params?: unknown) {
  if (method === "contacts.operator.get") {
    return {
      ok: true,
      payload: {
        identity: { contactId: "c-op", displayName: "Ada" },
        ...(h.mode === undefined ? {} : { teamChatDisplay: h.mode }),
      },
    };
  }
  if (method === "session_index.get") {
    const sessionKey = (params as { sessionKey: string }).sessionKey;
    return { ok: true, payload: { session: { sessionKey, ...h.rows.get(sessionKey) } } };
  }
  return { ok: true, payload: {} };
}

/** The chat's catalogue row has been read: its own mode is known to the thread. */
async function rowRead(sessionKey = "agent:main:main") {
  await waitFor(() => expect(h.request).toHaveBeenCalledWith("session_index.get", { sessionKey }));
  // And its answer is in the cache, so a choice made now patches the row.
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  h.mode = undefined;
  h.contactsChanged = undefined;
  h.rows.clear();
  h.listeners.clear();
  clearSessionIndexReadCache(h.gateway as never);
  h.request.mockReset();
  h.request.mockImplementation(async (method: string, params?: unknown) => answerRequest(method, params));
});

afterEach(() => cleanup());

describe("compact, the default, and explicit show", () => {
  it("folds runs into compact when the card has no mode set", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    await screen.findByRole("button", { name: /Show team messages: Mai ↔ Rex, 3 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);
  });

  it("draws every row in full when the operator card stores show", async () => {
    h.mode = "show";
    await act(async () => {
      renderChat();
    });
    await settled("show");
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "s1", "t3", "a2"]);
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });
});

describe("compact", () => {
  it("folds the run into one line naming the agents and the cards, and opens it on a tap", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat();
    });
    const line = await screen.findByRole("button", { name: /Show team messages: Mai ↔ Rex, 3 messages/ });
    // The chip shows the count; the agents' names are in its title and its label.
    expect(line).toHaveTextContent(/^3$/);
    expect(line).toHaveAttribute("title", "Mai ↔ Rex · 3 messages");
    expect(line).toHaveAttribute("data-team-chat-chip", "gutter");
    expect(screen.queryByText(/Mai ↔ Rex/)).not.toBeInTheDocument();
    expect(line).toHaveAttribute("aria-expanded", "false");
    // The operator's own words and the agent's answers stay; the messages are one chip.
    expect(shown()).toEqual(["u1", "a1", "a2"]);

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "t3", "a2"]);

    fireEvent.click(line);
    expect(shown()).toEqual(["u1", "a1", "a2"]);
  });

  it("extends the same line when a new card arrives, and keeps it open", async () => {
    h.mode = "compact";
    const first = CHAT.slice(0, 6);
    let view!: ReturnType<typeof renderChat>;
    await act(async () => {
      view = renderChat(first);
    });
    fireEvent.click(await screen.findByRole("button", { name: /3 messages/ }));
    const next = [...first, card("t4", "incoming", "more findings")];
    h.messages = next;
    view.rerender(<Thread rows={next} />);
    expect(screen.getAllByRole("button", { name: /team messages/ })).toHaveLength(1);
    expect(screen.getByRole("button", { name: /4 messages/ })).toHaveAttribute("aria-expanded", "true");
    expect(shown()).toContain("t4");
  });
});

// Frank, 23 Nov: a turn of one agent with a `tools_load` between each pair of messages drew a line (or marker) per
// message, each reading "1", where it was one exchange.
describe("a turn with replies that only load tools between its messages", () => {
  const TURN: Row[] = [
    operator("u1", "research X for me"),
    toolsLoad("l0"),
    card("t1", "outgoing", "please research X"),
    toolsLoad("l1"),
    card("t2", "incoming", "first findings"),
    toolsLoad("l2"),
    card("t3", "incoming", "more findings"),
    answer("a2", "Here is what we found."),
  ];

  it("is one line in compact, and the replies with nothing to read never draw, open or not", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat(TURN);
    });
    const line = await screen.findByRole("button", { name: /Show team messages: Mai ↔ Rex, 3 messages/ });
    expect(screen.getAllByRole("button", { name: /team messages/ })).toHaveLength(1);
    expect(shown()).toEqual(["u1", "a2"]);
    fireEvent.click(line);
    expect(shown()).toEqual(["u1", "t1", "t2", "t3", "a2"]);
  });

  // Frank, 25 Nov 09:55: only the replies with nothing to read aggregate; a reply with words keeps its own footer.
  it("gives each reply with words its own footer, and folds the replies with nothing to read into the next", async () => {
    h.mode = "compact";
    const footers = () => Object.fromEntries(screen.queryAllByTestId(/^row-/).map((el) => [el.getAttribute("data-testid")!.slice(4), el.getAttribute("data-footer")]));
    await act(async () => {
      renderChat([...TURN.slice(0, 7), answer("a1", "On it."), card("t4", "outgoing", "one more"), answer("a2", "Done.")]);
    });
    await screen.findByRole("button", { name: /3 messages/ });
    // The three tools_load replies are in the first answer's footer; the second answer keeps its own.
    expect(footers()).toMatchObject({ u1: "own", a1: "turn", a2: "own" });
    // The words between the two runs make them two chips, each on the footer just above it.
    expect(within(screen.getByTestId("row-u1")).getByRole("button", { name: /3 messages/ })).toBeInTheDocument();
    expect(within(screen.getByTestId("row-a1")).getByRole("button", { name: /1 message$/ })).toBeInTheDocument();
  });

  it("is one marker in hide", async () => {
    h.mode = "hide";
    await act(async () => {
      renderChat(TURN);
    });
    await screen.findByRole("button", { name: /Show 3 messages between agents/ });
    expect(document.querySelectorAll("[data-team-chat-run]")).toHaveLength(1);
    expect(shown()).toEqual(["u1", "a2"]);
  });

  it("draws the replies with nothing to read where show always drew them", async () => {
    h.mode = "show";
    await act(async () => {
      renderChat(TURN);
    });
    await settled("show");
    expect(shown()).toEqual(["u1", "l0", "t1", "l1", "t2", "l2", "t3", "a2"]);
  });

  it("starts a second line at the operator's next message", async () => {
    h.mode = "compact";
    const twoTurns = [...TURN, operator("u2", "and Y?"), card("t4", "outgoing", "check Y"), answer("a3", "Y is fine.")];
    await act(async () => {
      renderChat(twoTurns);
    });
    await screen.findByRole("button", { name: /3 messages/ });
    expect(await screen.findByRole("button", { name: /Show team messages: Mai ↔ Rex, 1 message$/ })).toBeInTheDocument();
    expect(shown()).toEqual(["u1", "a2", "u2", "a3"]);
  });
});

describe("the chip", () => {
  it("stands on the footer row just above the messages it opens, and no other", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat();
    });
    const chip = await screen.findByRole("button", { name: /team messages/ });
    // The run (t1, t2, t3; the teammate step between them draws nothing) arrived after a1: its chip is on a1's footer.
    expect(screen.getByTestId("row-a1")).toContainElement(chip);
    expect(screen.getByTestId("row-a2")).not.toContainElement(chip);
    expect(document.querySelectorAll("[data-team-chat-chip]")).toHaveLength(1);
    // In the avatar gutter and out of the flow: it adds no height.
    expect(chip.parentElement).toHaveClass("absolute", "-left-11", "w-8");
  });

  // Frank, 25 Nov 10:06: the icons are independent of the turns and sit where they reveal; two messages with words
  // between them show the icon twice, each revealing the messages below it.
  it("is one per run: words between two runs make two chips, and each opens only its own messages", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat([
        operator("u1", "research X for me"),
        card("t1", "outgoing", "please research X"),
        answer("a1", "Asked the researcher; while it works, here is what I know."),
        card("t2", "incoming", "first findings"),
        card("t3", "incoming", "more findings"),
        answer("a2", "Here is what we found."),
      ]);
    });
    const first = await screen.findByRole("button", { name: /Mai ↔ Rex, 1 message$/ });
    const second = screen.getByRole("button", { name: /Mai ↔ Rex, 2 messages/ });
    expect(screen.getByTestId("row-u1")).toContainElement(first);
    expect(screen.getByTestId("row-a1")).toContainElement(second);
    expect(shown()).toEqual(["u1", "a1", "a2"]);
    fireEvent.click(first);
    expect(shown()).toEqual(["u1", "t1", "a1", "a2"]);
    fireEvent.click(second);
    expect(shown()).toEqual(["u1", "t1", "a1", "t2", "t3", "a2"]);
    fireEvent.click(first);
    expect(shown()).toEqual(["u1", "a1", "t2", "t3", "a2"]);
  });

  it("opens the turn's messages with a fade, each one, and the reply rows around them draw as they were", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat();
    });
    const chip = await screen.findByRole("button", { name: /team messages/ });
    const fadeOf = (id: string) => screen.getByTestId(`row-${id}`).parentElement;
    fireEvent.click(chip);
    for (const id of ["t1", "t2", "t3"]) expect(fadeOf(id)).toHaveClass("animate-in", "fade-in-0", "motion-reduce:animate-none");
    // The operator's words and the agent's replies are not part of the change.
    for (const id of ["u1", "a1", "a2"]) expect(fadeOf(id)).not.toHaveClass("animate-in");
  });

  it("is muted in hide, and the same size", async () => {
    h.mode = "hide";
    await act(async () => {
      renderChat();
    });
    const chip = await screen.findByRole("button", { name: /Show 3 messages between agents/ });
    expect(chip).toHaveClass("text-muted-foreground/70", "h-7");
    expect(chip).toHaveAttribute("data-team-chat-run", "hide");
  });

  it("stands on the operator's own footer when the messages came straight after it", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat([operator("u1", "fix the bug"), harnessCard("h1", "Step 1 done"), harnessCard("h2", "All done")]);
    });
    const chip = await screen.findByRole("button", { name: /Show team messages: Mai ↔ Claude Code · e45, 2 messages/ });
    expect(chip).toHaveAttribute("data-team-chat-chip", "gutter");
    expect(screen.getByTestId("row-u1")).toContainElement(chip);
    expect(shown()).toEqual(["u1"]);
  });

  it("is a line in the flow where no footer row stands above the messages", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat([harnessCard("h1", "Step 1 done"), harnessCard("h2", "All done"), operator("u1", "thanks")]);
    });
    const line = await screen.findByRole("button", { name: /Show team messages: Mai ↔ Claude Code · e45, 2 messages/ });
    expect(line).not.toHaveAttribute("data-team-chat-chip");
    expect(line).toHaveTextContent("Mai ↔ Claude Code · e45");
    // The line stands in the first message's place; the messages themselves wait behind it.
    expect(shown()).toEqual(["u1"]);
  });
});

describe("names", () => {
  const names = () => Object.fromEntries(screen.queryAllByTestId(/^row-/).map((el) => [el.getAttribute("data-testid")!.slice(4), el.getAttribute("data-name")]));
  const otherAgentReply = (id: string, label: string): Row => ({
    id,
    role: "assistant",
    content: [{ type: "text", text: label }],
    status: { type: "complete" },
    metadata: { custom: { agentId: "researcher" } },
    label,
  });

  it("are left out over the operator's words and the chat's own agent in compact and hide, solo or with teammates", async () => {
    for (const mode of ["compact", "hide"]) {
      h.mode = mode;
      await act(async () => {
        renderChat([operator("u1", "hello"), answer("a1", "Hi."), otherAgentReply("w1", "Teammate reply")]);
      });
      await waitFor(() => expect(names()).toEqual({ u1: "left-out", a1: "left-out", w1: "shown" }));
      cleanup();
    }
  });

  it("keep the operator's and own agent's names hidden when a teammate arrives live, folded or opened", async () => {
    h.mode = "compact";
    const start = [operator("u1", "hello"), answer("a1", "Hi.")];
    let view!: ReturnType<typeof renderChat>;
    await act(async () => {
      view = renderChat(start);
    });
    await waitFor(() => expect(names()).toEqual({ u1: "left-out", a1: "left-out" }));
    // A teammate exchange lands live: own names never flip back on, so existing rows above do not shift.
    h.messages = CHAT;
    view.rerender(<Thread rows={CHAT} />);
    await screen.findByRole("button", { name: /team messages/ });
    expect(names()).toEqual({ u1: "left-out", a1: "left-out", a2: "left-out" });
    // Opened, the teammate cards show their names while the operator's and own agent's stay hidden.
    fireEvent.click(screen.getByRole("button", { name: /team messages/ }));
    expect(shown()).toContain("t1");
    expect(names()).toMatchObject({ u1: "left-out", a1: "left-out", t1: "shown", t2: "shown", t3: "shown", a2: "left-out" });
  });

  it("keeps every name in show mode, and updates immediately when switching between compact and show", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat([operator("u1", "hello"), answer("a1", "Hi."), otherAgentReply("w1", "Teammate reply")]);
    });
    await waitFor(() => expect(names()).toEqual({ u1: "left-out", a1: "left-out", w1: "shown" }));
    await act(async () => {
      fireEvent.click(document.querySelector('[data-choose="show"]')!);
    });
    expect(names()).toEqual({ u1: "shown", a1: "shown", w1: "shown" });
    await act(async () => {
      fireEvent.click(document.querySelector('[data-choose="compact"]')!);
    });
    expect(names()).toEqual({ u1: "left-out", a1: "left-out", w1: "shown" });
  });
});

describe("hide", () => {
  it("draws only a small marker with the count, and nothing of the run", async () => {
    h.mode = "hide";
    await act(async () => {
      renderChat();
    });
    const marker = await screen.findByRole("button", { name: /Show 3 messages between agents/ });
    expect(marker).toHaveAttribute("data-team-chat-run", "hide");
    expect(marker).toHaveTextContent(/^3$/);
    expect(screen.queryByText(/Mai ↔ Rex/)).not.toBeInTheDocument();
    expect(shown()).toEqual(["u1", "a1", "a2"]);

    // A stuck helper can still be found: the marker opens the run.
    fireEvent.click(marker);
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "t3", "a2"]);
  });
});

// A Claude Code session's report to the chat that started it (`manager_respond`,
// `remote_peer` provenance with an agent author) was drawn in full in Compact
// and Hide until 2026-11-15: only first-class records counted.
describe("a coding harness's reports", () => {
  const report = (id: string, label: string): Row => ({
    id,
    role: "user",
    content: [{ type: "text", text: label }],
    metadata: {
      custom: {
        remotePeer: {
          author: {
            kind: "agent",
            displayName: "agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45",
            peerId: "mcp:agent:claude:acp:922e5e46-c93d-4921-86b3-7cef62769e45",
          },
        },
      },
    },
    label,
  });
  const HARNESS_CHAT: Row[] = [
    operator("u1", "fix the flaky test"),
    answer("a1", "Starting Claude Code on it."),
    step("s1"),
    report("h1", "Step 1 done"),
    report("h2", "All done, tests green"),
    answer("a2", "Claude Code fixed it."),
  ];

  it("fold into one line in compact, named for the chat's agent and the harness", async () => {
    h.mode = "compact";
    await act(async () => {
      renderChat(HARNESS_CHAT);
    });
    const line = await screen.findByRole("button", { name: /Show team messages: Mai ↔ Claude Code · e45, 2 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);
    fireEvent.click(line);
    expect(shown()).toEqual(["u1", "a1", "h1", "h2", "a2"]);
  });

  it("leave only the marker in hide, and the operator's words and the agent's answers untouched", async () => {
    h.mode = "hide";
    await act(async () => {
      renderChat(HARNESS_CHAT);
    });
    await screen.findByRole("button", { name: /Show 2 messages between agents/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);
  });

  it("draw in full in show", async () => {
    h.mode = "show";
    await act(async () => {
      renderChat(HARNESS_CHAT);
    });
    await settled("show");
    // Silent step s1 right after a1 folds into a1 in show mode too, while harness reports h1/h2 draw in full.
    expect(shown()).toEqual(["u1", "a1", "h1", "h2", "a2"]);
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });
});

describe("where it applies", () => {
  // A harness on a key that starts a chat with `chat_start` gets an ordinary
  // `agent:<id>:aa:<uuid>` key; its catalogue row says a harness started it.
  it("never folds a chat a coding harness started through MCP, whatever All chats or the chat's own mode says", async () => {
    const key = "agent:main:aa:started-by-harness";
    h.rows.set(key, { harnessChat: true, teamChatDisplay: "compact" });
    h.mode = "hide";
    await act(async () => {
      renderChat(CHAT, key);
    });
    await settled("hide");
    await rowRead(key);
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "s1", "t3", "a2"]);
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });

  it("never folds a helper's own chat, which is the team conversation itself", async () => {
    h.mode = "hide";
    await act(async () => {
      renderChat(CHAT, "agent:researcher:subagent:9f1e");
    });
    await settled("hide");
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "s1", "t3", "a2"]);
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });
});

describe("a change of mode", () => {
  it("redraws an open chat at once when the operator picks a mode in Chat settings, before the instance answers", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    let answer!: (value: unknown) => void;
    h.request.mockImplementation((method: string, params?: unknown) =>
      method === "contacts.update" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(answerRequest(method, params)),
    );
    for (const [mode, rows] of [
      ["show", ["u1", "a1", "t1", "t2", "s1", "t3", "a2"]],
      ["hide", ["u1", "a1", "a2"]],
      ["compact", ["u1", "a1", "a2"]],
    ] as const) {
      await act(async () => {
        fireEvent.click(document.querySelector(`[data-choose="${mode}"]`)!);
      });
      expect(shown()).toEqual(rows);
      if (mode !== "show") expect(document.querySelector(`[data-team-chat-run="${mode}"]`)).not.toBeNull();
      expect(h.request).toHaveBeenCalledWith("contacts.update", { id: "c-op", teamChatDisplay: mode });
      await act(async () => answer({ ok: true, payload: {} }));
    }
  });

  it("redraws an open chat at once when an agent sets the mode: the card's contacts.changed is enough", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    await screen.findByRole("button", { name: /Mai ↔ Rex, 3 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);

    // An agent calls team_chat_display(mode="show"): the runtime writes the
    // card and names it in contacts.changed.
    h.mode = "show";
    await act(async () => {
      h.contactsChanged?.(new Set(["c-op"]));
    });
    await waitFor(() => expect(shown()).toHaveLength(7));

    h.mode = "compact";
    await act(async () => {
      h.contactsChanged?.(new Set(["c-op"]));
    });
    await screen.findByRole("button", { name: /Mai ↔ Rex, 3 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);
  });
});

describe("a chat's own mode (This chat › Messages)", () => {
  it("wins over All chats: compact in this chat while every chat shows", async () => {
    h.mode = "show";
    h.rows.set("agent:main:main", { teamChatDisplay: "compact" });
    await act(async () => {
      renderChat();
    });
    await screen.findByRole("button", { name: /Show team messages: Mai ↔ Rex, 3 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);
  });

  it("keeps a chat's own stored show when All chats is unset (compact by default)", async () => {
    h.rows.set("agent:main:main", { teamChatDisplay: "show" });
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    await rowRead();
    await waitFor(() => expect(shown()).toHaveLength(7));
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });

  it("wins the other way too: show in this chat while every chat hides", async () => {
    h.rows.set("agent:main:main", { teamChatDisplay: "show" });
    h.mode = "hide";
    await act(async () => {
      renderChat();
    });
    await settled("hide");
    await rowRead();
    await waitFor(() => expect(shown()).toHaveLength(7));
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });

  it("redraws the open chat at once when the chat is given its own mode, and follows All chats again on Use All chats setting", async () => {
    h.mode = "hide";
    await act(async () => {
      renderChat();
    });
    await screen.findByRole("button", { name: /Show 3 messages between agents/ });
    await rowRead();
    let answer!: (value: unknown) => void;
    h.request.mockImplementation((method: string, params?: unknown) =>
      method === "sessions.patch" ? new Promise((resolve) => (answer = resolve)) : Promise.resolve(answerRequest(method, params)),
    );

    await act(async () => {
      fireEvent.click(document.querySelector('[data-choose-own="compact"]')!);
    });
    // Before the instance answers.
    expect(document.querySelector('[data-team-chat-run="compact"]')).not.toBeNull();
    expect(shown()).toEqual(["u1", "a1", "a2"]);
    expect(h.request).toHaveBeenCalledWith("sessions.patch", { key: "agent:main:main", teamChatDisplay: "compact" });
    await act(async () => answer({ ok: true, payload: {} }));

    await act(async () => {
      fireEvent.click(document.querySelector('[data-choose-own="all"]')!);
    });
    expect(document.querySelector('[data-team-chat-run="hide"]')).not.toBeNull();
    expect(h.request).toHaveBeenCalledWith("sessions.patch", { key: "agent:main:main", teamChatDisplay: null });
    await act(async () => answer({ ok: true, payload: {} }));
  });

  it("goes back to what the chat had when the instance does not keep the change", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    await rowRead();
    h.request.mockImplementation(async (method: string, params?: unknown) =>
      method === "sessions.patch" ? { ok: false, error: { message: "no" } } : answerRequest(method, params),
    );
    await act(async () => {
      fireEvent.click(document.querySelector('[data-choose-own="show"]')!);
    });
    await waitFor(() => expect(shown()).toEqual(["u1", "a1", "a2"]));
    expect(document.querySelector('[data-team-chat-run="compact"]')).not.toBeNull();
  });

  it("follows a change made in another tab or device: the chat's sessions.changed is enough", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    await rowRead();
    await screen.findByRole("button", { name: /Mai ↔ Rex, 3 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);

    h.rows.set("agent:main:main", { teamChatDisplay: "show" });
    await act(async () => {
      emit("sessions.changed", { sessionKey: "agent:main:main", reason: "patch" });
    });
    await waitFor(() => expect(shown()).toHaveLength(7));
    expect(document.querySelector("[data-team-chat-run]")).toBeNull();
  });
});

/**
 * An opened run folding shut: its messages leave the layout at once, and copies of them fade out over their old place
 * (lib/leaving-ghost.ts). jsdom lays nothing out and animates nothing, so the thread's scroller, its rows' boxes and
 * `animate` are stood in for; what is under test is when a copy is made, and that it goes.
 */
describe("an opened run folding shut", () => {
  type Fade = { onfinish: (() => void) | null; cancel: () => void };
  const fades: Fade[] = [];

  async function openRun({ easing = true, reduced = false } = {}) {
    fades.length = 0;
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: reduced && query.includes("reduce"),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
    }));
    Object.defineProperty(HTMLElement.prototype, "animate", {
      configurable: true,
      value: () => {
        const fade: Fade = { onfinish: null, cancel: () => {} };
        fades.push(fade);
        return fade;
      },
    });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ top: 10, bottom: 50, left: 0, right: 300, width: 300, height: 40, x: 0, y: 10, toJSON: () => ({}) } as DOMRect);
    h.mode = "compact";
    let view!: ReturnType<typeof renderChat>;
    await act(async () => {
      view = renderChat();
    });
    view.container.style.overflowY = "auto";
    const layer = document.createElement("div");
    document.body.append(layer);
    const off = registerGhostLayer(view.container, { element: layer, easing: () => easing, left: () => 0 });
    const line = await screen.findByRole("button", { name: /Show team messages: Mai ↔ Rex, 3 messages/ });
    fireEvent.click(line);
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "t3", "a2"]);
    const fold = () =>
      act(async () => {
        fireEvent.click(line);
      });
    return { layer, fold, off };
  }

  /** The rows in the thread itself, not their copies. */
  const inThread = (layer: HTMLElement) => screen.queryAllByTestId(/^row-/).filter((row) => !layer.contains(row)).length;

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  });

  it("fades a copy of each message, out of reach, and leaves nothing behind", async () => {
    const { layer, fold, off } = await openRun();
    await fold();
    expect(inThread(layer)).toBe(3);
    expect(layer.children).toHaveLength(3);
    for (const copy of layer.children) expect(copy).toHaveAttribute("aria-hidden", "true");
    for (const fade of [...fades]) fade.onfinish?.();
    expect(layer.children).toHaveLength(0);
    off();
  });

  it("folds at once under reduced motion", async () => {
    const { layer, fold, off } = await openRun({ reduced: true });
    await fold();
    expect(inThread(layer)).toBe(3);
    expect(layer.children).toHaveLength(0);
    off();
  });

  it("folds at once for a reader away from the end, where the thread eases nothing", async () => {
    const { layer, fold, off } = await openRun({ easing: false });
    await fold();
    expect(inThread(layer)).toBe(3);
    expect(layer.children).toHaveLength(0);
    off();
  });
});

describe("a to-do list shown outside the chat", () => {
  const todo = (id: string) => ({ type: "tool-call", toolName: "todo", toolCallId: id, args: { action: "edit" }, result: { status: "ok", revision: 1, items: [] } });
  const latest = new Set([todoCallRenderKey("m2", "c2", 0)]);

  /** The calls the replies are told to draw. */
  function Drawn() {
    return <output>{[...(useContext(LatestTodoCallsContext) ?? [])].join(" ")}</output>;
  }
  const chatWith = (tabs: unknown[]) => (
    <OperatorIdentityProvider>
      <ChatItemsProvider
        sessionKey="agent:main:main"
        panels={{ state: { tabs, activeTabId: null, rev: 1 }, loaded: true } as unknown as PanelsApi}
        showsTabs
        readOnly={false}
      >
        <LatestTodoCallsContext.Provider value={latest}>
          <TeamChatRunsProvider sessionKey="agent:main:main" agentId="main">
            <Drawn />
          </TeamChatRunsProvider>
        </LatestTodoCallsContext.Provider>
      </ChatItemsProvider>
    </OperatorIdentityProvider>
  );

  it("is drawn in the thread at the call it was moved from alone, and at its newest again once it is back", () => {
    h.messages = [{ id: "m1", role: "assistant", content: [todo("c1")] }, { id: "m2", role: "assistant", content: [todo("c2")] }];
    const { rerender } = render(chatWith([{ id: "t1", kind: "todo", title: "To-do", source: { from: "c1" }, openedBy: "operator", openedAt: 1 }]));
    expect(screen.getByRole("status")).toHaveTextContent(todoCallRenderKey("m1", "c1", 0));
    expect(screen.getByRole("status")).not.toHaveTextContent("c2");
    rerender(chatWith([]));
    expect(screen.getByRole("status")).toHaveTextContent(todoCallRenderKey("m2", "c2", 0));
    expect(screen.getByRole("status")).not.toHaveTextContent("c1");
  });
});
