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
  useAgentList: () => [{ id: "wanda", identity: { name: "Wanda" } }],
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
