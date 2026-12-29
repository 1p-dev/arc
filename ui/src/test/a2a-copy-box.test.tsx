/** @vitest-environment jsdom */

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AssistantMessage } from "@/components/assistant-ui/thread/AssistantMessage";
import {
  CONNECTIONS_BASE_PATH,
  CONNECTIONS_DEFAULT_TAB,
  CONNECTIONS_TAB_SLUGS,
} from "@/components/connections/tabs";
import { A2A_TOOL_COPY_MARKER, a2aCopyBoxesFromToolResult } from "@/lib/a2a-copy-box";
import { resetSequencesForTest } from "@/lib/progress-line-motion";
import { tabRoutePath } from "@/lib/tab-routes";

/**
 * A share link and a pairing code, in a copy box in the chat.
 *
 * Operator, 2026-09-21: "when a sharing link is made that should be put in a
 * copy box (the code exchange)" and "make sure the link to go to 'requests' or
 * whatever is a correct actual link to that tab".
 *
 * THE SECOND HALF OF THIS FILE RENDERS THE ASSISTANT MESSAGE ITSELF, with a
 * settled `a2a_connections` tool call in it, because the defect class of this
 * round has been a thing proved through a direct call and never through the
 * surface a person uses. A card that draws correctly in isolation and is never
 * reached from a real message would be one more of those.
 */

const REQUESTS = tabRoutePath(CONNECTIONS_BASE_PATH, CONNECTIONS_DEFAULT_TAB, "requests", CONNECTIONS_TAB_SLUGS);
const LINK = `https://host.example/__a2a__/share/${"r".repeat(43)}`;
const CODE = "ABCDE-12345";

/** A tool answer as history hands it over: the text blocks joined by newlines. */
function answer(words: string, box: Record<string, unknown>): string {
  return `${words}\n${A2A_TOOL_COPY_MARKER} ${JSON.stringify(box)}`;
}

describe("reading the typed line out of a tool result", () => {
  it("reads the value from the typed line and never from the words around it", () => {
    const said = answer(`Published. The link is ${LINK}. and a decoy https://decoy.example/x`, {
      kind: "share_link",
      value: LINK,
    });
    expect(a2aCopyBoxesFromToolResult("a2a_connections", said)).toEqual([{ kind: "share_link", value: LINK }]);
  });

  it("reads a live result object the same way as a history string", () => {
    const live = {
      content: [
        { type: "text", text: "The code is below." },
        { type: "text", text: `${A2A_TOOL_COPY_MARKER} ${JSON.stringify({ kind: "pairing_code", value: CODE, expiresAtMs: 5 })}` },
      ],
    };
    expect(a2aCopyBoxesFromToolResult("a2a_connections", live)).toEqual([
      { kind: "pairing_code", value: CODE, expiresAtMs: 5 },
    ]);
  });

  it("draws nothing for another tool, a result still on its way, a refusal or a damaged line", () => {
    const said = answer("words", { kind: "share_link", value: LINK });
    expect(a2aCopyBoxesFromToolResult("some_other_tool", said)).toEqual([]);
    expect(a2aCopyBoxesFromToolResult("a2a_connections", undefined)).toEqual([]);
    expect(a2aCopyBoxesFromToolResult("a2a_connections", "Could not publish: unknown_agent")).toEqual([]);
    for (const damaged of [
      `${A2A_TOOL_COPY_MARKER} not json`,
      `${A2A_TOOL_COPY_MARKER} ${JSON.stringify({ kind: "imagined", value: LINK })}`,
      `${A2A_TOOL_COPY_MARKER} ${JSON.stringify({ kind: "share_link", value: "  " })}`,
      `${A2A_TOOL_COPY_MARKER} ${JSON.stringify({ kind: "share_link", value: "x".repeat(5000) })}`,
      `${A2A_TOOL_COPY_MARKER} ${JSON.stringify({ kind: "share_link" })}`,
      // The marker in the middle of a sentence is prose, not a line.
      `They said ${A2A_TOOL_COPY_MARKER} ${JSON.stringify({ kind: "share_link", value: LINK })}`,
    ]) {
      expect(a2aCopyBoxesFromToolResult("a2a_connections", damaged), damaged.slice(0, 60)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Through the assistant message, as a person meets it
// ---------------------------------------------------------------------------

const testState = vi.hoisted(() => ({ message: null as Record<string, unknown> | null }));

vi.mock("@assistant-ui/react", () => ({
  MessagePrimitive: { Root: ({ children }: { children: ReactNode }) => <div>{children}</div> },
  useMessage: () => testState.message,
}));

vi.mock("@assistant-ui/store", () => ({
  useAuiState: (selector: (state: { thread: { isRunning: boolean }; message: unknown }) => unknown) =>
    selector({ thread: { isRunning: false }, message: testState.message }),
}));

vi.mock("@/components/assistant-ui/AgentRuntimeProvider", () => ({
  useChatComposer: () => ({ agentName: "main", sessionKey: "agent:main:aa:test" }),
  useChatIsCompacting: () => false,
}));

vi.mock("@/gateway/hooks", () => ({ useGatewayStatus: () => ({ status: "connected", error: null }) }));
vi.mock("@/monitors/hooks", () => ({ useAgentList: () => [{ id: "main", name: "Mai" }] }));
vi.mock("@/lib/agentAvatar", () => ({ getAgentAvatarUrl: () => "/mai.png", handleAvatarError: vi.fn() }));
vi.mock("@/lib/avatarPop", () => ({ avatarPopClass: () => "" }));
vi.mock("@/components/chat/AudioMessagePart", () => ({ AudioMessagePart: () => null }));
vi.mock("@/components/chat/TeamChatMessageCard", () => ({
  TeamChatMessageCard: () => null,
  extractTeammateReplyFromToolResult: () => null,
}));
vi.mock("@/contexts/SubagentInlineContext", () => ({ useSubagentInline: () => ({ showInline: false }) }));
vi.mock("@/components/chat/SubagentInline", () => ({ SubagentInlineTranscript: () => null }));
vi.mock("@/components/assistant-ui/thread/activity", () => ({
  CliConsole: () => null,
  UserPromptCardWrapper: () => null,
  ToolCallDetail: () => null,
  ReasoningDetail: () => null,
}));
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

const copied: string[] = [];

function renderSettledToolMessage(toolName: string, result: unknown, prose: string) {
  testState.message = {
    id: `assistant-${toolName}-${copied.length}-${String(prose.length)}`,
    content: [
      { type: "tool-call", toolCallId: "tool-1", toolName, args: { action: "publish" }, result },
      { type: "text", text: prose },
    ],
    createdAt: new Date("2026-09-21T16:00:00Z"),
    isLast: true,
    status: { type: "complete" },
    metadata: { custom: { agentId: "main" } },
  };
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <AssistantMessage />
    </MemoryRouter>,
  );
}

describe("the copy box in a chat message", () => {
  beforeEach(() => {
    copied.length = 0;
    resetSequencesForTest();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (value: string) => {
          copied.push(value);
          return Promise.resolve();
        },
      },
    });
  });

  afterEach(cleanup);

  it("shows a published link in a box with a copy button, and a real link to the Requests tab", () => {
    renderSettledToolMessage(
      "a2a_connections",
      answer("Published. The link to send the other person is below.", { kind: "share_link", value: LINK }),
      "I have shared Mai.",
    );

    const card = document.querySelector('[data-a2a-copy-box="share_link"]') as HTMLElement;
    expect(card).not.toBeNull();
    // The value, whole, in the monospace box, and on the clipboard at a press.
    expect(within(card).getByText(LINK).tagName).toBe("CODE");
    fireEvent.click(within(card).getByRole("button", { name: /copy link/i }));
    expect(copied).toEqual([LINK]);
    // The owner enters the code HERE, so this is a link, to the tab itself.
    expect(within(card).getByRole("link", { name: "Requests" })).toHaveAttribute("href", REQUESTS);
    expect(REQUESTS).toBe("/admin/agent-sharing/requests");
    // And the agent's own words are still there beside it.
    expect(screen.getByText("I have shared Mai.")).toBeInTheDocument();
  });

  it("shows a pairing code the same way, and hands over the Requests PATH rather than a link to this installation", () => {
    renderSettledToolMessage(
      "a2a_connections",
      answer("Asked for access.", { kind: "pairing_code", value: CODE, expiresAtMs: Date.UTC(2026, 8, 21, 17, 0) }),
      "Here is the code.",
    );

    const card = document.querySelector('[data-a2a-copy-box="pairing_code"]') as HTMLElement;
    expect(card).not.toBeNull();
    expect(within(card).getByText(CODE).tagName).toBe("CODE");
    fireEvent.click(within(card).getByRole("button", { name: /copy code/i }));
    expect(copied).toEqual([CODE]);
    // The OTHER person enters it on THEIR installation: a path to copy, which
    // opens on their address, and no link that would open this one.
    expect(within(card).queryByRole("link")).toBeNull();
    fireEvent.click(within(card).getByRole("button", { name: /copy path/i }));
    expect(copied).toEqual([CODE, REQUESTS]);
    expect(card.textContent).not.toMatch(/https?:\/\//);
    expect(card).toHaveTextContent(/works until/i);
  });

  it("offers no way to enter a code", () => {
    renderSettledToolMessage(
      "a2a_connections",
      answer("Asked for access.", { kind: "pairing_code", value: CODE }),
      "Here is the code.",
    );
    const card = document.querySelector("[data-a2a-copy-box]") as HTMLElement;
    expect(within(card).queryByRole("textbox")).toBeNull();
  });

  it("control: another tool whose result happens to carry the marker draws no box", () => {
    renderSettledToolMessage(
      "context_search",
      answer("found it", { kind: "share_link", value: LINK }),
      "Nothing to copy here.",
    );
    expect(document.querySelector("[data-a2a-copy-box]")).toBeNull();
    expect(screen.getByText("Nothing to copy here.")).toBeInTheDocument();
  });
});
