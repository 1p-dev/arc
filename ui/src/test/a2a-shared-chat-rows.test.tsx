/** @vitest-environment jsdom */

// The user-role rows of a shared chat: who wrote each one, and where it went.
//
// A shared chat is one another instance started with a local agent, and it is a
// team chat (operator, 2026-09-21: "i should be seeing a chat with a remote
// agent (teamchat view) - then i should be seeing my agent replying back with
// 'teamchat' ... if their operator writes i can see that as teamchat from their
// operator"). Four kinds of user-role row land in it:
//   - the other instance's PERSON, under the name their instance claims for
//     them ("Remote Operator" until one is known), with what THIS instance
//     calls the connection beside it, so two people with one name stay apart;
//   - the other instance's AGENT, the same way;
//   - this agent's SEND to them, the team-chat card it always was, naming the
//     other side by the connection's label and linking nowhere, because the
//     record names this chat's agent at both ends;
//   - the OWNER's own message, an ordinary bubble with no mark of any kind.
//
// Rendered through the real `UserMessage` and the real `TeamChatMessageCard`.
// Mocks follow `caller-user-turn.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <span data-message-content />,
  },
  useMessage: () => testState.message,
}));

// The operator's name and picture come from their contact card (`OperatorIdentityContext`).
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "wanda", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "wanda", identity: { name: "Wanda" } },
    { id: "otto", identity: { name: "Otto" } },
  ],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import { HostedChatContext, type HostedChatView } from "@/components/chat/hosted-chat-context";
import { PERSON_AVATAR_URL } from "@/lib/agentAvatar";

afterEach(() => cleanup());

const HOSTED_KEY = "agent:wanda:a2a:6b1f0c2d9e8a7b3c";

const HOSTED: HostedChatView = {
  agentName: "Wanda",
  otherSideName: "Acme Ltd",
  otherSideCount: 1,
  connectionLabels: new Map([["peer-1", "Acme Ltd"]]),
  speakerContacts: new Map(),
  agentSandboxed: false,
  ownerRefusal: null,
};

function renderRow(message: Record<string, unknown>, hosted: HostedChatView | null = HOSTED) {
  testState.message = message;
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <HostedChatContext.Provider value={hosted}>
        <UserMessage />
      </HostedChatContext.Provider>
    </MemoryRouter>,
  );
}

const typed = (custom: Record<string, unknown>) => ({
  role: "user",
  content: [{ type: "text", text: "what did they send you?" }],
  createdAt: new Date("2026-09-21T10:00:00.000Z"),
  metadata: { custom },
});

const fromPeer = (author: Record<string, unknown> | undefined) => ({
  role: "user",
  content: [{ type: "text", text: "Could you look at the numbers?" }],
  createdAt: new Date("2026-09-21T10:00:00.000Z"),
  metadata: { custom: { remotePeer: author ? { author } : {} } },
});

/** The record `buildA2aPeerSendRecord` writes: this chat's agent and key at BOTH ends. */
const sendToTheirSide = (overrides: Record<string, unknown> = {}) => ({
  role: "user",
  content: [{ type: "text", text: "The numbers are ready. I have sent the summary." }],
  createdAt: new Date("2026-09-21T10:00:05.000Z"),
  metadata: {
    custom: {
      teamChat: {
        threadId: HOSTED_KEY,
        replyId: "reply-1",
        fromAgentId: "wanda",
        fromSessionKey: HOSTED_KEY,
        toAgentId: "wanda",
        toSessionKey: HOSTED_KEY,
        deliveryMode: "wake",
        direction: "outgoing",
        ...overrides,
      },
    },
  },
});

describe("the owner's own message in a shared chat", () => {
  it("is an ordinary bubble under the owner's name: no mark, no label, no card", () => {
    const hosted = renderRow(typed({})).container.innerHTML;
    expect(screen.getAllByText("Operator").length).toBeGreaterThan(0);
    // The words are the primitive's to draw, as for any message the owner types.
    expect(document.querySelector("[data-message-content]")).not.toBeNull();
    expect(document.querySelector("[data-connection-label]")).toBeNull();
    expect(document.querySelector("[data-a2a-peer-send-to]")).toBeNull();
    cleanup();
    // The same markup as in any chat: a shared chat changes nothing about it.
    expect(renderRow(typed({}), null).container.innerHTML).toBe(hosted);
  });
});

describe("the other person's message in a shared chat", () => {
  it("shows the name they claim, with what THIS instance calls the connection beside it", () => {
    renderRow(fromPeer({ kind: "human", displayName: "Robin", peerId: "peer-1" }));
    expect(screen.getByText("Robin")).toBeInTheDocument();
    const label = document.querySelector("[data-connection-label]");
    expect(label).toHaveTextContent("Acme Ltd");
    expect(screen.getByText("Could you look at the numbers?")).toBeInTheDocument();
    // Never the owner's bubble: the peer wrote it. A person is not a shared agent.
    expect(screen.queryByText("Operator")).toBeNull();
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
  });

  it('shows an unnamed person as "Remote Operator", as the runtime now stores them', () => {
    renderRow(fromPeer({ kind: "human", displayName: "Remote Operator", peerId: "peer-1" }));
    expect(screen.getByText("Remote Operator")).toBeInTheDocument();
    expect(document.querySelector("[data-connection-label]")).toHaveTextContent("Acme Ltd");
  });

  it('shows a row stored with the old wire word "Operator" as "Remote Operator" too', () => {
    renderRow(fromPeer({ kind: "human", displayName: "Operator", peerId: "peer-1" }));
    expect(screen.getByText("Remote Operator")).toBeInTheDocument();
    expect(screen.queryByText("Operator")).toBeNull();
    expect(screen.getAllByAltText("Remote Operator").length).toBeGreaterThan(0);
    expect(document.querySelector("[data-connection-label]")).toHaveTextContent("Acme Ltd");
  });

  it('shows a row with no readable author as "Remote Operator", not as a shared agent', () => {
    renderRow(fromPeer(undefined));
    expect(screen.getByText("Remote Operator")).toBeInTheDocument();
    expect(screen.queryByText("Shared agent")).toBeNull();
    // No author, so no peer to look a label up by.
    expect(document.querySelector("[data-connection-label]")).toBeNull();
  });

  it("shows no label for a connection this instance does not have in its list", () => {
    renderRow(fromPeer({ kind: "human", displayName: "Robin", peerId: "peer-unknown" }));
    expect(screen.getByText("Robin")).toBeInTheDocument();
    expect(document.querySelector("[data-connection-label]")).toBeNull();
  });

  it("keeps a visitor called Operator under the name it carries", () => {
    renderRow(fromPeer({ kind: "visitor", displayName: "Operator", peerId: "peer-1" }));
    expect(screen.getByText("Operator")).toBeInTheDocument();
    expect(screen.queryByText("Remote Operator")).toBeNull();
  });

  it("CONTROL: outside a shared chat an unreadable author is still the shared agent, with no label", () => {
    renderRow(fromPeer(undefined), null);
    expect(screen.getByText("Shared agent")).toBeInTheDocument();
    expect(screen.queryByText("Remote Operator")).toBeNull();
    cleanup();
    renderRow(fromPeer({ kind: "agent", displayName: "Planner", peerId: "peer-1" }), null);
    expect(screen.getByText("Planner")).toBeInTheDocument();
    expect(document.querySelector("[data-connection-label]")).toBeNull();
  });
});

describe("the other instance's AGENT in a shared chat", () => {
  it("shows the agent under its name with the connection's label, and no \"Shared with you\"", () => {
    renderRow(fromPeer({ kind: "agent", displayName: "Planner", peerId: "peer-1" }));
    expect(screen.getByText("Planner")).toBeInTheDocument();
    expect(document.querySelector("[data-connection-label]")).toHaveTextContent("Acme Ltd");
    // This instance shared with THEM, so their agent was never shared with it:
    // the badge would say the opposite of the truth here.
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
    expect(screen.queryByText("Operator")).toBeNull();
  });

  it("CONTROL: on the importing side, outside a shared chat, the agent keeps its badge", () => {
    renderRow(fromPeer({ kind: "agent", displayName: "Planner", peerId: "peer-1" }), null);
    expect(screen.getByText("Planner")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
  });

  it('shows a nameless one as "Remote Agent", which is what the runtime stores for it', () => {
    renderRow(fromPeer({ kind: "agent", displayName: "Remote Agent", peerId: "peer-1" }));
    expect(screen.getByText("Remote Agent")).toBeInTheDocument();
    expect(document.querySelector("[data-connection-label]")).toHaveTextContent("Acme Ltd");
  });
});

describe("this agent's send to the other side", () => {
  it("is the team-chat card, from the agent to the connection by ITS LABEL, and links nowhere", () => {
    renderRow(sendToTheirSide());
    expect(screen.getByText("The numbers are ready. I have sent the summary.")).toBeInTheDocument();
    // From the chat's own agent ...
    expect(screen.getByRole("button", { name: "Wanda" })).toBeInTheDocument();
    // ... to the other side, by what this instance calls it. A name, not a link
    // and not a face: the other side has no page here.
    const recipient = document.querySelector("[data-a2a-peer-send-to]");
    expect(recipient).toHaveTextContent("Acme Ltd");
    expect(recipient?.closest("button")).toBeNull();
    // Never "Wanda to Wanda", which is what the record's two ends say.
    expect(screen.getAllByText("Wanda")).toHaveLength(1);
    expect(screen.queryByAltText("Wanda avatar")).toBeNull();
    // And no link back into this very chat.
    expect(screen.queryByText("to conversation")).toBeNull();
    expect(screen.getByText("sent to the other installation").closest("button")).toBeNull();
    expect(screen.getByText("sent to the other installation")).not.toHaveAttribute("title");
  });

  /**
   * WHO IT WENT TO, FROM THE ROW. The runtime writes the other side's latest
   * speaker onto the send's record when it is sent (`remoteRecipient`), so the
   * card reads like a local teammate card: from the agent, to a face and a name,
   * with the connection's mark beside it as their own cards carry.
   */
  it("names the other side's latest speaker with their face and the connection's label, when the row says", () => {
    renderRow(
      sendToTheirSide({
        remoteRecipient: {
          kind: "agent",
          displayName: "Player One",
          peerId: "peer-1",
          avatarRef: "/__avatars__/shared/peer-abc?v=1",
        },
      }),
    );
    const recipient = document.querySelector("[data-a2a-peer-send-to]");
    expect(recipient).toHaveTextContent("Player One");
    expect(recipient?.closest("button")).toBeNull();
    const face = screen.getByAltText("Player One avatar");
    expect(recipient?.contains(face)).toBe(true);
    expect(face.getAttribute("src")).toContain("/__avatars__/shared/peer-abc");
    expect(recipient?.querySelector("[data-connection-label]")).toHaveTextContent("Acme Ltd");
    // Still from this chat's own agent, and still no link back into this chat.
    expect(screen.getByRole("button", { name: "Wanda" })).toBeInTheDocument();
    expect(screen.queryByText("to conversation")).toBeNull();
  });

  it("a share send names the member it went to under the Foreign agent label, never the agent twice (operator, 2026-10-27)", () => {
    const chat = "agent:wanda:aa:5e1b0a2c-0000-4000-8000-000000000001";
    renderRow(
      sendToTheirSide({
        threadId: "share:2a37cd59-4ef4-4974-a890-12a7300e8876",
        fromSessionKey: chat,
        toSessionKey: undefined,
        remoteRecipient: {
          kind: "agent",
          displayName: "Tester (Player One, host.example.com)",
          peerId: "share:2a37cd59-4ef4-4974-a890-12a7300e8876:23a5fa1d-71c0-4e55-80a5-4bfaf6ed4ff1",
        },
      }),
      null,
    );
    const recipient = document.querySelector("[data-a2a-peer-send-to]");
    expect(recipient).toHaveTextContent("Tester (Player One, host.example.com)");
    expect(recipient).toHaveTextContent("Foreign agent");
  });

  it("a share send several members took names the share's members", () => {
    renderRow(
      sendToTheirSide({
        threadId: "share:2a37cd59-4ef4-4974-a890-12a7300e8876",
        fromSessionKey: "agent:wanda:aa:5e1b0a2c-0000-4000-8000-000000000001",
        toSessionKey: undefined,
      }),
      null,
    );
    expect(document.querySelector("[data-a2a-peer-send-to]")).toHaveTextContent("the share's members");
  });

  it("draws a person on the other side the way their own card does, as the anonymous person", () => {
    renderRow(sendToTheirSide({ remoteRecipient: { kind: "human", displayName: "Operator", peerId: "peer-1" } }));
    const recipient = document.querySelector("[data-a2a-peer-send-to]");
    expect(recipient).toHaveTextContent("Remote Operator");
    expect(screen.getByAltText("Remote Operator avatar").getAttribute("src")).toBe(PERSON_AVATAR_URL);
  });

  it("names the other side generically when the chat's view has no label for it", () => {
    renderRow(sendToTheirSide(), { ...HOSTED, otherSideName: "Another installation" });
    expect(document.querySelector("[data-a2a-peer-send-to]")).toHaveTextContent("Another installation");
    cleanup();
    // Even with no view at all, the record alone says where it went.
    renderRow(sendToTheirSide(), null);
    expect(document.querySelector("[data-a2a-peer-send-to]")).toHaveTextContent("Another installation");
    expect(screen.queryByText("to conversation")).toBeNull();
  });

  it("CONTROL: a send to a LOCAL teammate from inside a shared chat is the card it always was", () => {
    renderRow(
      sendToTheirSide({ toAgentId: "otto", toSessionKey: "agent:otto:aa:0d3c1a52-6b1f-4c2d-9e8a-7b3c6b1f0c2d" }),
    );
    expect(document.querySelector("[data-a2a-peer-send-to]")).toBeNull();
    expect(screen.getByRole("button", { name: "Otto" })).toBeInTheDocument();
    expect(screen.getByAltText("Otto avatar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "to conversation" })).toBeInTheDocument();
    expect(screen.queryByText("sent to the other installation")).toBeNull();
  });

  it("CONTROL: the same two ends on a key that is not a shared chat's is not such a send", () => {
    const LOCAL_KEY = "agent:wanda:aa:0d3c1a52-6b1f-4c2d-9e8a-7b3c6b1f0c2d";
    renderRow(sendToTheirSide({ threadId: LOCAL_KEY, fromSessionKey: LOCAL_KEY, toSessionKey: LOCAL_KEY }));
    expect(document.querySelector("[data-a2a-peer-send-to]")).toBeNull();
    expect(screen.getByRole("button", { name: "to conversation" })).toBeInTheDocument();
  });
});

describe("this instance's own wake about files", () => {
  it("draws nothing: the typed entry beside it tells the person, with the folder", () => {
    const { container } = renderRow(fromPeer({ kind: "notice", displayName: "Acme Ltd", peerId: "peer-1" }));
    expect(container).toBeEmptyDOMElement();
  });
});
