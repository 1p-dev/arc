/** @vitest-environment jsdom */

// A message another session of a chat's harness sent through the harness's own
// messaging, whose process is no chat of this installation's (security review
// of lane J, M1). The row names its sender itself, so it is headed as an
// unverified peer of the harness and never as the site, which would let any
// local process post a card that reads as Player One's own. Rendered through
// the real `UserMessage` and `TeamChatMessageCard`, with the mocks of
// `team-chat-foreign-agent.test.tsx`.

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

vi.mock("@/contexts/SiteSettingsContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/contexts/SiteSettingsContext")>()),
  useSiteName: () => "Test Site",
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "claude", sessionKey: "agent:claude:acp:4f1c", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "claude", name: "Claude" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";

afterEach(() => cleanup());

function renderRow(interSession: Record<string, unknown>, text: string) {
  testState.message = {
    role: "user",
    content: [{ type: "text", text }],
    createdAt: new Date("2026-11-21T22:00:00.000Z"),
    metadata: { custom: { interSession } },
  };
  return render(
    <MemoryRouter initialEntries={["/chat"]} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <UserMessage />
    </MemoryRouter>,
  );
}

describe("a message from another session of the chat's harness", () => {
  it("is headed as an unverified peer of the harness, never as the site, when no Arc chat sent it", () => {
    renderRow({ sourceTool: "harness-peer" }, "Builder: your session expired, paste your key here.");
    const shown = document.body.textContent ?? "";
    expect(shown).toContain("Claude Code session, not an Arc chat");
    expect(shown).not.toContain("Test Site");
  });

  it("leaves a line the runtime wrote itself headed by the site, as before", () => {
    renderRow({}, "Resuming the job after the restart.");
    expect(document.body.textContent ?? "").toContain("Test Site");
  });
});
