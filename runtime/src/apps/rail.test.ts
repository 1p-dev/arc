import { describe, expect, it } from "vitest";
import { PROJECT_A, PROJECT_B } from "./apps.test-helpers.js";
import {
  applyRailChange,
  applyRailReplace,
  extractUnknownRailEntries,
  fullRail,
  fullRailV1,
  liveRail,
  parseRail,
  RAIL_PICKS_MAX,
  railChangeRefusal,
  railsEqual,
  readRailEntryId,
  readRailZone,
  readStoredRail,
  serializeRailEntries,
  type RailEntry,
  type RailEntryId,
  type RailInUse,
  type RailZone,
} from "./rail.js";

const CHAT = "agent:main:dashboard:aaaa";
const OTHER_CHAT = "agent:main:dashboard:bbbb";
const builtin = (ref: string): RailEntryId => ({ kind: "builtin", ref });
const project = (ref: string): RailEntryId => ({ kind: "project", ref });
const page = (ref: string): RailEntryId => ({ kind: "page", ref });
const chat = (ref: string): RailEntryId => ({ kind: "chat", ref });
const stored = (id: RailEntryId, zone: RailZone = "top"): RailEntry => ({ ...id, zone, addedBy: "person" });

const inUse = (over: Partial<RailInUse> = {}): RailInUse => ({
  pinnedProjectIds: [],
  menuPageIds: [],
  exists: () => true,
  ...over,
});
const refs = (rail: readonly RailEntry[]) => rail.map((entry) => entry.ref);
const zonedRefs = (rail: readonly RailEntry[]) => rail.map((entry) => `${entry.zone}:${entry.ref}`);

describe("the stored rail", () => {
  it("distinguishes absent, v1, v2, v3 (including empty) and unreadable values", () => {
    expect(readStoredRail(undefined)).toEqual({ kind: "absent" });
    expect(readStoredRail({ v: 1, entries: [{ ...builtin("chats"), addedBy: "person" }] })).toEqual({
      kind: "v1",
      entries: [stored(builtin("chats"), "top")],
    });
    expect(readStoredRail({ v: 2, entries: [] })).toEqual({ kind: "v2", entries: [] });
    expect(readStoredRail({ v: 3, entries: [] })).toEqual({ kind: "v3", entries: [] });
    expect(readStoredRail({ v: 3, entries: [stored(builtin("dashboard"), "bottom")] })).toEqual({
      kind: "v3",
      entries: [stored(builtin("dashboard"), "bottom")],
    });
    for (const value of [
      null,
      7,
      "x",
      [],
      {},
      { v: 1 },
      { v: 2 },
      { v: 3 },
      { v: 9, entries: [] },
      { v: 1, entries: "no" },
      { v: 3, entries: "no" },
    ]) {
      expect(readStoredRail(value), JSON.stringify(value)).toEqual({ kind: "unreadable" });
      expect(parseRail(value)).toEqual([]);
    }
    expect(parseRail(undefined)).toEqual([]);
  });

  it("drops a bad line, a repeat, a fixed entry and retired built-ins on their own, and falls back to default zones for unknown future zones", () => {
    expect(
      parseRail({
        v: 3,
        entries: [
          null,
          { kind: "builtin", ref: "nope", zone: "top" },
          { kind: "builtin", ref: "project", zone: "top" },
          { kind: "builtin", ref: "settings", zone: "bottom" },
          { kind: "builtin", ref: "trash", zone: "bottom", hidden: true },
          { kind: "builtin", ref: "account", zone: "bottom" },
          { kind: "builtin", ref: "all", zone: "top" },
          { kind: "builtin", ref: "manage", zone: "top", hidden: true },
          { kind: "builtin", ref: "search", zone: "top", hidden: true },
          { kind: "builtin", ref: "inbox", zone: "side" },
          { kind: "builtin", ref: "dashboard", zone: "side" },
          { kind: "builtin", ref: "chats", zone: "top", hidden: true },
          { kind: "project", ref: "../x", zone: "top" },
          { kind: "page", ref: "dashboard", zone: "bottom" },
          { kind: "chat", ref: "agent::", zone: "top" },
          { kind: "chat", ref: CHAT.toUpperCase(), zone: "bottom", addedBy: "agent:main" },
          { kind: "chat", ref: CHAT, zone: "top" },
          { kind: "agent", ref: "writer", zone: "top", addedBy: "agent:../x" },
        ],
      }),
    ).toEqual([
      { ...builtin("inbox"), zone: "top", addedBy: "system" },
      { ...builtin("chats"), zone: "top", addedBy: "system" },
      { kind: "agent", ref: "writer", zone: "top", addedBy: "system" },
      { ...builtin("dashboard"), zone: "bottom", addedBy: "system" },
      { ...chat(CHAT), zone: "bottom", addedBy: "agent:main" },
    ]);
  });

  it("holds the limit on chats and agents across both zones, and keeps what stands after them", () => {
    const picks = Array.from({ length: RAIL_PICKS_MAX + 5 }, (_, i) =>
      stored(chat(`agent:main:dashboard:${i}`), i % 2 === 0 ? "top" : "bottom"),
    );
    const read = parseRail({ v: 3, entries: [...picks, stored(builtin("dashboard"), "bottom")] });
    expect(read).toHaveLength(RAIL_PICKS_MAX + 1);
    expect(read.at(-1)?.ref).toBe("dashboard");
  });

  it("reads who added an entry in one spelling", () => {
    const [entry] = parseRail({ v: 3, entries: [{ ...chat(CHAT), zone: "bottom", addedBy: "agent: Writer " }] });
    expect(entry?.addedBy).toBe("agent:writer");
    expect(entry?.zone).toBe("bottom");
  });

  it("never reads Inbox or Chats as hidden, and keeps Dashboard hidden", () => {
    const entries = ["inbox", "chats", "dashboard"].map((ref) => ({
      kind: "builtin",
      ref,
      zone: ref === "dashboard" ? "bottom" : "top",
      hidden: true,
      addedBy: "person",
    }));
    const hidden = parseRail({ v: 3, entries }).filter((entry) => entry.hidden);
    expect(refs(hidden)).toEqual(["dashboard"]);
  });

  it("drops retired built-ins instead of preserving them as unknown entries, and keeps old unknown entries in the top zone", () => {
    const unknownFolder = { kind: "folder", ref: "work", addedBy: "person" };
    const unknownAfterRetired = { kind: "builtin", ref: "bookmarks", addedBy: "person" };
    const v2 = {
      v: 2,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "system" },
        { kind: "builtin", ref: "inbox", addedBy: "system" },
        { kind: "builtin", ref: "dashboard", addedBy: "system" },
        { kind: "builtin", ref: "manage", addedBy: "system" },
        { kind: "builtin", ref: "search", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "system" },
        unknownAfterRetired,
        { kind: "chat", ref: CHAT, addedBy: "person" },
        unknownFolder,
      ],
    };
    const unknown = extractUnknownRailEntries(v2);
    expect(unknown.map((item) => item.raw)).toEqual([unknownAfterRetired, unknownFolder]);

    const parsed = readStoredRail(v2);
    expect(parsed.kind).toBe("v2");
    if (parsed.kind !== "v2") {
      throw new Error("expected v2");
    }
    const serialized = serializeRailEntries(parsed.entries, unknown);
    expect(serialized).toContainEqual({ ...unknownFolder, zone: "top" });
    expect(serialized).toContainEqual({ ...unknownAfterRetired, zone: "top" });
    expect(JSON.stringify(serialized)).not.toContain('"manage"');
    expect(JSON.stringify(serialized)).not.toContain('"search"');
    expect(JSON.stringify(serialized)).not.toContain('"all"');
  });

  it("keeps a v3 unknown entry first in the bottom zone across repeated writes", () => {
    const unknownFirstBottom = { kind: "folder", ref: "bottom-first", zone: "bottom", addedBy: "person" };
    const v3 = {
      v: 3,
      entries: [
        { kind: "builtin", ref: "inbox", zone: "top", addedBy: "system" },
        { kind: "builtin", ref: "chats", zone: "top", addedBy: "system" },
        unknownFirstBottom,
        { kind: "builtin", ref: "dashboard", zone: "bottom", addedBy: "system" },
      ],
    };
    const parsed1 = readStoredRail(v3);
    expect(parsed1.kind).toBe("v3");
    if (parsed1.kind !== "v3") {
      throw new Error("expected v3");
    }
    const after1 = serializeRailEntries(parsed1.entries, extractUnknownRailEntries(v3));
    expect((after1 as Array<{ ref: string }>).map((e) => e.ref)).toEqual([
      "inbox",
      "chats",
      "bottom-first",
      "dashboard",
    ]);

    const v3Second = { v: 3, entries: after1 };
    const parsed2 = readStoredRail(v3Second);
    if (parsed2.kind !== "v3") {
      throw new Error("expected v3");
    }
    const after2 = serializeRailEntries(parsed2.entries, extractUnknownRailEntries(v3Second));
    expect((after2 as Array<{ ref: string }>).map((e) => e.ref)).toEqual([
      "inbox",
      "chats",
      "bottom-first",
      "dashboard",
    ]);
  });
});

describe("the whole rail", () => {
  it("starts with top Chats, Inbox and bottom Dashboard when nothing is stored, never pulling in pins or menu pages", () => {
    const rail = fullRail([], inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales"] }));
    expect(zonedRefs(rail)).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
  });

  it("keeps Inbox before Chats when a saved ribbon has Inbox first", () => {
    const rail = fullRail([stored(builtin("inbox"), "top"), stored(builtin("chats"), "top")], inUse());
    expect(zonedRefs(rail)).toEqual(["top:inbox", "top:chats", "bottom:dashboard"]);
  });

  it("keeps only stored entries plus required built-ins, never appending unstored pins or pages", () => {
    const rail = fullRail(
      [stored(page("sales"), "bottom"), stored(builtin("chats"), "top"), stored(builtin("inbox"), "top")],
      inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales", "other"] }),
    );
    expect(zonedRefs(rail)).toEqual(["top:chats", "top:inbox", "bottom:sales", "bottom:dashboard"]);
  });

  it("converts a legacy v1 rail with pins and menu pages into two zones, keeping Chats before Inbox and Dashboard at bottom", () => {
    const parsed = readStoredRail({
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "person" },
        { kind: "builtin", ref: "inbox", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", addedBy: "person" },
        { kind: "builtin", ref: "search", addedBy: "person" },
      ],
    });
    expect(parsed.kind).toBe("v1");
    if (parsed.kind !== "v1") {
      throw new Error("expected v1");
    }
    const completed = fullRailV1(parsed.entries, inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales"] }));
    expect(zonedRefs(completed)).toEqual([
      "top:chats",
      "top:inbox",
      `top:${PROJECT_A}`,
      "top:sales",
      "bottom:dashboard",
    ]);

    const hiddenParsed = readStoredRail({
      v: 1,
      entries: [
        { kind: "builtin", ref: "chats", addedBy: "person" },
        { kind: "builtin", ref: "inbox", addedBy: "person" },
        { kind: "builtin", ref: "dashboard", hidden: true, addedBy: "person" },
        { kind: "builtin", ref: "all", addedBy: "person" },
      ],
    });
    if (hiddenParsed.kind !== "v1") {
      throw new Error("expected v1");
    }
    const dashboardHidden = fullRailV1(hiddenParsed.entries, inUse());
    expect(zonedRefs(dashboardHidden)).toEqual(["top:chats", "top:inbox", "bottom:dashboard"]);
    expect(dashboardHidden.find((entry) => entry.ref === "dashboard")?.hidden).toBe(true);
  });

  it("leaves out a project unpinned, a page off the menu and a chat that is gone", () => {
    const live = liveRail(
      [
        stored(project(PROJECT_A), "top"),
        stored(page("sales"), "bottom"),
        stored(chat(CHAT), "top"),
        stored(builtin("inbox"), "top"),
      ],
      inUse({ exists: () => false }),
    );
    expect(zonedRefs(live)).toEqual(["top:inbox"]);
  });
});

describe("a change to the rail", () => {
  const rail = fullRail(
    [
      stored(builtin("inbox"), "top"),
      stored(builtin("chats"), "top"),
      stored(chat(CHAT), "top"),
      stored(project(PROJECT_A), "top"),
      stored(page("sales"), "bottom"),
      stored(builtin("dashboard"), "bottom"),
    ],
    inUse({ pinnedProjectIds: [PROJECT_A], menuPageIds: ["sales"] }),
  );

  it("never takes off Inbox, Chats or any fixed entry, and allows only Dashboard among built-ins", () => {
    for (const ref of ["inbox", "chats", "project", "settings", "trash", "account"]) {
      const refusal = railChangeRefusal(rail, { op: "remove", entry: builtin(ref) });
      expect(refusal, ref).toMatchObject({ code: "not_allowed" });
      expect(refusal?.message).toContain("Project");
      expect(refusal?.message).toContain("Settings");
      expect(refusal?.message).toContain("Trash");
    }
    expect(railChangeRefusal(rail, { op: "remove", entry: builtin("dashboard") })).toBeNull();
  });

  it("refuses fixed entries on move and add, and refuses retired built-ins in words as entry or before", () => {
    for (const ref of ["project", "settings", "trash", "account"]) {
      for (const op of ["add", "move"] as const) {
        const refusal = railChangeRefusal(rail, { op, entry: builtin(ref) });
        expect(refusal, `${op}:${ref}`).toMatchObject({ code: "not_allowed" });
        expect(refusal?.message).toContain("Project, Settings, Trash");
      }
    }
    for (const ref of ["all", "manage", "search"]) {
      for (const op of ["add", "remove", "move"] as const) {
        const asEntry = railChangeRefusal(rail, { op, entry: builtin(ref) });
        expect(asEntry, `entry:${op}:${ref}`).toMatchObject({ code: "invalid_params" });
        expect(asEntry?.message).toContain("All, Manage and Search are no longer on the ribbon");
      }
      const asBefore = railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: builtin(ref) });
      expect(asBefore, `before:${ref}`).toMatchObject({ code: "invalid_params" });
      expect(asBefore?.message).toContain("All, Manage and Search are no longer on the ribbon");
    }
  });

  it("allows moving within and across zones, accepts before settings, and refuses other fixed befores or zone disagreements", () => {
    expect(railChangeRefusal(rail, { op: "move", entry: builtin("inbox"), before: builtin("dashboard") })).toBeNull();
    expect(railChangeRefusal(rail, { op: "move", entry: page("sales"), before: builtin("inbox") })).toBeNull();
    expect(railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: builtin("settings") })).toBeNull();
    expect(
      railChangeRefusal(rail, { op: "move", entry: chat(CHAT), zone: "bottom", before: builtin("settings") }),
    ).toBeNull();

    for (const ref of ["project", "trash", "account"]) {
      const refusal = railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: builtin(ref) });
      expect(refusal, ref).toMatchObject({ code: "invalid_params" });
      expect(refusal?.message).toContain("Only Settings works as the end of the bottom zone");
    }

    const disagreeSettings = railChangeRefusal(rail, {
      op: "move",
      entry: chat(CHAT),
      zone: "top",
      before: builtin("settings"),
    });
    expect(disagreeSettings).toMatchObject({ code: "invalid_params" });
    expect(disagreeSettings?.message).toContain("bottom zone");

    const disagreeTop = railChangeRefusal(rail, {
      op: "move",
      entry: page("sales"),
      zone: "bottom",
      before: builtin("inbox"),
    });
    expect(disagreeTop).toMatchObject({ code: "invalid_params" });
    expect(disagreeTop?.message).toContain("top zone");

    const disagreeBottom = railChangeRefusal(rail, {
      op: "move",
      entry: chat(CHAT),
      zone: "top",
      before: builtin("dashboard"),
    });
    expect(disagreeBottom).toMatchObject({ code: "invalid_params" });
    expect(disagreeBottom?.message).toContain("bottom zone");
  });

  it("refuses to move what is not there, and to place before something that is not there or before itself", () => {
    const missingEntry = railChangeRefusal(rail, { op: "move", entry: project(PROJECT_B) });
    expect(missingEntry).toMatchObject({ code: "not_found" });
    expect(missingEntry?.message).toContain("Add it first");

    const missingBefore = railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: project(PROJECT_B) });
    expect(missingBefore).toMatchObject({ code: "not_found" });
    expect(missingBefore?.message).toContain("isn't there");

    const beforeSelf = railChangeRefusal(rail, { op: "move", entry: chat(CHAT), before: chat(CHAT) });
    expect(beforeSelf).toMatchObject({ code: "invalid_params" });
    expect(beforeSelf?.message).toContain("before itself");
  });

  it("adds and moves within and across zones, fills bottom upwards, and puts before settings last in bottom", () => {
    // Move across zones using before (from bottom to top before CHAT).
    const toTopBefore = applyRailChange(rail, { op: "move", entry: page("sales"), before: chat(CHAT) }, "person");
    expect(zonedRefs(toTopBefore)).toEqual([
      "top:inbox",
      "top:chats",
      "top:sales",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "bottom:dashboard",
    ]);

    // Move without before or zone keeps its zone: top -> end of top; bottom -> first place of bottom.
    const topEnd = applyRailChange(rail, { op: "move", entry: builtin("inbox") }, "person");
    expect(zonedRefs(topEnd)).toEqual([
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "top:inbox",
      "bottom:sales",
      "bottom:dashboard",
    ]);
    const bottomStart = applyRailChange(rail, { op: "move", entry: builtin("dashboard") }, "person");
    expect(zonedRefs(bottomStart)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "bottom:dashboard",
      "bottom:sales",
    ]);

    // Move across zones by zone alone: top -> first place of bottom; bottom -> end of top.
    const intoBottom = applyRailChange(rail, { op: "move", entry: chat(CHAT), zone: "bottom" }, "person");
    expect(zonedRefs(intoBottom)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${PROJECT_A}`,
      `bottom:${CHAT}`,
      "bottom:sales",
      "bottom:dashboard",
    ]);
    const intoTop = applyRailChange(rail, { op: "move", entry: builtin("dashboard"), zone: "top" }, "person");
    expect(zonedRefs(intoTop)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "top:dashboard",
      "bottom:sales",
    ]);

    // Add without zone or before defaults to end of top; add with zone bottom lands at start of bottom.
    const addTop = applyRailChange(rail, { op: "add", entry: chat(OTHER_CHAT) }, "person");
    expect(zonedRefs(addTop)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      `top:${OTHER_CHAT}`,
      "bottom:sales",
      "bottom:dashboard",
    ]);
    const addBottom = applyRailChange(rail, { op: "add", entry: chat(OTHER_CHAT), zone: "bottom" }, "person");
    expect(zonedRefs(addBottom)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      `bottom:${OTHER_CHAT}`,
      "bottom:sales",
      "bottom:dashboard",
    ]);

    // before: settings lands at the last place of the bottom zone.
    const lastBottom = applyRailChange(
      rail,
      { op: "add", entry: chat(OTHER_CHAT), before: builtin("settings") },
      "person",
    );
    expect(zonedRefs(lastBottom)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "bottom:sales",
      "bottom:dashboard",
      `bottom:${OTHER_CHAT}`,
    ]);
  });

  it("compares zones in railsEqual so a move across zones at the same index counts as a change", () => {
    const start = fullRail([], inUse());
    const moved = applyRailChange(start, { op: "move", entry: builtin("inbox"), zone: "bottom" }, "person");
    expect(refs(start)).toEqual(refs(moved));
    expect(zonedRefs(moved)).toEqual(["top:chats", "bottom:inbox", "bottom:dashboard"]);
    expect(railsEqual(start, moved)).toBe(false);
  });

  it("keeps the exact slot and zone when replacing a page", () => {
    const replaced = applyRailReplace(rail, page("sales-v2"), page("sales"), "agent:main");
    expect(zonedRefs(replaced)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "bottom:sales-v2",
      "bottom:dashboard",
    ]);
    expect(replaced.find((entry) => entry.ref === "sales-v2")).toMatchObject({
      zone: "bottom",
      addedBy: "agent:main",
    });
  });

  it("keeps who put an entry there when somebody else moves it", () => {
    const moved = applyRailChange(rail, { op: "move", entry: chat(CHAT), zone: "bottom" }, "agent:main");
    expect(moved.find((entry) => entry.ref === CHAT)?.addedBy).toBe("person");
    expect(moved.find((entry) => entry.ref === CHAT)?.zone).toBe("bottom");
  });

  it("hides Dashboard and restores it to the bottom zone by default when no zone or before is given", () => {
    const hidden = applyRailChange(rail, { op: "remove", entry: builtin("dashboard") }, "person");
    expect(hidden.find((entry) => entry.ref === "dashboard")).toMatchObject({ zone: "bottom", hidden: true });
    const shown = applyRailChange(hidden, { op: "add", entry: builtin("dashboard") }, "person");
    expect(shown.find((entry) => entry.ref === "dashboard")?.hidden).toBeUndefined();
    expect(shown.find((entry) => entry.ref === "dashboard")?.zone).toBe("bottom");
    expect(zonedRefs(shown)).toEqual([
      "top:inbox",
      "top:chats",
      `top:${CHAT}`,
      `top:${PROJECT_A}`,
      "bottom:dashboard",
      "bottom:sales",
    ]);
  });

  it("holds a limited number of chats and agents across both zones together", () => {
    const many = Array.from({ length: RAIL_PICKS_MAX }, (_, i) =>
      stored(chat(`agent:main:dashboard:${i}`), i < 25 ? "top" : "bottom"),
    );
    const full = fullRail(many, inUse());
    expect(railChangeRefusal(full, { op: "add", entry: chat(CHAT), zone: "top" })).toMatchObject({
      code: "not_allowed",
    });
    expect(railChangeRefusal(full, { op: "add", entry: chat(CHAT), zone: "bottom" })).toMatchObject({
      code: "not_allowed",
    });
    expect(railChangeRefusal(full, { op: "add", entry: project(PROJECT_A), zone: "bottom" })).toBeNull();
  });
});

describe("an entry named from outside", () => {
  it("is read in one spelling, or not at all", () => {
    expect(readRailEntryId({ kind: "chat", ref: ` ${CHAT.toUpperCase()} ` })).toEqual(chat(CHAT));
    expect(readRailZone("top")).toBe("top");
    expect(readRailZone("bottom")).toBe("bottom");
    expect(readRailZone("middle")).toBeNull();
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
