/** @vitest-environment jsdom */

// The agent's own words in a shared chat are an ordinary reply.
//
// A shared chat is a team chat: what the agent SAYS stays here, with the owner
// of this instance, and the other side sees only what it SENDS them, which is a
// team-chat card (`a2a-shared-chat-rows.test.tsx`). So the agent's prose gets no
// mark, no label and no different look, whoever it was answering. What is pinned
// here is exactly that: the real `AssistantMessage` draws the same markup in a
// shared chat as in any other. Mocks follow `assistant-message-tool-state.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  },
  useMessage: () => testState.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) =>
    selector({ thread: { isRunning: false }, message: testState.message }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "wanda", sessionKey: "agent:wanda:a2a:6b1f0c2d9e8a7b3c" }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "wanda", name: "Wanda" }],
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/wanda.png",
  handleAvatarError: vi.fn(),
}));

vi.mock("@/lib/avatarPop", () => ({ avatarPopClass: () => "" }));

vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));

vi.mock("@/components/chat/AudioMessagePart", () => ({ AudioMessagePart: () => null }));

vi.mock("@/components/assistant-ui/thread/activity", () => ({
  CliConsole: () => null,
  UserPromptCardWrapper: () => null,
  ToolCallDetail: () => null,
  ReasoningDetail: () => null,
}));

vi.mock("@/contexts/SubagentInlineContext", () => ({
  useSubagentInline: () => ({ showInline: false }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));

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

import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import { HostedChatContext, type HostedChatView } from "@/components/chat/hosted-chat-context";

afterEach(() => cleanup());

const HOSTED: HostedChatView = {
  agentName: "Wanda",
  otherSideName: "Acme Ltd",
  otherSideCount: 1,
  connectionLabels: new Map([["peer-1", "Acme Ltd"]]),
  speakerContacts: new Map(),
  agentSandboxed: false,
  ownerRefusal: null,
};

function renderAnswer(hosted: HostedChatView | null) {
  testState.message = {
    id: "answer-1",
    content: [{ type: "text", text: "They sent two files. I have not opened them." }],
    createdAt: new Date("2026-09-21T10:00:05Z"),
    isLast: true,
    status: { type: "complete" },
    metadata: { custom: { agentId: "wanda" } },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <HostedChatContext.Provider value={hosted}>
        <AssistantMessage />
      </HostedChatContext.Provider>
    </MemoryRouter>,
  );
}

describe("the agent's ordinary prose in a shared chat", () => {
  it("is an ordinary reply under the agent's name, with nothing about the other side on it", () => {
    const { container } = renderAnswer(HOSTED);
    expect(screen.getByText("They sent two files. I have not opened them.")).toBeInTheDocument();
    expect(screen.getAllByText("Wanda").length).toBeGreaterThan(0);
    expect(container.querySelector("[data-connection-label]")).toBeNull();
    expect(container.querySelector("[data-a2a-peer-send-to]")).toBeNull();
    expect(container.textContent).not.toContain("Acme Ltd");
    expect(container.textContent).not.toContain("sent to the other installation");
  });

  it("is drawn exactly as in any other chat", () => {
    const shared = renderAnswer(HOSTED).container.innerHTML;
    cleanup();
    expect(renderAnswer(null).container.innerHTML).toBe(shared);
  });
});
