/** @vitest-environment jsdom */

// A message the runtime itself wrote into a chat (a job's resume prompt, the
// resume after a reload) is stored with `inter_session` provenance and no
// sender session, so it is drawn as a teammate card. Nothing names a sender,
// and the card used to fall through to the literal "Agent", which names
// nobody. Its sender is the installation, by the name the operator gave it.
//
// A row that does name a session keeps that agent's name.
//
// Rendered through the real converter, `UserMessage` and `TeamChatMessageCard`.
// Mocks follow `team-chat-card-show-more.test.tsx`.

import type { ReactNode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

const testState = vi.hoisted(() => ({
  message: null as Record<string, unknown> | null,
  gateway: {
    httpBaseUrl: "https://example.test",
    request: async (method: string) => ({
      ok: true,
      payload: method === "site.settings.get" ? { settings: { siteName: "Acme Desk" } } : {},
    }),
  },
}));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: {
    Root: ({ children }: { children: ReactNode }) => <div data-message-root>{children}</div>,
    Content: () => <span data-message-content />,
  },
  useMessage: () => testState.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean } }) => unknown) =>
    selector({ thread: { isRunning: false } }),
}));

vi.mock("@/contexts/OperatorIdentityContext", () => ({
  useOperatorIdentity: () => ({ displayName: "Operator", initials: "O", cardPath: "/manage/contacts", ready: true }),
}));

vi.mock("@/hooks/useJobAttentionState", () => ({
  useJobAttentionState: () => null,
  shouldSuppressTaskEvent: () => false,
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:subagent:worker", sendMessage: vi.fn() }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [
    { id: "main", name: "Mai" },
    { id: "general", name: "General" },
  ],
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => testState.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/lib/generate-icon", () => ({ updateAppIcons: vi.fn() }));

vi.mock("@/components/chat/SubagentInline", () => ({
  SubagentInlineTranscript: () => null,
}));

vi.mock("@/components/assistant-ui/thread/message-parts", async () => {
  const actual = await vi.importActual<typeof import("@/components/assistant-ui/thread/message-parts")>(
    "@/components/assistant-ui/thread/message-parts",
  );
  return {
    ...actual,
    MessageOverflowMenu: () => <button type="button">Message actions</button>,
  };
});

import { UserMessage } from "@/components/assistant-ui/thread/UserMessage";
import { SiteSettingsProvider } from "@/contexts/SiteSettingsContext";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

const RELOAD_RESUME = "[System] Your previous turn was interrupted by a gateway reload. Continue where you left off.";

let seq = 0;

/** A stored user row with the given provenance, as chat.history returns it, through the real converter. */
function storedRow(provenance: Record<string, unknown>) {
  // A row of its own each time: the converter keeps a converted row by its
  // place and time, and the sender session is not part of that key.
  seq += 1;
  const [row] = convertToThreadMessages(
    mapRawChatMessages([
      {
        role: "user",
        content: RELOAD_RESUME,
        timestamp: Date.UTC(2026, 10, 11, 9, 0, seq),
        provenance,
        __playerOne: { seq },
      },
    ]),
  );
  return row as unknown as Record<string, unknown>;
}

function renderRow(message: Record<string, unknown>, wrap: (row: ReactNode) => ReactNode = (row) => row) {
  testState.message = { isLast: false, status: { type: "complete", reason: "stop" }, ...message };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      {wrap(<UserMessage />)}
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
});

describe("the sender of a message the runtime wrote", () => {
  it("is the installation, not a sender called Agent", () => {
    renderRow(storedRow({ kind: "inter_session", sourceTool: "subagent_orphan_recovery" }));

    expect(screen.getByText("Player One")).toBeInTheDocument();
    expect(screen.queryByText("Agent")).toBeNull();
    // The operator did not write it either.
    expect(screen.queryByText("Operator")).toBeNull();
  });

  it("uses the name the operator gave the installation", async () => {
    renderRow(storedRow({ kind: "inter_session", sourceTool: "job_resume" }), (row) => (
      <SiteSettingsProvider>{row}</SiteSettingsProvider>
    ));

    await waitFor(() => expect(screen.getByText("Acme Desk")).toBeInTheDocument());
    expect(screen.queryByText("Player One")).toBeNull();
    expect(screen.queryByText("Agent")).toBeNull();
  });

  it("leaves a row that names its sender session under that agent's name", () => {
    renderRow(
      storedRow({ kind: "inter_session", sourceSessionKey: "agent:general:main", sourceTool: "sessions_spawn" }),
    );

    expect(screen.getByRole("button", { name: "General" })).toBeInTheDocument();
    expect(screen.queryByText("Player One")).toBeNull();
  });
});
