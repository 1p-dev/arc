/**
 * A public link's terms as a share takes them (lanes/fold.md F5, U11): the
 * normalisers refuse what the share RPCs and the share tool must refuse, by the
 * field a page points at, and pass the rest through the link's own validator.
 */

import { describe, expect, it } from "vitest";
import { normalizeAgentShareTerms, normalizeAgentShareUpdate } from "./share-terms.js";

describe("the opening terms", () => {
  it.each([
    ["not an object", "dailyAllowance=5", "terms"],
    ["a key the link does not take", { roundTripCeiling: 3 }, "roundTripCeiling"],
    ["a limit that is not a number", { dailyAllowance: "lots" }, "dailyAllowance"],
    ["a limit past its ceiling", { dailyAllowance: 10_000_000 }, "dailyAllowance"],
    ["a limit under its floor", { turnsPerConversation: 0 }, "turnsPerConversation"],
    ["an allowlist that is not a list", { originAllowlist: "https://shop.example" }, "originAllowlist"],
    ["an allowlist entry that is not an origin", { originAllowlist: ["shop dot example"] }, "originAllowlist"],
    ["a notice that is not text", { visitorNotice: 42 }, "visitorNotice"],
    ["a notice with a control byte", { visitorNotice: "closed\u0007" }, "visitorNotice"],
  ])("refuses %s, naming the field", (_label, raw, field) => {
    expect(normalizeAgentShareTerms(raw)).toMatchObject({ ok: false, code: "invalid_settings", field });
  });

  it("takes nothing as the defaults, a null limit as no limit, and normalises the origins", () => {
    expect(normalizeAgentShareTerms(undefined)).toEqual({ ok: true, terms: {} });
    expect(
      normalizeAgentShareTerms({
        dailyAllowance: null,
        retentionDays: 7,
        originAllowlist: ["https://Shop.Example/", "https://shop.example"],
        visitorNotice: "  Back soon.  ",
      }),
    ).toEqual({
      ok: true,
      terms: {
        dailyAllowance: null,
        retentionDays: 7,
        originAllowlist: ["https://shop.example"],
        visitorNotice: "Back soon.",
      },
    });
  });
});

describe("a change to a live link", () => {
  it.each([
    ["an empty change", {}, "agent"],
    ["not an object", ["suspended"], "agent"],
    ["a key the link does not have", { name: "Shop" }, "name"],
    ["a guard turned off", { turnsPerMinute: null }, "turnsPerMinute"],
    ["a guard that is not a number", { concurrentStreams: "2" }, "concurrentStreams"],
    ["a suspend that is not true or false", { suspended: "yes" }, "suspended"],
    ["a tool switch that is not true or false", { restoreWithheldTools: 1 }, "restoreWithheldTools"],
    ["a notice that is neither text nor null", { visitorNotice: 7 }, "visitorNotice"],
  ])("refuses %s, naming the field", (_label, raw, field) => {
    expect(normalizeAgentShareUpdate(raw)).toMatchObject({ ok: false, code: "invalid_settings", field });
  });

  it("keeps a null that turns a business limit off, a cleared notice and the suspend switch", () => {
    expect(normalizeAgentShareUpdate({ dailyAllowance: null, visitorNotice: null, suspended: true })).toEqual({
      ok: true,
      update: { dailyAllowance: null, visitorNotice: null, suspended: true },
    });
  });
});
