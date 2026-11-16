/** @vitest-environment jsdom */

/**
 * A coding-harness chat the operator can type into is listed like any other
 * chat, so its row names the harness it runs in: "Claude Code" or "Codex". A
 * chat with an agent carries no badge.
 */
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ChatRowsHarness, chatSession, installRowStubs } from "./helpers/sidebar-chat-rows";

beforeEach(() => installRowStubs());
afterEach(() => {
  cleanup();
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
          chatSession("agent:claude:acp:11111111-1111-4111-8111-111111111111", "Fix the build"),
          chatSession("agent:codex:acp:22222222-2222-4222-8222-222222222222", "Port the parser"),
          chatSession("agent:main:chat:alpha", "Alpha chat"),
        ]}
      />,
    );

    expect(rowOf("Fix the build").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Claude Code");
    expect(rowOf("Port the parser").querySelector("[data-sidebar-chat-harness]")).toHaveTextContent("Codex");
    expect(rowOf("Alpha chat").querySelector("[data-sidebar-chat-harness]")).toBeNull();
  });
});
