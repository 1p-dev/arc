/** @vitest-environment jsdom */

/**
 * A coding-harness chat the operator can type into is listed like any other
 * chat, so its row names the harness it runs in: "Claude Code" or "Codex". The
 * name is the chat's own, from the row, never worked out from its agent. A
 * chat with an agent carries no badge.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rowToSidebarSession } from "@/components/sidebar/recent-chats/session-rows";
import { rememberHarnessAgents } from "@/lib/harness-agents";
import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

beforeEach(() => installRowStubs());
afterEach(() => {
  cleanup();
  rememberHarnessAgents([]);
  vi.unstubAllGlobals();
});

function rowOf(title: string): HTMLElement {
  return screen.getByTitle(title).closest("[data-sidebar-navigation-row]") as HTMLElement;
}

describe("the harness badge on a chat row", () => {
  it("names Claude Code and Codex on their chats, and nothing on an agent's chat", () => {
    render(
      <ChatRowsHarness
        rows={[
          chatSession("agent:claude:acp:11111111-1111-4111-8111-111111111111", "Fix the build", { harness: "claude" }),
          chatSession("agent:codex:acp:22222222-2222-4222-8222-222222222222", "Port the parser", { harness: "codex" }),
          chatSession("agent:main:chat:alpha", "Alpha chat"),
        ]}
      />,
    );

    expect(rowOf("Fix the build").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Claude Code");
    expect(rowOf("Port the parser").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Codex");
    expect(rowOf("Alpha chat").querySelector("[data-sidebar-chat-harness]")).toBeNull();
  });

  it("names the harness the chat runs on, not its agent's, and none where the row names none", () => {
    rememberHarnessAgents([{ id: "robin", harness: { id: "claude" } as never }]);
    render(
      <ChatRowsHarness
        rows={[
          chatSession("agent:robin:acp:33333333-3333-4333-8333-333333333333", "Moved chat", { harness: "antigravity" }),
          chatSession("agent:robin:acp:44444444-4444-4444-8444-444444444444", "Unrecorded chat"),
          chatSession("agent:main:aa:beta", "Ordinary agent's chat", { harness: "claude" }),
        ]}
      />,
    );

    expect(rowOf("Moved chat").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Antigravity CLI");
    expect(rowOf("Unrecorded chat").querySelector("[data-sidebar-chat-harness]")).toBeNull();
    expect(rowOf("Ordinary agent's chat").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Claude Code");
  });

  it("carries the harness from the runtime's row to the list's", () => {
    const row = {
      sessionKey: "agent:robin:acp:33333333-3333-4333-8333-333333333333",
      isPinned: false,
      harness: "antigravity",
    } as Parameters<typeof rowToSidebarSession>[0];
    expect(rowToSidebarSession(row).harness).toBe("antigravity");
    expect(rowToSidebarSession({ ...row, harness: undefined })).not.toHaveProperty("harness");
  });
});
