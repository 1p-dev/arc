// A drag on the app rail is drawn at once by the page (`moveChange` makes the one change, `withMove` draws it) and
// saved by the runtime (`railChangeRefusal` lets it through, `applyRailChange` puts it in the saved order), after
// which the page draws the saved order again (`orderAppRail`). The two halves share no import path, and if they
// disagree an icon jumps when it is let go.
//
// For every movable entry, both zones and every place in them, this asks the page for the change, the runtime whether
// it may be made and what the saved order becomes, and checks that the saved order draws what the page drew before
// saving. Each expected value comes from the other half, never from a rule written down here. The arrangements include
// entries the page does not show (a page of another project) standing in the saved order.
//
// The save itself (`rail-store.ts`) is not called, only the steps it takes with these functions: refuse or not, apply
// to the whole rail for writing, write nothing when the rail is unchanged, serialize, read back as `apps.rail.get`
// does. `readSavedRail` (`app-rail-api.ts`) is not loaded: it imports through the page's `@/` alias, which the
// runtime's tests do not have. Its result is written here from the shape `apps.rail.get` answers.
//
// Shaped after `../a2a/open/limits.ui-parity.test.ts`, including the computed path: the runtime's type-check must not
// follow an import out of the package (TS6059).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, it } from "vitest";
import {
  applyRailChange,
  extractUnknownRailEntries,
  fullRail,
  fullRailForWrite,
  liveRail,
  railChangeRefusal,
  railsEqual,
  readStoredRail,
  serializeRailEntries,
  type RailChange,
  type RailEntry,
  type RailEntryId,
  type RailInUse,
  type RailZone,
} from "./rail.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const uiRail = path.resolve(here, "..", "..", "..", "ui", "src", "components", "app-rail");

// The page's side, as far as this test uses it. Described here and not imported, so the type-check does not follow it.
type UiEntry = RailEntryId & { name: string; look: { kind: "glyph"; icon: unknown }; current: boolean; here: boolean };
type UiGroups = { top: UiEntry[]; bottom: UiEntry[] };
type UiSavedLine = RailEntryId & { zone?: RailZone; hidden?: boolean };

type UiOrder = {
  canMoveEntry: (entry: UiEntry) => boolean;
  moveChange: (groups: UiGroups, entry: RailEntryId, zone: RailZone, index: number) => RailChange | null;
  orderAppRail: (groups: UiGroups, saved: readonly UiSavedLine[]) => UiGroups;
  withMove: (groups: UiGroups, change: RailChange) => UiGroups;
};
type UiTypes = { appRailEntryKey: (entry: RailEntryId) => string };

let order: UiOrder;
let types: UiTypes;

beforeAll(async () => {
  order = (await import(/* @vite-ignore */ path.join(uiRail, "app-rail-order.ts"))) as UiOrder;
  types = (await import(/* @vite-ignore */ path.join(uiRail, "app-rail-types.ts"))) as UiTypes;
});

const id = (kind: RailEntryId["kind"], ref: string): RailEntryId => ({ kind, ref });

const INBOX = id("builtin", "inbox");
const CHATS = id("builtin", "chats");
const DASHBOARD = id("builtin", "dashboard");
const PROJECT_FIXED = id("builtin", "project");
const TRASH = id("builtin", "trash");
const HARBOUR = id("project", "11111111-1111-4111-8111-111111111111");
const ORCHARD = id("project", "22222222-2222-4222-8222-222222222222");
/** On offer on the page but never put on the rail. */
const QUARRY = id("project", "33333333-3333-4333-8333-333333333333");
const TIDES = id("page", "tides");
const FAIR_CHAT = id("chat", "agent:marlow:aa:fair-1");
const MARLOW = id("agent", "marlow");
/** A page of another project: saved on the rail, but not among the entries this page can draw. */
const OTHER_PAGE = id("page", "harbour-notes");

const candidate = ({ kind, ref }: RailEntryId, name: string): UiEntry => ({
  kind,
  ref,
  name,
  look: { kind: "glyph", icon: null },
  current: false,
  here: false,
});

/** What the page can draw before the saved order is laid over it: the built-in entries and all it could offer. */
const CANDIDATES: UiGroups = {
  top: [
    candidate(PROJECT_FIXED, "Project"),
    candidate(CHATS, "Chats"),
    candidate(INBOX, "Inbox"),
    candidate(HARBOUR, "Harbour Works"),
    candidate(ORCHARD, "Orchard"),
    candidate(QUARRY, "Quarry"),
    candidate(TIDES, "Tide Tables"),
    candidate(FAIR_CHAT, "Summer fair plans"),
    candidate(MARLOW, "Marlow"),
  ],
  bottom: [candidate(DASHBOARD, "Dashboard"), candidate(TRASH, "Trash")],
};

/** What the other stores say exists: every project, page, chat and agent in the fixtures. */
const IN_USE: RailInUse = {
  pinnedProjectIds: [],
  menuPageIds: [],
  existingProjectIds: [HARBOUR.ref, ORCHARD.ref, QUARRY.ref],
  existingPageIds: [TIDES.ref, OTHER_PAGE.ref],
  exists: () => true,
};

const ZONES: readonly RailZone[] = ["top", "bottom"];

const top = (entry: RailEntryId): RailEntry => ({ ...entry, zone: "top", addedBy: "person" });
const bottom = (entry: RailEntryId): RailEntry => ({ ...entry, zone: "bottom", addedBy: "person" });
const off = (entry: RailEntryId): RailEntry => ({ ...bottom(entry), hidden: true });

interface Arrangement {
  name: string;
  /** The saved lines, top zone first; null is a new ribbon, with nothing saved yet. */
  lines: RailEntry[] | null;
  /** A saved line the page does not show. */
  unseen?: RailEntryId;
  /** A saved line that is taken off. */
  takenOff?: RailEntryId;
}

const BASE_TOP = [INBOX, CHATS, HARBOUR, TIDES].map(top);
const BASE_BOTTOM = [FAIR_CHAT, DASHBOARD, MARLOW].map(bottom);

const standingAmong = (zone: RailZone, place: "start" | "middle" | "end"): Arrangement => {
  const own = zone === "top" ? BASE_TOP : BASE_BOTTOM;
  const at = place === "start" ? 0 : place === "middle" ? Math.floor(own.length / 2) : own.length;
  const unseen = zone === "top" ? top(OTHER_PAGE) : bottom(OTHER_PAGE);
  const withUnseen = [...own.slice(0, at), unseen, ...own.slice(at)];
  return {
    name: `a page the rail does not show stands at the ${place} of the ${zone} zone`,
    lines: zone === "top" ? [...withUnseen, ...BASE_BOTTOM] : [...BASE_TOP, ...withUnseen],
    unseen: OTHER_PAGE,
  };
};

const ARRANGEMENTS: Arrangement[] = [
  { name: "a new ribbon", lines: null },
  {
    name: "several added entries in both zones",
    lines: [...[INBOX, HARBOUR, CHATS, TIDES, FAIR_CHAT].map(top), ...[ORCHARD, DASHBOARD, MARLOW].map(bottom)],
  },
  { name: "an empty bottom zone", lines: [INBOX, CHATS, HARBOUR, DASHBOARD].map(top) },
  { name: "Dashboard taken off", lines: [...[INBOX, CHATS].map(top), off(DASHBOARD)], takenOff: DASHBOARD },
  {
    name: "Dashboard taken off with entries added around it",
    lines: [...[INBOX, CHATS, TIDES].map(top), bottom(FAIR_CHAT), off(DASHBOARD), bottom(MARLOW)],
    takenOff: DASHBOARD,
  },
  { name: "a saved row that does not name the default entries", lines: [top(HARBOUR), bottom(FAIR_CHAT)] },
  standingAmong("top", "start"),
  standingAmong("top", "middle"),
  standingAmong("top", "end"),
  standingAmong("bottom", "start"),
  standingAmong("bottom", "middle"),
  standingAmong("bottom", "end"),
];

/** The places checked: every movable entry in every place of both zones, counting the place it already stands in. */
const placesFor = (movable: number): number => movable * (movable + 1);
const PLACES_EXPECTED = 506;

// The runtime's side: the stored row, and what the save does with it.

const rowOf = (lines: readonly RailEntry[] | null): unknown => (lines ? { v: 3, entries: lines } : undefined);

const entriesOf = (row: unknown): RailEntry[] => {
  const parsed = readStoredRail(row);
  if (parsed.kind === "absent") {
    return [];
  }
  if (parsed.kind !== "v3") {
    throw new Error(`The saved row reads back as ${parsed.kind}, not v3.`);
  }
  return parsed.entries;
};

/** `apps.rail.get`, read as the page keeps it (`readSavedRail`: kind, ref, zone and whether it is taken off). */
const savedOf = (row: unknown): UiSavedLine[] => {
  const live = liveRail(entriesOf(row), IN_USE);
  const wire = JSON.parse(JSON.stringify({ entries: live })) as { entries: RailEntry[] };
  return wire.entries.map(({ kind, ref, zone, hidden }) => ({
    kind,
    ref,
    zone,
    ...(hidden === true ? { hidden } : {}),
  }));
};

const refusalOf = (row: unknown, change: RailChange) =>
  railChangeRefusal(fullRail(liveRail(entriesOf(row), IN_USE), IN_USE), change);

/** The row after the change is saved; the same row when the rail stands as it did, since nothing is written then. */
const rowAfter = (row: unknown, change: RailChange): unknown => {
  const before = fullRailForWrite(entriesOf(row));
  const after = applyRailChange(before, change, "person");
  if (railsEqual(before, after)) {
    return row;
  }
  return { v: 3, entries: serializeRailEntries(after, extractUnknownRailEntries(row)) };
};

// Reading what the page draws.

interface Shape {
  top: string[];
  bottom: string[];
}

const shape = (groups: UiGroups): Shape => ({
  top: groups.top.map(types.appRailEntryKey),
  bottom: groups.bottom.map(types.appRailEntryKey),
});

const movableKeys = (groups: UiGroups, zone: RailZone): string[] =>
  groups[zone].filter(order.canMoveEntry).map(types.appRailEntryKey);

const movableEntries = (groups: UiGroups): UiEntry[] => [
  ...groups.top.filter(order.canMoveEntry),
  ...groups.bottom.filter(order.canMoveEntry),
];

const lineLabel = (line: UiSavedLine): string =>
  `${types.appRailEntryKey(line)}@${line.zone ?? "?"}${line.hidden ? " (off)" : ""}`;

describe("the page's drawn move and the runtime's saved order agree", () => {
  it("loads the page's modules and checks the places it expects (control: it cannot pass by checking nothing)", () => {
    expect(typeof order.moveChange).toBe("function");
    expect(typeof order.withMove).toBe("function");
    expect(typeof order.orderAppRail).toBe("function");
    expect(typeof order.canMoveEntry).toBe("function");
    expect(typeof types.appRailEntryKey).toBe("function");
    expect(ARRANGEMENTS).toHaveLength(12);
    const places = ARRANGEMENTS.map((arrangement) => {
      const drawn = order.orderAppRail(CANDIDATES, savedOf(rowOf(arrangement.lines)));
      return placesFor(movableEntries(drawn).length);
    });
    expect(places.reduce((sum, count) => sum + count, 0)).toBe(PLACES_EXPECTED);
  });

  it.each(ARRANGEMENTS)("draws a saved move as the page drew it, for $name", (arrangement) => {
    const row = rowOf(arrangement.lines);
    const saved = savedOf(row);
    const drawn = order.orderAppRail(CANDIDATES, saved);

    // The fixture is the arrangement it says: every saved line is drawn, except the ones meant not to be.
    expect(entriesOf(row).map(types.appRailEntryKey)).toEqual((arrangement.lines ?? []).map(types.appRailEntryKey));
    const drawnKeys = new Set([...shape(drawn).top, ...shape(drawn).bottom]);
    const notDrawn = new Set(
      [arrangement.unseen, arrangement.takenOff].flatMap((entry) => (entry ? [types.appRailEntryKey(entry)] : [])),
    );
    for (const line of arrangement.lines ?? []) {
      const key = types.appRailEntryKey(line);
      const shown = !notDrawn.has(key) && !line.hidden;
      expect(drawnKeys.has(key), `${key} should ${shown ? "" : "not "}be drawn`).toBe(shown);
    }

    const movable = movableEntries(drawn);
    let checked = 0;
    for (const entry of movable) {
      const entryKey = types.appRailEntryKey(entry);
      for (const zone of ZONES) {
        const others = movableKeys(drawn, zone).filter((key) => key !== entryKey);
        for (let index = 0; index <= others.length; index += 1) {
          const move = `${entry.name} to place ${index} of the ${zone} zone`;
          const change = order.moveChange(drawn, entry, zone, index);

          // Where the page would put the entry: its zone's movable entries without it, with it at `index`.
          const wanted = [...others.slice(0, index), entryKey, ...others.slice(index)];
          const alreadyThere = wanted.join() === movableKeys(drawn, zone).join();

          // 1. A change, or none when the entry already stands there.
          if (!change) {
            expect(alreadyThere, `${arrangement.name}: ${move} gave no change, but it does not stand there`).toBe(true);
            checked += 1;
            continue;
          }
          expect(alreadyThere, `${arrangement.name}: ${move} gave a change, but it already stands there`).toBe(false);

          const drewBeforeSaving = order.withMove(drawn, change);
          const savedAfter = rowAfter(row, change);
          const drawnAfterSaving = order.orderAppRail(CANDIDATES, savedOf(savedAfter));
          const story = [
            `${arrangement.name}: ${move}`,
            `  saved order before: ${saved.map(lineLabel).join(", ") || "(nothing saved)"}`,
            `  drawn before:       ${JSON.stringify(shape(drawn))}`,
            `  the change:         ${JSON.stringify(change)}`,
            `  page drew:          ${JSON.stringify(shape(drewBeforeSaving))}`,
            `  saved order after:  ${savedOf(savedAfter).map(lineLabel).join(", ")}`,
            `  saved order draws:  ${JSON.stringify(shape(drawnAfterSaving))}`,
          ].join("\n");

          // 2. The runtime lets the change through.
          expect(refusalOf(row, change), story).toBeNull();
          // 3. The runtime saves a new order (`rowAfter` is the row after `applyRailChange`).
          expect(savedAfter, story).not.toBe(row);
          // 4. The saved order draws what the page drew before saving.
          expect(shape(drawnAfterSaving), story).toEqual(shape(drewBeforeSaving));
          // And the entry is where it was asked to go.
          expect(movableKeys(drawnAfterSaving, zone)[index], story).toBe(entryKey);
          checked += 1;
        }
      }
    }
    expect(checked, `${arrangement.name}: places checked`).toBe(placesFor(movable.length));
  });
});
