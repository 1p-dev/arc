/** @vitest-environment jsdom */

// How the "Chat settings" modal is reached and where it lives: the gear owns it, and the chat's address
// (`?settings=<tab id>`) says whether it is open and on which tab, so a link opens it on a tab, Back
// closes it and a reload keeps it. The tab list is replaced by placeholders (the real list holds the
// compaction tab).

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatSettingsTab } from "@/components/chat-settings/contract";
import { ChatSettingsButton } from "@/components/chat-settings/ChatSettingsButton";

const SESSION_KEY = "agent:main:thread-1";
const CHAT_PATH = "/chat/agent/main/thread-1";

const lists = vi.hoisted(() => ({ tabs: [] as ChatSettingsTab[] }));
vi.mock("@/components/chat-settings/tabs", () => ({
  get CHAT_SETTINGS_TABS() {
    return lists.tabs;
  },
}));

function tab(id: string, label: string, appliesTo: ChatSettingsTab["appliesTo"] = () => true): ChatSettingsTab {
  return {
    id,
    label,
    component: ({ readOnly }) => <p>{label} body{readOnly ? " (read only)" : ""}</p>,
    appliesTo,
  };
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

beforeEach(() => {
  lists.tabs = [tab("alpha", "Alpha"), tab("beta", "Beta")];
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

  it("opens the modal on the first tab and puts the tab in the address", async () => {
    renderGear();
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Alpha" })).toHaveTextContent("Alpha body");
    expect(address()).toBe(`${CHAT_PATH}?settings=alpha`);
    // Behind a modal the page is out of the accessibility tree, so the gear is found as hidden.
    expect(screen.getByRole("button", { name: "Chat settings", hidden: true })).toHaveAttribute("aria-expanded", "true");
  });

  it("is not drawn when no tab applies to the chat, and a tab that does not apply is left out", async () => {
    lists.tabs = [tab("alpha", "Alpha", () => false), tab("beta", "Beta")];
    renderGear([`${CHAT_PATH}?settings=alpha`]);

    // The inapplicable tab in the address opens the first one that applies.
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByRole("tab").map((entry) => entry.textContent)).toEqual(["Beta"]);
    expect(within(dialog).getByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();
    cleanup();

    lists.tabs = [tab("alpha", "Alpha", () => false)];
    renderGear([`${CHAT_PATH}?settings=alpha`]);
    expect(screen.queryByRole("button", { name: "Chat settings" })).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("asks each tab about this chat, so a tab can leave a read-only chat out", async () => {
    lists.tabs = [tab("alpha", "Alpha", (chat) => !chat.readOnly), tab("beta", "Beta")];
    renderGear([CHAT_PATH], { readOnly: true });
    fireEvent.click(screen.getByRole("button", { name: "Chat settings" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getAllByRole("tab").map((entry) => entry.textContent)).toEqual(["Beta"]);
    expect(within(dialog).getByRole("tabpanel", { name: "Beta" })).toHaveTextContent("Beta body (read only)");
  });
});

describe("the address", () => {
  it("opens the modal on the tab a link names", async () => {
    renderGear([`${CHAT_PATH}?settings=beta`]);

    const dialog = await screen.findByRole("dialog", { name: "Chat settings" });
    expect(within(dialog).getByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();
    expect(within(dialog).getByRole("tab", { name: "Beta" })).toHaveAttribute("aria-selected", "true");
  });

  it("opens the first tab for a bare or unknown value, without rewriting the address", async () => {
    renderGear([`${CHAT_PATH}?settings=`]);
    expect(await screen.findByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
    expect(address()).toBe(`${CHAT_PATH}?settings=`);
    cleanup();

    renderGear([`${CHAT_PATH}?settings=no-such-tab`]);
    expect(await screen.findByRole("tabpanel", { name: "Alpha" })).toBeInTheDocument();
  });

  it("stays shut with no settings in the address", () => {
    renderGear([`${CHAT_PATH}?at=entry-1`]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("puts the tab it moves to in the address, and keeps the rest of the query", async () => {
    renderGear([`${CHAT_PATH}?presentation=compact&settings=alpha`]);
    const beta = await screen.findByRole("tab", { name: "Beta" });

    fireEvent.mouseDown(beta, { button: 0 });

    expect(await screen.findByRole("tabpanel", { name: "Beta" })).toBeInTheDocument();
    expect(address()).toBe(`${CHAT_PATH}?presentation=compact&settings=beta`);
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
    // A tab change replaces the entry, so one close still steps back to the chat.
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
    renderGear([`${CHAT_PATH}?presentation=compact&settings=beta`]);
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
