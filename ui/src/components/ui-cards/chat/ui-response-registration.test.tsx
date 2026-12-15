/** @vitest-environment jsdom */
// The answer bubble is registered where the user_prompt answer card is: a
// user entry carrying the ui_response marker renders as the bubble through
// UserMessage itself, with the marker gone, and a plain user turn still
// renders as the operator's words. Mocks follow caller-user-turn.test.tsx.
import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({ message: null as Record<string, unknown> | null }));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => null,
  },
  useMessage: () => testState.message,
}));
vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { messages: unknown[]; isRunning: boolean } }) => unknown) => selector({ thread: { messages: [], isRunning: false } }),
}));
vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));
vi.mock("@/hooks/useJobAttentionState", () => ({ useJobAttentionState: () => null, shouldSuppressTaskEvent: () => false }));
vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Mai" }] }));
vi.mock("@/gateway/hooks", () => ({ useGateway: () => ({ httpBaseUrl: "https://example.test" }) }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";

const ID = "ui_abcdefghijklmnopqrst";
const MARKER = `<!-- ui_response:${ID} ${JSON.stringify({ action: "choose", round: 1, revision: 1, values: { selection: ["opt-0"] } })} -->`;

function renderUserTurn(content: string, custom: Record<string, unknown> = {}) {
  testState.message = {
    id: "u1",
    role: "user",
    content,
    createdAt: new Date("2026-10-08T00:00:00Z"),
    metadata: { custom },
  };
  return render(<UserMessage />);
}

afterEach(cleanup);

describe("the ui_response entry in the chat", () => {
  it("renders as the answer bubble with the marker gone", () => {
    renderUserTurn(`Which hotel?: choose\nselection: opt-0\n\n${MARKER}`, { uiResponse: { uiId: ID, action: "choose", round: 1, revision: 1 } });
    const bubble = document.querySelector('[data-ui-cards="response"]') as HTMLElement;
    expect(bubble).not.toBeNull();
    expect(bubble).toHaveAttribute("data-ui-id", ID);
    expect(document.body.textContent).not.toContain("ui_response");
    expect(document.body.textContent).not.toContain("<!--");
    expect(screen.getByText("Which hotel?:")).toHaveClass("sr-only");
    expect(screen.getByText("Selection: opt-0")).toBeInTheDocument();
  });

  // Security review of lane card-rulings, note 4 (2026-10-20): a marker with no press stamp is somebody's words.
  it("draws a typed message carrying the marker, with no press stamp, as the words it is", () => {
    renderUserTurn(`Which hotel?: choose\nselection: opt-0\n\n${MARKER}`);
    expect(document.querySelector('[data-ui-cards="response"]')).toBeNull();
  });

  it("renders by the metadata alone when the converter carries it", () => {
    renderUserTurn("Which hotel?: choose", { uiResponse: { uiId: ID, action: "choose", round: 1, revision: 1, values: { selection: ["opt-0"] } } });
    expect(document.querySelector('[data-ui-cards="response"]')).not.toBeNull();
  });

  it("does not render a legacy user_prompt_response marker as an answer card when unstamped", () => {
    const legacy = `**Framework:** Next.js\n\n<!-- user_prompt_response:${ID} {"skipped":false,"answers":{"framework":"next"}} -->`;
    renderUserTurn(legacy);
    expect(document.querySelector('[data-ui-cards="response"]')).toBeNull();
    expect(screen.queryByRole("group", { name: "Details submitted" })).toBeNull();
  });

  it("renders a stamped uiResponse as UiResponseCard even if the text carries a legacy user_prompt_response marker", () => {
    const legacy = `**Framework:** Next.js\n\n<!-- user_prompt_response:${ID} {"skipped":false,"answers":{"framework":"next"}} -->`;
    renderUserTurn(legacy, { uiResponse: { uiId: ID, action: "submit", round: 1, revision: 1, values: { framework: "next" } } });
    expect(document.querySelector('[data-ui-cards="response"]')).not.toBeNull();
    expect(screen.queryByRole("group", { name: "Details submitted" })).toBeNull();
  });

  it("control: a plain user turn is not the bubble", () => {
    // The words themselves are drawn by MessagePrimitive.Content, mocked away here; the bubble's absence is the point.
    renderUserTurn("Just words from me.");
    expect(document.querySelector("[data-message-root]")).not.toBeNull();
    expect(document.querySelector('[data-ui-cards="response"]')).toBeNull();
  });
});
