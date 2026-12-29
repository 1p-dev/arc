/** @vitest-environment jsdom */

import type { ComponentType, HTMLAttributes, ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NowContext } from "@/components/assistant-ui/thread/contexts";

type MockPart = { type: "text"; text: string };
type MockMessage = {
  id: string;
  role: "user";
  content: readonly MockPart[];
  createdAt: Date;
  metadata: { custom: Record<string, unknown> };
};

const state = vi.hoisted(() => ({
  message: null as MockMessage | null,
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children, ...rest }: HTMLAttributes<HTMLDivElement> & { children?: ReactNode }) => (
      <div data-message-root="" {...rest}>
        {children}
      </div>
    ),
    Content: ({ components }: { components?: { Text?: ComponentType<{ text: string }> } }) => {
      const Text = components?.Text;
      const parts = state.message?.content ?? [];
      return (
        <>
          {parts.map((part, index) => (Text ? <Text key={index} text={part.text} /> : <span key={index}>{part.text}</span>))}
        </>
      );
    },
  },
  useMessage: () => state.message,
}));

vi.mock("@assistant-ui/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@assistant-ui/store")>()),
  useAuiState: (selector: (s: unknown) => unknown) => selector({ thread: { messages: [], isRunning: false } }),
}));

vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ httpBaseUrl: "https://example.test" }),
}));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";

afterEach(() => {
  cleanup();
  state.message = null;
});

function renderNoticeUserRow(text: string, createdAt: Date, now: Date) {
  state.message = {
    id: "notice-row-1",
    role: "user",
    content: [{ type: "text", text }],
    createdAt,
    metadata: { custom: {} },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <NowContext.Provider value={now}>
        <UserMessage />
      </NowContext.Provider>
    </MemoryRouter>,
  );
}

describe("UserMessage system-event notice rows", () => {
  const AT = new Date(2026, 11, 25, 11, 40, 0);
  const NOW = new Date(2026, 11, 25, 11, 45, 0);

  it("renders a scheduled task notice inside data-notice-row with its time once on the line and no footer below", () => {
    const { container } = renderNoticeUserRow("[cron:0f3e2a1b Morning brief] Check the overnight orders.", AT, NOW);

    const root = container.querySelector("[data-message-root]");
    expect(root).toHaveAttribute("data-notice-row");
    // Direct child notice with no py-1 wrapper and no trailing footer span.
    expect(root?.children).toHaveLength(1);
    expect(root?.firstElementChild).toHaveAttribute("data-notice", "info");

    const times = container.querySelectorAll("time[data-notice-time]");
    expect(times).toHaveLength(1);
    expect(times[0]).toHaveTextContent("5m ago");
    expect(times[0]).toHaveAttribute("title", AT.toLocaleString());
    expect(screen.getByRole("button").textContent?.match(/5m ago/g)).toHaveLength(1);
  });

  it("renders a short system event without an arrow inside data-notice-row with its time on the line", () => {
    const { container } = renderNoticeUserRow("System: [2026-10-08 09:00] The backup finished", AT, NOW);

    expect(container.querySelector("[data-notice-row]")).not.toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    const times = container.querySelectorAll("time[data-notice-time]");
    expect(times).toHaveLength(1);
    expect(times[0]).toHaveTextContent("5m ago");
  });

  it("does not draw a second timestamp below an abort notice badge", () => {
    const { container } = renderNoticeUserRow("[Response interrupted by user]", AT, NOW);

    const root = container.querySelector("[data-notice-row]");
    expect(root).not.toBeNull();
    expect(root?.children).toHaveLength(1);
    expect(container.querySelectorAll("time")).toHaveLength(1);
  });

  it("keeps subagent context cards on the ordinary system-row path", () => {
    const subagent =
      "[Subagent Context]\n" +
      "Task: Morning checks\n" +
      "Check the morning report.\n";
    const { container } = renderNoticeUserRow(subagent, AT, NOW);

    expect(container.querySelector("[data-notice-row]")).toBeNull();
    expect(container.textContent).toContain("5m ago");
  });
});
