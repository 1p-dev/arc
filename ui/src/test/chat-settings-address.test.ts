// Where a page of the Chat settings modal lives in the chat's address, and which pages a chat is shown
// (ui/src/components/chat-settings/chat-settings-address.ts): `?settings=<section>/<page>`, `?settings=<section>` for
// its first page, links from before the pages still open, and an address that names nothing opens This chat. The
// real list is checked too, so the addresses the docs and skills give (`compaction/history`, `pinned/add`,
// `all/display`) open what they say.

import { describe, expect, it } from "vitest";
import {
  applicableAreas,
  assistPlace,
  menuItemAddress,
  menuItemOf,
  menuItems,
  requestedItem,
  resolvePage,
} from "@/components/chat-settings/chat-settings-address";
import type { ChatSettingsArea, ChatSettingsPage } from "@/components/chat-settings/contract";
import { CHAT_SETTINGS_AREAS, CHAT_SETTINGS_OPENS_ON } from "@/components/chat-settings/tabs";
import { isHarnessChat } from "@/lib/harness-chat";

const Nothing = () => null;
const page = (id: string, appliesTo: ChatSettingsPage["appliesTo"] = () => true): ChatSettingsPage => ({
  id,
  label: id[0].toUpperCase() + id.slice(1),
  component: Nothing,
  appliesTo,
});

const AREAS: ChatSettingsArea[] = [
  { id: "all", label: "All chats", description: "", pagesInMenu: true, sections: [{ id: "all", label: "All chats", pages: [page("display"), page("messages")] }] },
  {
    id: "chat",
    label: "This chat",
    description: "",
    sections: [
      { id: "compaction", label: "Compaction", pages: [page("settings"), page("history")] },
      { id: "pinned", label: "Pinned items", formerIds: ["pinned-items"], pages: [page("items"), page("add", (chat) => !chat.readOnly)] },
    ],
  },
];
const WRITER = { sessionKey: "agent:main:thread-1", readOnly: false };
const READER = { sessionKey: "agent:main:thread-1", readOnly: true };
const open = (requested: string | null, chat = WRITER) =>
  resolvePage(applicableAreas(AREAS, chat), requested, "chat")?.address ?? null;

describe("the address", () => {
  it("opens the page it names, and a section's first page for the section alone", () => {
    expect(open("compaction/history")).toBe("compaction/history");
    expect(open("pinned/add")).toBe("pinned/add");
    expect(open("all/messages")).toBe("all/messages");
    expect(open("compaction")).toBe("compaction/settings");
    expect(open("all")).toBe("all/display");
  });

  it("opens a section by an id it had before, as a link from when it was a tab does", () => {
    expect(open("pinned-items")).toBe("pinned/items");
    expect(open("pinned-items/add")).toBe("pinned/add");
  });

  it("opens This chat's first page for an empty value or a section no area holds, though All chats comes first", () => {
    expect(open(null)).toBe("compaction/settings");
    expect(open("")).toBe("compaction/settings");
    expect(open("no-such-section")).toBe("compaction/settings");
  });

  it("opens a section's first page for a page it does not hold, or one that does not apply to this chat", () => {
    expect(open("compaction/no-such-page")).toBe("compaction/settings");
    expect(open("pinned/add", READER)).toBe("pinned/items");
  });

  it("names the area the page is in", () => {
    const areas = applicableAreas(AREAS, WRITER);
    expect(resolvePage(areas, "all/display", "chat")?.area.id).toBe("all");
    expect(resolvePage(areas, "pinned/add", "chat")?.area.id).toBe("chat");
  });
});

describe("what a chat is shown", () => {
  it("leaves out a page that does not apply, a section left with none, and an area left with none", () => {
    const reader = applicableAreas(AREAS, READER);
    expect(reader.find((area) => area.id === "chat")?.sections.map((section) => section.pages.map((entry) => entry.id))).toEqual([
      ["settings", "history"],
      ["items"],
    ]);
    const none = applicableAreas(
      [{ ...AREAS[1], sections: [{ id: "x", label: "X", pages: [page("y", () => false)] }] }],
      WRITER,
    );
    expect(none).toEqual([]);
    expect(resolvePage(none, "x", "chat")).toBeNull();
  });

  it("makes each section of This chat one menu item, its pages tabs, and each page of All chats one item", () => {
    // Frank, 2026-11-16: "move settings / history pinned/add into tabs on the right for those pages".
    const [all, chat] = applicableAreas(AREAS, WRITER);
    const items = (area: ChatSettingsArea) => menuItems(area).map((item) => [item.key, item.label, item.pages.map((entry) => entry.id), item.place]);
    expect(items(chat)).toEqual([
      ["compaction", "Compaction", ["settings", "history"], ["Compaction"]],
      ["pinned", "Pinned items", ["items", "add"], ["Pinned items"]],
    ]);
    // All chats' pages are its items (`pagesInMenu`), and keep the area's name in their place, so All chats ›
    // Messages reads apart from This chat's Messages.
    expect(items(all)).toEqual([
      ["all/display", "Display", ["display"], ["All chats", "Display"]],
      ["all/messages", "Messages", ["messages"], ["All chats", "Messages"]],
    ]);
  });

  it("finds the item that holds a page, the address an item opens, and the place the site assistant hears", () => {
    const areas = applicableAreas(AREAS, WRITER);
    const open = (requested: string) => resolvePage(areas, requested, "chat")!;
    const history = open("compaction/history");
    expect(menuItemOf(history.area, history.section, history.page)?.key).toBe("compaction");
    const messages = open("all/messages");
    expect(menuItemOf(messages.area, messages.section, messages.page)?.key).toBe("all/messages");
    expect(menuItemAddress(areas, "pinned")).toBe("pinned/items");
    expect(menuItemAddress(areas, "all/messages")).toBe("all/messages");
    expect(menuItemAddress(areas, "no-such-item")).toBeNull();
    expect(assistPlace(history.area, history.section, history.page)).toEqual(["This chat", "Compaction", "History"]);
    expect(assistPlace(messages.area, messages.section, messages.page)).toEqual(["All chats", "Messages"]);
    // A read-only chat's Pinned items has one page: no tabs, and its place is the section alone.
    const reader = applicableAreas(AREAS, READER);
    const pinned = resolvePage(reader, "pinned", "chat")!;
    expect(menuItemOf(pinned.area, pinned.section, pinned.page)?.pages).toHaveLength(1);
    expect(assistPlace(pinned.area, pinned.section, pinned.page)).toEqual(["This chat", "Pinned items"]);
  });
});

describe("the modal's own list", () => {
  it("is This chat (Compaction: Settings, History; Account pool: Pool; Pinned items: Pinned, Add; Messages: Between agents; Organisation: Full map), then All chats (Display, Security, Messages; Voice: Calls, Voice messages, All agents) under its line, opening on This chat", () => {
    expect(CHAT_SETTINGS_OPENS_ON).toBe("chat");
    expect(
      CHAT_SETTINGS_AREAS.map((area) => [
        area.label,
        area.dividerAbove === true,
        area.pagesInMenu === true,
        area.sections.map((section) => [section.id, section.label, section.pages.map((entry) => `${entry.id}:${entry.label}`)]),
      ]),
    ).toEqual([
      [
        "This chat",
        false,
        false,
        [
          ["compaction", "Compaction", ["settings:Settings", "history:History"]],
          ["account-pool", "Account pool", ["pool:Pool"]],
          ["pinned", "Pinned items", ["items:Pinned", "add:Add"]],
          ["messages", "Messages", ["agents:Between agents"]],
          ["organisation", "Organisation", ["full-map:Full map"]],
          ["name-and-picture", "Name and picture", ["edit:Name and picture"]],
        ],
      ],
      [
        "All chats",
        true,
        true,
        [
          ["all", "All chats", ["display:Display", "security:Security", "messages:Messages"]],
          ["voice", "Voice", ["summary:Voice"]],
        ],
      ],
    ]);
  });

  it("opens every address the docs give, and the old ones", () => {
    const areas = applicableAreas(CHAT_SETTINGS_AREAS, WRITER);
    const at = (requested: string | null) => resolvePage(areas, requested, CHAT_SETTINGS_OPENS_ON)?.address;
    expect(at(null)).toBe("compaction/settings");
    expect(at("compaction")).toBe("compaction/settings");
    expect(at("compaction/history")).toBe("compaction/history");
    expect(at("pinned")).toBe("pinned/items");
    expect(at("pinned/add")).toBe("pinned/add");
    expect(at("pinned-items")).toBe("pinned/items");
    expect(at("all/display")).toBe("all/display");
    expect(at("all/messages")).toBe("all/messages");
    // All chats › Voice is one page: every address it had, before and while it was three tabs, opens it.
    for (const old of ["all/voice", "voice", "voice/calls", "voice/messages", "voice/all-agents"]) {
      expect(at(old), old).toBe("voice/summary");
    }
    expect(at("messages")).toBe("messages/agents");
    expect(at("messages/agents")).toBe("messages/agents");
    expect(at("name-and-picture")).toBe("name-and-picture/edit");
    expect(at("name-and-picture/edit")).toBe("name-and-picture/edit");
  });

  it("omits Name and picture when the runtime does not advertise chat letters and colours", () => {
    const sections = applicableAreas(CHAT_SETTINGS_AREAS, { ...WRITER, chatInitialsSupported: false })
      .find((area) => area.id === "chat")
      ?.sections.map((section) => section.id);
    expect(sections).not.toContain("name-and-picture");
  });

  it("keeps section ids unique across the areas, and page ids unique in their section", () => {
    const sections = CHAT_SETTINGS_AREAS.flatMap((area) => area.sections);
    const ids = sections.flatMap((section) => [section.id, ...(section.formerIds ?? [])]);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of sections) {
      expect(new Set(section.pages.map((entry) => entry.id)).size).toBe(section.pages.length);
      for (const id of [section.id, ...section.pages.map((entry) => entry.id)]) expect(id).toMatch(/^[a-z]+(-[a-z]+)*$/);
    }
  });

  it("shows All chats to every chat, read-only included", () => {
    const reader = applicableAreas(CHAT_SETTINGS_AREAS, READER);
    const all = reader.find((area) => area.id === "all");
    expect(all?.sections[0].pages.map((entry) => entry.id)).toEqual(["display", "security", "messages"]);
    expect(all?.sections[1].pages.map((entry) => entry.id)).toEqual(["summary"]);
  });

  it("shows the new chat page, which has no chat yet, All chats alone, and opens there whatever the address names", () => {
    const areas = applicableAreas(CHAT_SETTINGS_AREAS, { sessionKey: null, readOnly: false });
    expect(areas.map((area) => area.id)).toEqual(["all"]);
    const at = (requested: string | null) => resolvePage(areas, requested, CHAT_SETTINGS_OPENS_ON)?.address;
    expect(at(null)).toBe("all/display");
    expect(at("")).toBe("all/display");
    expect(at("all/security")).toBe("all/security");
    expect(at("compaction/history")).toBe("all/display");
    expect(at("pinned/add")).toBe("all/display");
  });
});

describe("a section of its own among All chats' pages", () => {
  it("is one item, titled with the area; All chats' own pages stay items of their own", () => {
    const all = applicableAreas(CHAT_SETTINGS_AREAS, WRITER).find((area) => area.id === "all")!;
    const items = menuItems(all);
    expect(items.map((item) => [item.key, item.label, item.place])).toEqual([
      ["all/display", "Display", ["All chats", "Display"]],
      ["all/security", "Security", ["All chats", "Security"]],
      ["all/messages", "Messages", ["All chats", "Messages"]],
      ["voice", "Voice", ["All chats", "Voice"]],
    ]);
    const open = resolvePage([all], "voice/messages", "all")!;
    expect(menuItemOf(open.area, open.section, open.page)?.key).toBe("voice");
    expect(assistPlace(open.area, open.section, open.page)).toEqual(["All chats", "Voice"]);
  });
});

// Lane I gap 2 (21 Nov 2026): a harness compacts its own context and takes no pins, so a chat on one is shown neither
// Compaction nor Pinned items; whether it is one is the runtime's word (`lib/harness-chat.ts`), not the key's spelling.
describe("a chat on a coding harness", () => {
  it("is shown This chat without Compaction or Pinned items", () => {
    const shown = applicableAreas(CHAT_SETTINGS_AREAS, { ...WRITER, harnessChat: true });
    const thisChat = shown.find((area) => area.id === "chat");
    const sections = thisChat?.sections.map((section) => section.id) ?? [];
    expect(sections).not.toContain("compaction");
    expect(sections).not.toContain("pinned");
    expect(applicableAreas(CHAT_SETTINGS_AREAS, WRITER).find((area) => area.id === "chat")?.sections.map((s) => s.id)).toEqual(
      expect.arrayContaining(["compaction", "pinned"]),
    );
  });

  it("keeps the Account pool page only where the chat chooses its pool", () => {
    const sections = (chat: { harnessChat?: boolean; choosesPool?: boolean }) =>
      applicableAreas(CHAT_SETTINGS_AREAS, { ...WRITER, ...chat })
        .find((area) => area.id === "chat")
        ?.sections.map((section) => section.id) ?? [];
    expect(sections({})).toContain("account-pool");
    expect(sections({ harnessChat: true, choosesPool: false })).not.toContain("account-pool");
    expect(sections({ harnessChat: true, choosesPool: true })).toContain("account-pool");
    expect(sections({ harnessChat: true, choosesPool: true })).not.toContain("compaction");
  });

  it("is told by the runtime: the harness its record names, else its agent's execution kind", () => {
    expect(isHarnessChat({ harness: "claude" })).toBe(true);
    expect(isHarnessChat({ harness: "claude", agent: { executionKind: "embedded" } })).toBe(true);
    expect(isHarnessChat({ harness: null, agent: { executionKind: "acp" } })).toBe(true);
    expect(isHarnessChat({ harness: null, agent: { executionKind: "embedded" } })).toBe(false);
    expect(isHarnessChat({})).toBe(false);
  });
});

// A-1126-39 (Frank, 26 Nov 2026): "the modal should be able to be targeted to start on that setting tab/item - the modal
// in general needs that functionality". `?settings=<section>/<page>/<item>` opens the page and names one setting on it.
describe("an address that names a setting", () => {
  it("reads the setting after the page, and nothing when there is none or it is not an id", () => {
    expect(requestedItem("compaction/settings/idle")).toBe("idle");
    expect(requestedItem("compaction/settings")).toBeNull();
    expect(requestedItem("compaction")).toBeNull();
    expect(requestedItem(null)).toBeNull();
    expect(requestedItem("compaction/settings/")).toBeNull();
    expect(requestedItem('compaction/settings/"]x[')).toBeNull();
    expect(requestedItem("compaction/settings/idle/extra")).toBe("idle");
  });
});
