import { describe, expect, it } from "vitest";
import { PROJECT_A, PROJECT_B } from "./apps.test-helpers.js";
import {
  applyRailChange,
  fullRail,
  fullRailV1,
  liveRail,
  parseRail,
  RAIL_PICKS_MAX,
  railChangeRefusal,
  readRailEntryId,
  readStoredRail,
  type RailEntry,
  type RailEntryId,
  type RailInUse,
} from "./rail.js";

const CHAT = "agent:main:dashboard:aaaa";
const builtin = (ref: string): RailEntryId => ({ kind: "builtin", ref });
const project = (ref: string): RailEntryId => ({ kind: "project", ref });
const page = (ref: string): RailEntryId => ({ kind: "page", ref });
const chat = (ref: string): RailEntryId => ({ kind: "chat", ref });
const stored = (id: RailEntryId): RailEntry => ({ ...id, addedBy: "person" });

const inUse = (over: Partial<RailInUse> = {}): RailInUse => ({
  pinnedProjectIds: [],
  menuPageIds: [],
  exists: () => true,
  ...over,
});
const refs = (rail: readonly RailEntry[]) => rail.map((entry) => entry.ref);

describe("the stored rail", () => {
  it("distinguishes absent, v1, v2 (including empty) and unreadable values", () => {
    expect(readStoredRail(undefined)).toEqual({ kind: "absent" });
    expect(readStoredRail({ v: 1, entries: [stored(builtin("chats"))] })).toEqual({
      kind: "v1",
      entries: [stored(builtin("chats"))],
    });
    expect(readStoredRail({ v: 2, entries: [] })).toEqual({ kind: "v2", entries: [] });
    for (const value of [null, 7, "x", [], {}, { v: 1 }, { v: 2 }, { v: 9, entries: [] }, { v: 1, entries: "no" }]) {
      expect(readStoredRail(value), JSON.stringify(value)).toEqual({ kind: "unreadable" });
      expect(parseRail(value)).toEqual([]);
    }
    expect(parseRail(undefined)).toEqual([]);
  });

  it("drops a bad line, a repeat and a bottom entry on their own and keeps the rest", () => {
    expect(
      parseRail({
        v: 1,
        entries: [
          null,
          { kind: "builtin", ref: "nope" },
          { kind: "builtin", ref: "trash", hidden: true },
          { kind: "builtin", ref: "manage", hidden: true },
          { kind: "project", ref: "../x" },
          { kind: "page", ref: "dashboard" },
          { kind: "chat", ref: "agent::" },
          { kind: "chat", ref: CHAT.toUpperCase(), addedBy: "agent:main" },
          { kind: "chat", ref: CHAT },
          { kind: "agent", ref: "writer", addedBy: "agent:../x" },
        ],
      }),
    ).toEqual([
      { ...builtin("manage"), addedBy: "system" },
      { ...chat(CHAT), addedBy: "agent:main" },
      { kind: "agent", ref: "writer", addedBy: "system" },
    ]);
  });

  it("holds the limit on chats and agents, and keeps what stands after them", () => {
    const picks = Array.from({ length: RAIL_PICKS_MAX + 5 }, (_, i) => stored(chat(`agent:main:dashboard:${i}`)));
    const read = parseRail({ v: 1, entries: [...picks, stored(builtin("search"))] });
    expect(read).toHaveLength(RAIL_PICKS_MAX + 1);
    expect(read.at(-1)?.ref).toBe("search");
  });

  it("reads who added an entry in one spelling", () => {
    const [entry] = parseRail({ v: 1, entries: [{ ...chat(CHAT), addedBy: "agent: Writer " }] });
    expect(entry?.addedBy).toBe("agent:writer");
  });

  it("never reads Chats, Inbox or Manage as hidden, whatever is stored", () => {
    const entries = ["chats", "inbox", "dashboard", "manage", "search", "all"].map((ref) => ({
      kind: "builtin",
      ref,
      hidden: true,
      addedBy: "person",
    }));
    const hidden = parseRail({ v: 1, entries }).filter((entry) => entry.hidden);
    expect(refs(hidden)).toEqual(["dashboard", "search", "all"]);
  });
});

describe("the whole rail", () => {
  it("starts with only the essential entries when nothing is stored, never pulling in Search, pins or menu pages", () => {
    const rail = fullRail([], inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales"] }));
    expect(refs(rail)).toEqual(["chats", "inbox", "dashboard", "manage", "all"]);
  });

  it("keeps only the entries stored in v2 plus required built-ins, never appending unstored pins or pages", () => {
    const rail = fullRail(
      [stored(builtin("search")), stored(page("sales")), stored(builtin("all"))],
      inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales", "other"] }),
    );
    expect(refs(rail)).toEqual(["search", "chats", "inbox", "dashboard", "manage", "sales", "all"]);
  });

  it("completes a legacy v1 rail once with Search, current pins and menu pages, placing Manage after Dashboard", () => {
    const completed = fullRailV1(
      [stored(builtin("chats")), stored(builtin("inbox")), stored(builtin("dashboard")), stored(builtin("search"))],
      inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales"] }),
    );
    expect(refs(completed)).toEqual(["chats", "inbox", "dashboard", "manage", "search", "all", PROJECT_A, "sales"]);

    const searchHidden = fullRailV1(
      [
        stored(builtin("chats")),
        stored(builtin("inbox")),
        stored(builtin("dashboard")),
        { ...stored(builtin("search")), hidden: true },
        stored(builtin("all")),
      ],
      inUse({ pinnedProjectIds: [PROJECT_A] }),
    );
    expect(refs(searchHidden)).toEqual(["chats", "inbox", "dashboard", "manage", "search", "all", PROJECT_A]);
    expect(searchHidden.find((entry) => entry.ref === "search")?.hidden).toBe(true);

    const dashboardHidden = fullRailV1(
      [
        stored(builtin("chats")),
        stored(builtin("inbox")),
        { ...stored(builtin("dashboard")), hidden: true },
        stored(builtin("search")),
        stored(builtin("all")),
      ],
      inUse(),
    );
    expect(refs(dashboardHidden)).toEqual(["chats", "inbox", "dashboard", "manage", "search", "all"]);

    const explicit = fullRail(
      ["manage", "chats", "inbox", "dashboard", "search", "all"].map((ref) => stored(builtin(ref))),
      inUse(),
    );
    expect(refs(explicit)).toEqual(["manage", "chats", "inbox", "dashboard", "search", "all"]);
  });

  it("leaves out a project unpinned, a page off the menu and a chat that is gone", () => {
    const live = liveRail(
      [stored(project(PROJECT_A)), stored(page("sales")), stored(chat(CHAT)), stored(builtin("inbox"))],
      inUse({ exists: () => false }),
    );
    expect(refs(live)).toEqual(["inbox"]);
  });
});

describe("a change to the rail", () => {
  const rail = fullRail(
    [stored(builtin("search")), stored(chat(CHAT)), stored(project(PROJECT_A)), stored(page("sales"))],
    inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales"] }),
  );

  it("never takes off Chats, Inbox, Trash, Manage or the account card", () => {
    for (const ref of ["chats", "inbox", "trash", "manage", "account"]) {
      expect(railChangeRefusal(rail, { op: "remove", entry: builtin(ref) }), ref).toMatchObject({
        code: "not_allowed",
      });
    }
    for (const ref of ["dashboard", "search", "all"]) {
      expect(railChangeRefusal(rail, { op: "remove", entry: builtin(ref) }), ref).toBeNull();
    }
  });

  it("stays inside its group, with a sentence a person can read", () => {
    for (const [entry, before] of [
      [builtin("inbox"), chat(CHAT)],
      [chat(CHAT), builtin("inbox")],
      [chat(CHAT), builtin("manage")],
    ]) {
      const refusal = railChangeRefusal(rail, { op: "move", entry, before });
      expect(refusal).toMatchObject({ code: "invalid_params" });
      expect(refusal?.message).toContain("own group");
    }
    expect(railChangeRefusal(rail, { op: "move", entry: builtin("manage"), before: builtin("chats") })).toBeNull();
    expect(railChangeRefusal(rail, { op: "move", entry: builtin("trash") })).toMatchObject({ code: "not_allowed" });
    expect(railChangeRefusal(rail, { op: "move", entry: builtin("account") })).toMatchObject({ code: "not_allowed" });
  });

  it("refuses to move what is not there, and to place before something that is not there or before itself", () => {
    expect(railChangeRefusal(rail, { op: "move", entry: project(PROJECT_B) })).toMatchObject({ code: "not_found" });
    expect(railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: project(PROJECT_B) })).toMatchObject({
      code: "not_found",
    });
    expect(railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: chat(CHAT) })).toMatchObject({
      code: "invalid_params",
    });
  });

  it("moves before an entry, or to the end of the group", () => {
    const first = applyRailChange(rail, { op: "move", entry: page("sales"), before: chat(CHAT) }, "person");
    expect(refs(first).slice(5)).toEqual(["sales", CHAT, PROJECT_A, "all"]);
    const top = applyRailChange(rail, { op: "move", entry: builtin("chats") }, "person");
    expect(refs(top).slice(0, 6)).toEqual(["search", "inbox", "dashboard", "manage", "chats", CHAT]);
  });

  it("keeps who put an entry there when somebody else moves it", () => {
    const moved = applyRailChange(rail, { op: "move", entry: chat(CHAT) }, "agent:main");
    expect(moved.find((entry) => entry.ref === CHAT)?.addedBy).toBe("person");
  });

  it("hides a built-in and shows it again", () => {
    const hidden = applyRailChange(rail, { op: "remove", entry: builtin("search") }, "person");
    expect(hidden.find((entry) => entry.ref === "search")?.hidden).toBe(true);
    const shown = applyRailChange(hidden, { op: "add", entry: builtin("search") }, "person");
    expect(shown.find((entry) => entry.ref === "search")?.hidden).toBeUndefined();
  });

  it("holds a limited number of chats and agents", () => {
    const many = Array.from({ length: RAIL_PICKS_MAX }, (_, i) => stored(chat(`agent:main:dashboard:${i}`)));
    const full = fullRail(many, inUse());
    expect(railChangeRefusal(full, { op: "add", entry: chat(CHAT) })).toMatchObject({ code: "not_allowed" });
    expect(railChangeRefusal(full, { op: "add", entry: project(PROJECT_A) })).toBeNull();
  });
});

describe("an entry named from outside", () => {
  it("is read in one spelling, or not at all", () => {
    expect(readRailEntryId({ kind: "chat", ref: ` ${CHAT.toUpperCase()} ` })).toEqual(chat(CHAT));
    for (const value of [
      null,
      {},
      { kind: "user", ref: "x" },
      { kind: "chat", ref: 5 },
      { kind: "chat", ref: `agent:main:${"x".repeat(600)}` },
      { kind: "agent", ref: "../etc" },
      { kind: "project", ref: "all" },
      { kind: "page", ref: "Not A Slug" },
    ]) {
      expect(readRailEntryId(value)).toBeNull();
    }
  });
});
