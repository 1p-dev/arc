/** @vitest-environment jsdom */

// A coding harness speaking in the operator's own chat.
//
// A harness the operator connected over MCP (Claude Code, Codex, Cursor) writes
// into ordinary chats, not only shared ones, and its rows arrive as a peer's do:
// `remote_peer` with an author block whose peer id is `mcp:<key id>`. The chat
// draws it by its contact's name and face, like any speaker who is not the
// operator, and never marks it "Shared with you": nothing was shared with this
// installation, the operator made the key.
//
// Rendered through the real `UserMessage` and the real `TeamChatMessageCard`,
// with the mocks of `a2a-shared-chat-contact-names.test.tsx`, in a chat that is
// NOT a shared one: the contacts come from the chat's own read
// (`ChatSpeakerContactsContext`), not from a shared chat's view.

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
  useAgentList: () => [{ id: "wanda", name: "Wanda" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import { ChatSpeakerContactsContext } from "@/components/chat/chat-speakers-context";
import { remoteSpeakerKey, type RemoteSpeakerContact } from "@/lib/remoteContacts";

afterEach(() => cleanup());

const HARNESS_AUTHOR = { kind: "agent", displayName: "Claude Code (laptop)", peerId: "mcp:ak_laptop" } as const;

const HARNESS: RemoteSpeakerContact = {
  id: "contact_laptop",
  listId: "list_connections",
  displayName: "Claude Code (laptop)",
  handle: "c-7kq2",
  isAgent: true,
  verified: true,
};

function fromSpeaker(author: Record<string, unknown>) {
  return {
    role: "user",
    content: [{ type: "text", text: "The build is green again." }],
    createdAt: new Date("2026-09-23T10:00:00.000Z"),
    metadata: { custom: { remotePeer: { author } } },
  };
}

function renderRow(message: Record<string, unknown>, contacts: Array<[Record<string, string>, RemoteSpeakerContact]>) {
  testState.message = message;
  return render(
    <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <ChatSpeakerContactsContext.Provider
        value={
          new Map(
            contacts.map(([author, contact]) => [
              remoteSpeakerKey(author as { peerId: string; kind: string; displayName: string }),
              contact,
            ]),
          )
        }
      >
        <UserMessage />
      </ChatSpeakerContactsContext.Provider>
    </MemoryRouter>,
  );
}

describe("a coding harness in the operator's own chat", () => {
  it("is drawn by its contact, with the tick, and opens the contact", () => {
    renderRow(fromSpeaker(HARNESS_AUTHOR), [[HARNESS_AUTHOR, HARNESS]]);

    expect(screen.getByRole("button", { name: "Open Claude Code (laptop)'s contact (c-7kq2)" })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Verified" })).toBeInTheDocument();
  });

  it("says it arrived via MCP, never \"from conversation\" (operator 2026-10-13)", () => {
    renderRow(fromSpeaker(HARNESS_AUTHOR), [[HARNESS_AUTHOR, HARNESS]]);
    expect(screen.getByText("via MCP")).toHaveAttribute("data-team-chat-via", "mcp");
    expect(screen.queryByText(/(from|to) conversation/)).toBeNull();
  });

  it("is never marked as an agent shared with this installation", () => {
    renderRow(fromSpeaker(HARNESS_AUTHOR), [[HARNESS_AUTHOR, HARNESS]]);
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
    cleanup();

    // Nor without a contact: the badge rests on who it is, not on what was read.
    renderRow(fromSpeaker(HARNESS_AUTHOR), []);
    expect(screen.getByText("Claude Code (laptop)")).toBeInTheDocument();
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
  });

  it("leaves an agent on a connected installation marked as shared", () => {
    // The control: the same row from a connected installation's agent, outside
    // a shared chat, keeps the badge it always had.
    renderRow(fromSpeaker({ kind: "agent", displayName: "Rae", peerId: "peer-acme" }), []);
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
  });
});

describe("a coding-harness session reporting to its starter (manager_respond)", () => {
  // The runtime names it by its session key, because the starter answers by
  // that key. The chat shows the harness and a short tag, with the harness's
  // logo, and keeps the key where a person or an agent can read it.
  const SESSION_KEY = "agent:claude:acp:c646a4a3-1b2a-463e-a310-3982d0e40145";
  const CODEX_KEY = "agent:codex:acp:0f9e8d7c-1111-4222-8333-444455556b2e";
  const sessionAuthor = (key: string, label?: string) =>
    ({ kind: "agent", displayName: label ? `${label} (${key})` : key, peerId: `mcp:${key}` }) as const;

  it("reads \"Claude Code · 145\" with its logo, not the session key", () => {
    renderRow(fromSpeaker(sessionAuthor(SESSION_KEY)), []);

    const name = screen.getByText("Claude Code · 145");
    expect(name).toBeInTheDocument();
    expect(screen.queryByText(SESSION_KEY)).toBeNull();
    const logo = document.querySelector<HTMLImageElement>("img[src$='harness-logos/claude.svg']");
    expect(logo).not.toBeNull();
  });

  it("keeps the full key in the tooltip, so the chat can see the id", () => {
    renderRow(fromSpeaker(sessionAuthor(SESSION_KEY, "fix the build")), []);

    expect(screen.getByText("Claude Code · 145")).toHaveAttribute("title", `Session ${SESSION_KEY}`);
    expect(document.querySelector(`[data-harness-session="${SESSION_KEY}"]`)).not.toBeNull();
  });

  it("names Codex the same way, with its own logo and tag", () => {
    renderRow(fromSpeaker(sessionAuthor(CODEX_KEY)), []);

    expect(screen.getByText("Codex · b2e")).toBeInTheDocument();
    expect(document.querySelector("img[src$='harness-logos/codex.svg']")).not.toBeNull();
  });

  it("tells two sessions of one harness apart by their tags", () => {
    renderRow(fromSpeaker(sessionAuthor("agent:claude:acp:aaaaaaaa-0000-4000-8000-000000000abc")), []);
    expect(screen.getByText("Claude Code · abc")).toBeInTheDocument();
    cleanup();
    renderRow(fromSpeaker(sessionAuthor("agent:claude:acp:bbbbbbbb-0000-4000-8000-000000000def")), []);
    expect(screen.getByText("Claude Code · def")).toBeInTheDocument();
  });

  it("is still not a shared agent, and a key's harness keeps the name it was given", () => {
    renderRow(fromSpeaker(sessionAuthor(SESSION_KEY)), []);
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
    cleanup();

    renderRow(fromSpeaker(HARNESS_AUTHOR), []);
    expect(screen.getByText("Claude Code (laptop)")).toBeInTheDocument();
    expect(document.querySelector("[data-harness-session]")).toBeNull();
  });
});
