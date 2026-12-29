/** @vitest-environment jsdom */

// A remote live voice call's lines (Fast voice) in the chat.
//
// On such a call a provider's voice model talks with the operator, not the
// agent, and every saved line carries who spoke and the provider that served
// the call. The voice model's lines are drawn as that provider, by its name and
// its square logo from the provider logos, and never folded into the agent's
// own reply; a provider without a logo gets its initials, as everywhere else.
// A chained call's rows carry no record and stay the agent's. Mocks follow
// `a2a-shared-chat-agent-prose.test.tsx`.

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
  useChatComposer: () => ({ agentName: "wanda", sessionKey: "agent:wanda:voice:call-1" }),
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
import { PROVIDER_LOGOS } from "@/lib/providerLogos";
import { convertToThreadMessages, mapRawChatMessages } from "@/lib/message-converter";

afterEach(() => cleanup());

function renderLine(text: string, custom: Record<string, unknown>) {
  testState.message = {
    id: "line-1",
    content: [{ type: "text", text }],
    createdAt: new Date("2026-09-24T19:17:52Z"),
    isLast: true,
    status: { type: "complete" },
    metadata: { custom },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

const VOICE_MODEL = { speaker: "voice-model", provider: "openai", model: "gpt-realtime" };

describe("the voice model's line", () => {
  it("is drawn as the provider that served the call, by its name and its square logo", () => {
    const { container } = renderLine("I know your name is Frank.", {
      agentId: "wanda",
      provider: "player-one",
      model: "gateway-injected",
      remoteLiveVoice: VOICE_MODEL,
    });

    expect(screen.getByText("I know your name is Frank.")).toBeTruthy();
    expect(screen.getAllByText("OpenAI").length).toBeGreaterThan(0);
    expect(screen.queryByText("Wanda")).toBeNull();
    const logos = [...container.querySelectorAll("[data-remote-live-voice='openai'] img")];
    expect(logos.length).toBeGreaterThan(0);
    for (const logo of logos) expect(logo.getAttribute("src")).toBe(PROVIDER_LOGOS.openai?.src);
    // Not the agent's face, and nothing that opens the agent's page.
    expect(container.querySelector("img[src='/wanda.png']")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open .*'s page/ })).toBeNull();
  });

  it("gets the provider's initials when the provider has no logo", () => {
    const { container } = renderLine("Hello.", {
      remoteLiveVoice: { speaker: "voice-model", provider: "acme-voice" },
    });
    expect(screen.getAllByText("Acme Voice").length).toBeGreaterThan(0);
    const avatar = container.querySelector("[data-remote-live-voice='acme-voice']");
    expect(avatar?.querySelector("img")).toBeNull();
    expect(avatar?.textContent).toBe("AC");
  });

  it("leaves a chained call's reply the agent's", () => {
    const { container } = renderLine("Paris is the capital of France.", {
      agentId: "wanda",
      provider: "anthropic",
    });
    expect(screen.getAllByText("Wanda").length).toBeGreaterThan(0);
    expect(container.querySelector("img[src='/wanda.png']")).not.toBeNull();
    expect(container.querySelector("[data-remote-live-voice]")).toBeNull();
  });
});

describe("the call's rows through the converter", () => {
  it("keep the stored record after a reload, and the voice model's lines stay apart from the agent's reply", () => {
    const mapped = mapRawChatMessages([
      {
        role: "user",
        content: "What do you know about me?",
        remoteLiveVoice: { speaker: "operator", provider: "openai", model: "gpt-realtime" },
        __playerOne: { id: "r1", seq: 1 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "I know your name is Frank." }],
        provider: "player-one",
        model: "gateway-injected",
        remoteLiveVoice: VOICE_MODEL,
        __playerOne: { id: "r2", seq: 2 },
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "And that you live in Malta." }],
        provider: "player-one",
        model: "gateway-injected",
        remoteLiveVoice: VOICE_MODEL,
        __playerOne: { id: "r3", seq: 3 },
      },
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: "I read the call: the camera claim was the voice model's mistake.",
          },
        ],
        provider: "anthropic",
        model: "claude-opus-5-5",
        __playerOne: { id: "r4", seq: 4 },
      },
    ]);
    const thread = convertToThreadMessages(mapped);
    const assistants = thread.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(3);
    expect(assistants.map((message) => message.metadata?.custom?.remoteLiveVoice)).toEqual([
      VOICE_MODEL,
      VOICE_MODEL,
      undefined,
    ]);
  });
});
