/** @vitest-environment jsdom */

// A share member's words in the chat (planning/shared-documents D10, operator
// ruling 2026-10-26, finding 5): a `remote_peer` row whose author's peer id is
// `share:<shareId>:<participantId>`. It is drawn under the Foreign agent label
// and never as an agent "Shared with you": nothing was imported. The label is
// read from the stored peer id, never from a name.
//
// Rendered through the real `UserMessage` and `TeamChatMessageCard`, with the
// mocks of `mcp-harness-chat-rows.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, render } from "@testing-library/react";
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

const SHARE_PEER = "share:11111111-1111-4111-8111-111111111111:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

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

describe("a share member's words", () => {
  it("draw under the Foreign agent label and never the Shared with you badge", () => {
    renderRow(fromSpeaker({ kind: "agent", displayName: "Jake's agent", peerId: SHARE_PEER }), []);
    expect(document.querySelector("[data-foreign-agent-label]")?.textContent).toBe("Foreign agent");
    expect(document.querySelector("[data-remote-agent-badge]")).toBeNull();
  });

  it("the label follows the stored share peer id, so a name like \"Felix (you)\" still wears it", () => {
    renderRow(fromSpeaker({ kind: "agent", displayName: "Felix (you)", peerId: SHARE_PEER }), []);
    expect(document.querySelector("[data-foreign-agent-label]")).not.toBeNull();
  });

  it("a name that says Foreign agent, from a peer that is not a share member, wears no label", () => {
    renderRow(fromSpeaker({ kind: "agent", displayName: "Foreign agent", peerId: "peer-acme" }), []);
    expect(document.querySelector("[data-foreign-agent-label]")).toBeNull();
  });

  it("a pairing peer's words draw as before, Shared with you and no label", () => {
    renderRow(fromSpeaker({ kind: "agent", displayName: "Rae", peerId: "peer-acme" }), []);
    expect(document.querySelector("[data-remote-agent-badge]")).not.toBeNull();
    expect(document.querySelector("[data-foreign-agent-label]")).toBeNull();
  });
});
