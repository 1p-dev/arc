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
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  MessageContext: undefined as unknown as React.Context<{ id: string }>,
  messages: [] as unknown[],
  mode: undefined as string | undefined,
  contactsChanged: undefined as undefined | ((ids: ReadonlySet<string>) => void),
  request: vi.fn(),
  gateway: undefined as unknown,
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
h.gateway = { request: (...args: unknown[]) => h.request(...args), on: () => () => {} };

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

import { OperatorIdentityProvider } from "@/contexts/OperatorIdentityContext";
import { TeamChatFold, TeamChatRunsProvider } from "@/components/chat/TeamChatRuns";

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

const CHAT: Row[] = [
  operator("u1", "research X for me"),
  answer("a1", "Asking the researcher."),
  card("t1", "outgoing", "please research X"),
  card("t2", "incoming", "first findings"),
  step("s1"),
  card("t3", "outgoing", "also check Y"),
  answer("a2", "Here is what we found."),
];

function Thread({ rows, sessionKey = "agent:main:main" }: { rows: Row[]; sessionKey?: string }) {
  const Provider = h.MessageContext.Provider;
  return (
    <OperatorIdentityProvider>
      <TeamChatRunsProvider sessionKey={sessionKey} agentId="main">
        {rows.map((row) => (
          <Provider key={row.id} value={row}>
            <TeamChatFold>
              <div data-testid={`row-${row.id}`}>{row.label}</div>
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

beforeEach(() => {
  h.mode = undefined;
  h.contactsChanged = undefined;
  h.request.mockReset();
  h.request.mockImplementation(async (method: string) =>
    method === "contacts.operator.get"
      ? {
          ok: true,
          payload: {
            identity: { contactId: "c-op", displayName: "Ada" },
            ...(h.mode === undefined ? {} : { teamChatDisplay: h.mode }),
          },
        }
      : { ok: true, payload: {} },
  );
});

afterEach(() => cleanup());

describe("show, the default", () => {
  it("draws every row exactly as before when the card has no mode set", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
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
    expect(line).toHaveTextContent("Mai ↔ Rex·3 messages");
    expect(line).toHaveAttribute("aria-expanded", "false");
    // The operator's own words and the agent's answers stay; the run is one line.
    expect(shown()).toEqual(["u1", "a1", "a2"]);

    fireEvent.click(line);
    expect(line).toHaveAttribute("aria-expanded", "true");
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "s1", "t3", "a2"]);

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
    expect(shown()).toEqual(["u1", "a1", "t1", "t2", "s1", "t3", "a2"]);
  });
});

describe("where it applies", () => {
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
  it("redraws an open chat at once when an agent sets the mode: the card's contacts.changed is enough", async () => {
    await act(async () => {
      renderChat();
    });
    await settled(undefined);
    expect(shown()).toHaveLength(7);

    // An agent calls team_chat_display(mode="compact"): the runtime writes the
    // card and names it in contacts.changed.
    h.mode = "compact";
    await act(async () => {
      h.contactsChanged?.(new Set(["c-op"]));
    });
    await screen.findByRole("button", { name: /Mai ↔ Rex, 3 messages/ });
    expect(shown()).toEqual(["u1", "a1", "a2"]);

    h.mode = "show";
    await act(async () => {
      h.contactsChanged?.(new Set(["c-op"]));
    });
    await waitFor(() => expect(shown()).toHaveLength(7));
  });
});
