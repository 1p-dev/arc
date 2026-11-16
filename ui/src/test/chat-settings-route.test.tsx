/** @vitest-environment jsdom */

// How the "Chat settings" modal is reached and where it lives: the gear owns it, and the chat's address
// (`?settings=<section>/<page>`, or `?settings=<section>` for its first page) says whether it is open and on which
// page, so a link opens it on a page, Back closes it and a reload keeps it. The list of sections is replaced by
// placeholders (the real list holds Compaction and Pinned items).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSettingsArea, ChatSettingsPage, ChatSettingsSection } from "@/components/chat-settings/contract";
import { ChatSettingsButton } from "@/components/chat-settings/ChatSettingsButton";

const SESSION_KEY = "agent:main:thread-1";
const CHAT_PATH = "/chat/agent/main/thread-1";

// The list's This chat area holds the placeholder sections, and All chats, under its line in the one list, two pages.
const lists = vi.hoisted(() => ({ sections: [] as ChatSettingsSection[], all: [] as ChatSettingsSection[] }));
vi.mock("@/components/chat-settings/tabs", () => ({
  get CHAT_SETTINGS_AREAS(): ChatSettingsArea[] {
    return [
      { id: "chat", label: "This chat", description: "These apply to this chat only.", sections: lists.sections },
      { id: "all", label: "All chats", description: "These apply to every chat.", dividerAbove: true, pagesInMenu: true, sections: lists.all },
    ];
  },
  CHAT_SETTINGS_OPENS_ON: "chat",
}));

function page(id: string, label: string, appliesTo: ChatSettingsPage["appliesTo"] = () => true): ChatSettingsPage {
  return {
    id,
    label,
    component: ({ readOnly }) => <p>{label} body{readOnly ? " (read only)" : ""}</p>,
    appliesTo,
  };
}

function section(id: string, label: string, pages: ChatSettingsPage[], formerIds?: string[]): ChatSettingsSection {
  return { id, label, pages, formerIds };
}

function Where() {
  const location = useLocation();
  return <output aria-label="Address">{`${location.pathname}${location.search}`}</output>;
}

function BackButton() {
  const navigate = useNavigate();
  return <button type="button" onClick={() => navigate(-1)}>Back</button>;
}

function renderGear(
  entries: string[] = [CHAT_PATH],
  props: { readOnly?: boolean } = {},
  initialIndex = entries.length - 1,
) {
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={initialIndex} future={{ v7_relativeSplatPath: true, v7_startTransition: true }}>
      <ChatSettingsButton sessionKey={SESSION_KEY} {...props} />
      <Where />
      <BackButton />
    </MemoryRouter>,
  );
}

const address = () => screen.getByLabelText("Address").textContent;
/** The page the address names, as the person would read it (`alpha/two`). */
const settingsIn = () => new URLSearchParams((address() ?? "").split("?")[1] ?? "").get("settings");

beforeEach(() => {
  lists.all = [section("all", "All chats", [page("display", "Display"), page("messages", "Messages")])];
  lists.sections = [
    section("alpha", "Alpha", [page("one", "One"), page("two", "Two")], ["old-alpha"]),
    section("beta", "Beta", [page("solo", "Solo")]),
  ];
});

afterEach(() => {
  cleanup();
});

describe("the gear", () => {
  it("is a button named and titled Chat settings that says it opens a dialog", () => {
    renderGear();
    const gear = screen.getByRole("button", { name: "Chat settings" });
    expect(gear).toHaveAttribute("title", "Chat settings");
    expect(gear).toHaveAttribute("aria-haspopup", "dialog");
    expect(gear).toHaveAttribute("aria-expanded", "false");
    expect(gear.querySelector("svg")).toHaveClass("lucide-settings");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens the modal on the first page of the first section and puts it in the address", async () => {
    renderGear();
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("One body");
    // Written as the docs give it and a person types it: the slash a slash, not %2F.
    expect(address()).toBe(`${CHAT_PATH}?settings=alpha/one`);
    // Behind a modal the page is out of the accessibility tree, so the gear is found as hidden.
    expect(screen.getByRole("button", { name: "Chat settings", hidden: true })).toHaveAttribute("aria-expanded", "true");
  });

  it("asks each page about this chat: a page that does not apply is left out, and so is a section left with none", async () => {
    lists.sections = [
      section("alpha", "Alpha", [page("one", "One", () => false), page("two", "Two", () => false)]),
      section("beta", "Beta", [page("solo", "Solo")]),
    ];
    renderGear([`${CHAT_PATH}?settings=alpha/one`]);

    // The section in the address shows nothing for this chat, so the first that does opens; All chats follows it.
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByRole("tab").map((entry) => entry.textContent)).toEqual(["Beta", "Display", "Messages"]);
    expect(within(dialog).queryByRole("heading", { name: "Alpha" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("tabpanel", { name: "Beta" })).toHaveTextContent("Solo body");
    cleanup();

    lists.all = [];
    lists.sections = [section("alpha", "Alpha", [page("one", "One", () => false)])];
    renderGear([`${CHAT_PATH}?settings=alpha`]);
    expect(screen.queryByRole("button", { name: "Chat settings" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("gives a page whether the chat is read-only, so a read-only chat can leave a page out", async () => {
    lists.sections = [
      section("alpha", "Alpha", [page("one", "One"), page("two", "Two", (chat) => !chat.readOnly)]),
      section("beta", "Beta", [page("solo", "Solo")]),
    ];
    renderGear([CHAT_PATH], { readOnly: true });
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));

    const dialog = await screen.findByRole("dialog");
    // One page left: the section is its item with no tabs in the pane.
    expect(within(dialog).getAllByRole("tab").map((entry) => entry.textContent)).toEqual(["Alpha", "Beta", "Display", "Messages"]);
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("One body (read only)");
    expect(dialog.querySelector("[data-chat-settings-page-tabs]")).toBeNull();
  });
});

describe("the address", () => {
  it("opens the modal on the page a link names", async () => {
    renderGear([`${CHAT_PATH}?settings=alpha/two`]);

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    // The section is the menu's item and the page its tab in the pane's header.
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("Two body");
    expect(within(dialog).getByRole("tab", { name: "Alpha" })).toHaveAttribute("aria-selected", "true");
    expect(within(dialog).getByRole("button", { name: "Two" })).toHaveAttribute("aria-current", "page");
  });

  it("opens a section's first page for its bare id, and its former id, as links from before the pages do", async () => {
    renderGear([`${CHAT_PATH}?settings=alpha`]);
    expect(await screen.findByText("One body")).toBeInTheDocument();
    cleanup();

    renderGear([`${CHAT_PATH}?settings=old-alpha`]);
    expect(await screen.findByText("One body")).toBeInTheDocument();
    cleanup();

    renderGear([`${CHAT_PATH}?settings=beta`]);
    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toHaveTextContent("Solo body");
  });

  it("opens the first page for a bare or unknown value, and a section's first for a page it does not hold, without rewriting the address", async () => {
    renderGear([`${CHAT_PATH}?settings=`]);
    expect(await screen.findByText("One body")).toBeInTheDocument();
    expect(address()).toBe(`${CHAT_PATH}?settings=`);
    cleanup();

    renderGear([`${CHAT_PATH}?settings=no-such-section`]);
    expect(await screen.findByText("One body")).toBeInTheDocument();
    cleanup();

    renderGear([`${CHAT_PATH}?settings=beta/no-such-page`]);
    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toHaveTextContent("Solo body");
  });

  it("opens an All chats page by its address, and This chat when the address names no section", async () => {
    renderGear([`${CHAT_PATH}?settings=all/messages`]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("tabpanel", { name: "Messages" })).toHaveTextContent("Messages body");
    const allChats = within(dialog).getByRole("tablist", { name: "All chats" });
    expect(within(allChats).getByRole("tab", { name: "Messages" })).toHaveAttribute("aria-selected", "true");
    cleanup();

    renderGear([`${CHAT_PATH}?settings=all`]);
    expect(await screen.findByRole("tabpanel", { name: "Display" })).toBeInTheDocument();
  });

  it("goes from a This chat page to an All chats page in the one list, with no choice of area, and says so in the address", async () => {
    renderGear([`${CHAT_PATH}?settings=alpha/two`]);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radio")).not.toBeInTheDocument();
    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Display" }), { button: 0 });
    expect(await within(dialog).findByRole("tabpanel", { name: "Display" })).toBeInTheDocument();
    expect(settingsIn()).toBe("all/display");
  });

  it("stays shut with no settings in the address", () => {
    renderGear([`${CHAT_PATH}?at=entry-1`]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("puts the page it moves to in the address, across sections, and keeps the rest of the query", async () => {
    renderGear([`${CHAT_PATH}?presentation=compact&settings=alpha`]);
    const two = await screen.findByRole("button", { name: "Two" });

    fireEvent.click(two);
    expect(await screen.findByText("Two body")).toBeInTheDocument();
    expect(settingsIn()).toBe("alpha/two");
    expect(new URLSearchParams(address()?.split("?")[1]).get("presentation")).toBe("compact");

    fireEvent.mouseDown(screen.getByRole("tab", { name: "Beta" }), { button: 0 });
    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();
    expect(settingsIn()).toBe("beta/solo");
  });

  it("closes when the settings leave the address, as Back does", async () => {
    renderGear();
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));
    await screen.findByRole("dialog");

    fireEvent.click(screen.getByRole("button", { name: "Back", hidden: true }));

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(address()).toBe(CHAT_PATH);
  });

  it("closes with Escape and steps back over the entry it opened, so Back does not reopen it", async () => {
    renderGear(["/dashboard", CHAT_PATH]);
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));
    const dialog = await screen.findByRole("dialog");
    // A page change replaces the entry, so one close still steps back to the chat.
    fireEvent.mouseDown(within(dialog).getByRole("tab", { name: "Beta" }), { button: 0 });
    await screen.findByRole("tabpanel", { name: "Beta" });

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(address()).toBe(CHAT_PATH);
    // No second chat entry was left behind: Back goes to the page before the chat.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(address()).toBe("/dashboard");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("closes a modal that a link opened by dropping the settings from the address", async () => {
    renderGear([`${CHAT_PATH}?presentation=compact&settings=beta/solo`]);
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(address()).toBe(`${CHAT_PATH}?presentation=compact`);
  });

  it("gives focus back to the gear when the modal closes", async () => {
    renderGear();
    const gear = screen.getByRole("button", { name: "Chat settings" });
    fireEvent.click(gear);
    const dialog = await screen.findByRole("dialog");

    fireEvent.keyDown(dialog, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(gear).toHaveFocus());
  });
});
