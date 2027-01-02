/** @vitest-environment jsdom */

// Chat settings › This chat › Messages (Frank, 2026-11-15): how this chat alone shows its messages between agents,
// "Use All chats setting" by default, or Show, Compact or Hide of its own, kept on the chat's session entry. A chat a
// coding harness started through MCP, a helper's chat and one another installation started always show every message,
// and the page says why instead of offering the choice. What the choice does to the thread is in team-chat-runs.test.tsx.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  own: null as null | "show" | "compact" | "hide",
  allChats: "compact" as "show" | "compact" | "hide",
  harnessChat: false,
  setOwn: vi.fn(async (_mode: string | null) => true),
}));

vi.mock("@/hooks/useChatTeamChatDisplay", () => ({
  useChatTeamChatDisplay: () => ({
    own: fake.own,
    allChats: fake.allChats,
    mode: fake.own ?? fake.allChats,
    harnessChat: fake.harnessChat,
    setOwn: fake.setOwn,
  }),
}));

import ThisChatMessagesPage from "@/components/chat-settings/messages/ThisChatMessagesPage";
import { CHAT_SETTINGS_AREAS } from "@/components/chat-settings/tabs";

const KEY = "agent:main:aa:1b2c";

function renderPage(sessionKey: string = KEY, readOnly = false) {
  return render(<ThisChatMessagesPage sessionKey={sessionKey} readOnly={readOnly} />);
}

const setting = () => within(screen.getByRole("region", { name: "Messages between agents" }));

beforeEach(() => {
  fake.own = null;
  fake.allChats = "compact";
  fake.harnessChat = false;
  fake.setOwn.mockReset();
  fake.setOwn.mockImplementation(async () => true);
});

afterEach(() => cleanup());

describe("This chat › Messages", () => {
  it("is This chat's last section, so the gear still opens on Compaction", () => {
    const thisChat = CHAT_SETTINGS_AREAS.find((area) => area.id === "chat");
    expect(thisChat?.sections.map((section) => section.id)).toEqual(["compaction", "account-pool", "pinned", "messages", "organisation", "name-and-picture"]);
    const messages = thisChat?.sections.find((section) => section.id === "messages");
    expect(messages?.label).toBe("Messages");
    expect(messages?.pages.map((page) => page.id)).toEqual(["agents"]);
  });

  it("follows All chats until the chat has its own, and says what All chats is now", () => {
    renderPage();
    expect(setting().getAllByRole("radio").map((choice) => choice.textContent)).toEqual([
      "Use All chats setting",
      "Show",
      "Compact",
      "Hide",
    ]);
    expect(setting().getByRole("radio", { name: "Use All chats setting" })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByText(/follows All chats › Display, which is Compact now/)).toBeInTheDocument();
  });

  it("gives the chat its own mode, and gives it up again", () => {
    renderPage();
    fireEvent.click(setting().getByRole("radio", { name: "Hide" }));
    expect(fake.setOwn).toHaveBeenLastCalledWith("hide");

    cleanup();
    fake.own = "hide";
    renderPage();
    expect(setting().getByRole("radio", { name: "Hide" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(setting().getByRole("radio", { name: "Use All chats setting" }));
    expect(fake.setOwn).toHaveBeenLastCalledWith(null);
  });

  it("says when the change could not be kept", async () => {
    fake.setOwn.mockImplementation(async () => false);
    renderPage();
    fireEvent.click(setting().getByRole("radio", { name: "Show" }));
    expect(await setting().findByRole("alert")).toHaveTextContent("That could not be changed. Try again.");
  });

  it("shows a read-only chat's choice and changes nothing", () => {
    fake.own = "compact";
    renderPage(KEY, true);
    for (const choice of setting().getAllByRole("radio")) expect(choice).toBeDisabled();
    expect(setting().getByRole("radio", { name: "Compact" })).toHaveAttribute("aria-checked", "true");
  });

  it("offers no choice in a chat a coding harness started through MCP, and says why every message shows", () => {
    fake.harnessChat = true;
    renderPage();
    expect(setting().queryByRole("radio")).toBeNull();
    const note = document.querySelector('[data-team-chat-always-shown="harness"]');
    expect(note).toHaveTextContent("A coding harness started this chat through MCP, so every message shows");
  });

  it("says why in a helper's chat and in one another installation started", () => {
    renderPage("agent:researcher:subagent:9f1e");
    expect(setting().queryByRole("radio")).toBeNull();
    expect(document.querySelector('[data-team-chat-always-shown="helper"]')).not.toBeNull();

    cleanup();
    renderPage("agent:main:a2a:0123456789abcdef");
    expect(document.querySelector('[data-team-chat-always-shown="other-installation"]')).not.toBeNull();
  });
});
