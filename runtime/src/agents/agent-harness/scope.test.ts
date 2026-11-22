import { describe, expect, it } from "vitest";
import {
  HARNESS_CHANGE_SCOPES,
  HARNESS_SCOPE_COLUMNS,
  harnessScopeRank,
  scopeAsked,
  scopeOf,
  settingsOf,
} from "./scope.js";

/**
 * What a harness agent may change, as one setting over the row's two columns
 * (Frank's ruling, 21 Nov 2026): the mapping each way, an older row's reading,
 * and the old spelling a block may still give.
 */

const FOLDER = { reach: "folder", readOnly: false } as const;
const READ_ONLY = { reach: "folder", readOnly: true } as const;
const ANYTHING = { reach: "computer", readOnly: false } as const;

describe("the three choices and the row's columns", () => {
  it("are nothing, folder and anything, narrowest first", () => {
    expect(HARNESS_CHANGE_SCOPES).toEqual(["nothing", "folder", "anything"]);
    expect(harnessScopeRank("nothing")).toBeLessThan(harnessScopeRank("folder"));
    expect(harnessScopeRank("folder")).toBeLessThan(harnessScopeRank("anything"));
  });

  it("read each way: read-only is nothing, computer and writable anything, the rest folder", () => {
    for (const scope of HARNESS_CHANGE_SCOPES) {
      expect(scopeOf(settingsOf(scope))).toBe(scope);
    }
    expect(scopeOf(FOLDER)).toBe("folder");
    expect(scopeOf(ANYTHING)).toBe("anything");
    expect(scopeOf(READ_ONLY)).toBe("nothing");
  });

  // The page keeps a copy of this mapping and pins it with a parity test against this export.
  it("are stored by one exported mapping, which settingsOf hands out as a copy", () => {
    expect(HARNESS_SCOPE_COLUMNS).toEqual({ nothing: READ_ONLY, folder: FOLDER, anything: ANYTHING });
    const copy = settingsOf("folder");
    copy.readOnly = true;
    expect(HARNESS_SCOPE_COLUMNS.folder.readOnly).toBe(false);
  });

  it("read an older row with both read-only and computer reach as nothing, stored back as nothing's columns", () => {
    expect(scopeOf({ reach: "computer", readOnly: true })).toBe("nothing");
    expect(settingsOf("nothing")).toEqual(READ_ONLY);
  });
});

describe("what a block asks for", () => {
  it("is mayChange when it names it, and the row's own scope when it names nothing", () => {
    expect(scopeAsked({ mayChange: "anything" }, FOLDER)).toEqual({ ok: true, scope: "anything" });
    expect(scopeAsked({}, ANYTHING)).toEqual({ ok: true, scope: "anything" });
    expect(scopeAsked({}, { reach: "computer", readOnly: true })).toEqual({ ok: true, scope: "nothing" });
  });

  it("reads the old spelling as the old page meant it", () => {
    expect(scopeAsked({ readOnly: true }, ANYTHING)).toEqual({ ok: true, scope: "nothing" });
    expect(scopeAsked({ reach: "computer" }, FOLDER)).toEqual({ ok: true, scope: "anything" });
    // Computer reach was the sandbox off, so on a read-only row it asks for writes again too.
    expect(scopeAsked({ reach: "computer" }, READ_ONLY)).toEqual({ ok: true, scope: "anything" });
    expect(scopeAsked({ reach: "computer", readOnly: true }, FOLDER)).toEqual({ ok: true, scope: "nothing" });
    expect(scopeAsked({ reach: "folder" }, ANYTHING)).toEqual({ ok: true, scope: "folder" });
    expect(scopeAsked({ reach: "folder" }, READ_ONLY)).toEqual({ ok: true, scope: "nothing" });
    expect(scopeAsked({ reach: "folder", readOnly: false }, READ_ONLY)).toEqual({ ok: true, scope: "folder" });
    expect(scopeAsked({ readOnly: false }, READ_ONLY)).toEqual({ ok: true, scope: "folder" });
    expect(scopeAsked({ readOnly: false }, { reach: "computer", readOnly: true })).toEqual({
      ok: true,
      scope: "anything",
    });
  });

  it("takes the old fields beside mayChange only when they say the same, and refuses what is no choice", () => {
    expect(scopeAsked({ mayChange: "nothing", readOnly: true, reach: "folder" }, FOLDER)).toEqual({
      ok: true,
      scope: "nothing",
    });
    for (const block of [
      { mayChange: "folder", readOnly: true },
      { mayChange: "anything", reach: "folder" },
      { mayChange: "nothing", reach: "computer" },
      { mayChange: "everything" },
      { mayChange: 2 },
      { reach: "sideways" },
      { readOnly: "yes" },
    ]) {
      expect(scopeAsked(block, FOLDER).ok, JSON.stringify(block)).toBe(false);
    }
  });
});
