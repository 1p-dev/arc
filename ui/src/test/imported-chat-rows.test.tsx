/** @vitest-environment jsdom */

// A chat brought in from another assistant (ChatGPT, Claude, anything else).
//
// The source wrote the replies before the chat came here, so each is drawn as
// the source's, by its name and logo with an "imported" tag, never as the
// chat's own agent and never as a link to the agent's page (operator,
// 2026-11-12). Replies name their source; a chat imported before they did
// takes it from its `chat-import` entry. The agent's own replies after the
// import stay the agent's. Mocks follow `remote-live-voice-chat-rows.test.tsx`.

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
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:chat-1" }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [{ id: "main", name: "Mai" }],
}));

vi.mock("@/lib/agentAvatar", () => ({
  getAgentAvatarUrl: () => "/mai.png",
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

function renderReply(text: string, custom: Record<string, unknown>) {
  testState.message = {
    id: "reply-1",
    content: [{ type: "text", text }],
    createdAt: new Date("2026-03-01T10:00:05Z"),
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

const IMPORTED = { agentId: "main", provider: "imported", model: "gpt-4o" };

describe("an imported reply", () => {
  it("is drawn as its source, by the source's name and logo, with an imported tag", () => {
    const { container } = renderReply("Lisbon.", { ...IMPORTED, importedFrom: { source: "ChatGPT" } });

    expect(screen.getByText("Lisbon.")).toBeTruthy();
    expect(screen.getAllByText("ChatGPT").length).toBeGreaterThan(0);
    expect(screen.getAllByTestId("imported-reply-tag").length).toBeGreaterThan(0);
    expect(screen.queryByText("Mai")).toBeNull();
    const logos = [...container.querySelectorAll("[data-imported-reply='openai'] img")];
    expect(logos.length).toBeGreaterThan(0);
    for (const logo of logos) expect(logo.getAttribute("src")).toBe(PROVIDER_LOGOS.openai?.src);
    // Not the agent's face, and nothing that opens the agent's page.
    expect(container.querySelector("img[src='/mai.png']")).toBeNull();
    expect(screen.queryByRole("button", { name: /Open .*'s page/ })).toBeNull();
  });

  it("gets Claude's logo for a Claude chat", () => {
    const { container } = renderReply("Sure.", { ...IMPORTED, model: "Claude", importedFrom: { source: "Claude" } });
    const logo = container.querySelector("[data-imported-reply='anthropic'] img");
    expect(logo?.getAttribute("src")).toBe(PROVIDER_LOGOS.anthropic?.src);
  });

  it("gets the source's initials when no logo stands for it", () => {
    const { container } = renderReply("Hello.", { ...IMPORTED, importedFrom: { source: "Acme Chat" } });
    expect(screen.getAllByText("Acme Chat").length).toBeGreaterThan(0);
    const avatar = container.querySelector("[data-imported-reply='other']");
    expect(avatar?.querySelector("img")).toBeNull();
    expect(avatar?.textContent).toBe("AC");
  });

  it("is still not the agent's when nothing on the page names its source", () => {
    const { container } = renderReply("Hello.", { ...IMPORTED, importedFrom: {} });
    expect(screen.getAllByText("Imported reply").length).toBeGreaterThan(0);
    expect(container.querySelector("img[src='/mai.png']")).toBeNull();
  });

  it("leaves the agent's own reply the agent's", () => {
    const { container } = renderReply("I opened the canvas.", {
      agentId: "main",
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
    expect(screen.getAllByText("Mai").length).toBeGreaterThan(0);
    expect(container.querySelector("img[src='/mai.png']")).not.toBeNull();
    expect(container.querySelector("[data-imported-reply]")).toBeNull();
    expect(screen.queryByTestId("imported-reply-tag")).toBeNull();
  });
});

const CHAT_IMPORT_ENTRY = {
  role: "user",
  content: "[System message] This chat was imported from ChatGPT on 2026-11-12. The replies before this point were written by ChatGPT, not by you; carry the conversation on from here.",
  provenance: { kind: "internal_system" },
  playerOneSystem: { type: "chat-import", severity: "info", data: { source: "ChatGPT", sourceId: "c1", models: ["gpt-4o"] } },
  __playerOne: { id: "r0", seq: 1 },
};

function importedRow(id: string, seq: number, text: string, extra: Record<string, unknown> = {}) {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "imported",
    provider: "imported",
    model: "gpt-4o",
    __playerOne: { id, seq },
    ...extra,
  };
}

function assistantsOf(raw: Record<string, unknown>[]) {
  return convertToThreadMessages(mapRawChatMessages(raw)).filter((message) => message.role === "assistant");
}

describe("an imported chat's rows through the converter", () => {
  it("keep the source each reply names", () => {
    const assistants = assistantsOf([
      CHAT_IMPORT_ENTRY,
      { role: "user", content: "Where should I go?", __playerOne: { id: "r1", seq: 2 } },
      importedRow("r2", 3, "Lisbon.", { importedFrom: { source: "ChatGPT" } }),
    ]);
    expect(assistants.map((message) => message.metadata?.custom?.importedFrom)).toEqual([{ source: "ChatGPT" }]);
  });

  it("take the source from the chat-import entry when a reply written before replies named it has none", () => {
    const assistants = assistantsOf([
      CHAT_IMPORT_ENTRY,
      { role: "user", content: "Where should I go?", __playerOne: { id: "r1", seq: 2 } },
      importedRow("r2", 3, "Lisbon."),
    ]);
    expect(assistants.map((message) => message.metadata?.custom?.importedFrom)).toEqual([{ source: "ChatGPT" }]);
  });

  it("mark an imported reply even on a page without the entry, and leave the agent's own reply unmarked", () => {
    const assistants = assistantsOf([
      importedRow("r2", 3, "Lisbon."),
      { role: "user", content: "What did you say before?", __playerOne: { id: "r3", seq: 4 } },
      {
        role: "assistant",
        content: [{ type: "text", text: "ChatGPT suggested Lisbon." }],
        provider: "anthropic",
        model: "claude-opus-5-5",
        __playerOne: { id: "r4", seq: 5 },
      },
    ]);
    expect(assistants.map((message) => message.metadata?.custom?.importedFrom)).toEqual([{}, undefined]);
  });

  it("never fold the agent's reply into the source's", () => {
    const assistants = assistantsOf([
      CHAT_IMPORT_ENTRY,
      { role: "user", content: "Where should I go?", __playerOne: { id: "r1", seq: 2 } },
      importedRow("r2", 3, "Lisbon.", { importedFrom: { source: "ChatGPT" } }),
      importedRow("r3", 4, "Or Porto.", { importedFrom: { source: "ChatGPT" } }),
      {
        role: "assistant",
        content: [{ type: "text", text: "Carrying on from here." }],
        provider: "anthropic",
        model: "claude-opus-5-5",
        __playerOne: { id: "r5", seq: 5 },
      },
    ]);
    expect(assistants.map((message) => message.metadata?.custom?.importedFrom)).toEqual([
      { source: "ChatGPT" },
      undefined,
    ]);
  });

  it("ignore a source that is not a short string", () => {
    const assistants = assistantsOf([
      importedRow("r2", 3, "Lisbon.", { importedFrom: { source: { html: "<b>x</b>" } } }),
      importedRow("r3", 4, "Porto.", { provider: "openai", importedFrom: { source: "x".repeat(500) } }),
    ]);
    expect(assistants.map((message) => message.metadata?.custom?.importedFrom)).toEqual([
      {},
      { source: "x".repeat(64) },
    ]);
  });
});
