/** @vitest-environment jsdom */

// The Chat settings gear on the new chat page (Frank, 2026-11-15: "can we put a settings cog (the one in the chat
// input) somewhere on the new chat page.. maybe in the same place? just a single icon"): the chat's own gear, alone,
// where a chat's stands at that width (the strip beside the input where the thread has room, the top-left pill where it
// has not), opening the Chat settings modal on All chats, the only area a page with no chat yet is shown. The layout
// itself is measured in a browser (ui/e2e/new-chat-settings-gear.spec.ts); these pin what it opens and that one gear
// owns the modal. The All chats pages are stand-ins: the modal's frame and its real list of areas are what is tested.

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/chat-settings/all-chats/AllChatsDisplayPage", () => ({
  default: ({ sessionKey, agentId }: { sessionKey: string | null; agentId?: string }) => (
    <p>Display body for {sessionKey ?? "no chat"}, agent {agentId}</p>
  ),
}));
vi.mock("@/components/chat-settings/all-chats/AllChatsMessagesPage", () => ({ default: () => <p>Messages body</p> }));
vi.mock("@/components/chat-settings/all-chats/AllChatsSecurityPage", () => ({ default: () => <p>Security body</p> }));
vi.mock("@/components/chat-settings/all-chats/VoiceCallsPage", () => ({ default: () => <p>Voice calls body</p> }));

import { NewChatControls } from "@/components/assistant-ui/thread/NewChatControls";
import { ChatControlsDockContext, type ChatControlsPlacement } from "@/components/assistant-ui/thread/chat-controls-placement";
import { STRIP_TRIGGER } from "@/components/assistant-ui/thread/chat-controls-look";

const NEW_CHAT_PATH = "/chat";

function Where() {
  const location = useLocation();
  return <output aria-label="Address">{`${location.pathname}${location.search}`}</output>;
}

/** The new chat page's gear, inside a thread's dock at `placement` (its target an element of its own) or outside one. */
function renderNewChat(placement?: ChatControlsPlacement) {
  const target = document.createElement("div");
  target.setAttribute("data-chat-controls-dock-target", "");
  document.body.appendChild(target);
  const controls = <NewChatControls agentId="nova" />;
  render(
    <MemoryRouter initialEntries={[NEW_CHAT_PATH]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      {placement ? <ChatControlsDockContext.Provider value={{ placement, target }}>{controls}</ChatControlsDockContext.Provider> : controls}
      <Where />
    </MemoryRouter>,
  );
  return target;
}

const gears = () => screen.queryAllByRole("button", { name: "Chat settings", hidden: true });

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("the new chat page's gear", () => {
  it("shows the gear alone, with no Share, and opens the modal on All chats with no This chat", async () => {
    renderNewChat();
    const gear = screen.getByRole("button", { name: "Chat settings" });
    expect(gear).toHaveAttribute("title", "Chat settings");
    expect(gear.querySelector("svg")).toHaveClass("lucide-settings");
    expect(screen.queryByRole("button", { name: /Share/ })).not.toBeInTheDocument();

    fireEvent.click(gear);
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(dialog).toHaveAttribute("data-chat-settings-area", "all");
    expect(screen.getByLabelText("Address")).toHaveTextContent(`${NEW_CHAT_PATH}?settings=all/display`);
    expect(within(dialog).getByText("These apply to every chat.")).toBeInTheDocument();
    // There is no chat yet, so nothing of This chat's: the list is All chats alone, under its line.
    expect(within(dialog).getByRole("separator", { name: "All chats" })).toBeInTheDocument();
    expect(within(dialog).queryByText("This chat")).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Display", "Security", "Messages", "Voice"]);
    // The page is told there is no chat, and which agent the next chat starts with.
    expect(await within(dialog).findByText("Display body for no chat, agent nova")).toBeInTheDocument();
  });

  it("opens All chats for a link to a This chat page, which a new chat does not have", async () => {
    render(
      <MemoryRouter initialEntries={[`${NEW_CHAT_PATH}?settings=compaction/history`]} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
        <NewChatControls agentId="nova" />
      </MemoryRouter>,
    );
    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tab", { name: "Display" })).toHaveAttribute("aria-selected", "true");
  });

  it("stands in the strip beside the input where the thread has room: one gear, the strip's button, and no pill", async () => {
    const target = renderNewChat("strip");
    expect(screen.queryByTestId("new-chat-controls")).not.toBeInTheDocument();
    const strip = target.querySelector("[data-chat-controls-strip]");
    expect(strip).not.toHaveClass("hidden");
    expect(gears()).toHaveLength(1);
    const gear = within(strip as HTMLElement).getByRole("button", { name: "Chat settings" });
    for (const cls of STRIP_TRIGGER.split(" ")) expect(gear).toHaveClass(cls);

    fireEvent.click(gear);
    expect(await screen.findAllByRole("dialog", { name: "Chat settings" })).toHaveLength(1);
  });

  it("stands on the top-left pill where there is no strip, and the strip's hidden gear still owns the one modal", async () => {
    const target = renderNewChat("menu");
    expect(target.querySelector("[data-chat-controls-strip]")).toHaveClass("hidden");
    const pill = screen.getByTestId("new-chat-controls");
    expect(pill).toHaveClass("shell-float");

    fireEvent.click(within(pill).getByRole("button", { name: "Chat settings" }));
    expect(await screen.findAllByRole("dialog", { name: "Chat settings" })).toHaveLength(1);
    expect(screen.getByLabelText("Address", { selector: "output" })).toHaveTextContent("?settings=all/display");
  });
});
