import { describe, expect, it } from "vitest";
import { shouldAskAuto } from "./due.js";

/** When a chat asks Auto: started on it, or routed to an Auto pick once, and never over a model already named. */

const base = {
  startedOnAuto: false,
  routeIsAutoPick: false,
  askedBefore: false,
  pinned: false,
  callerNamedModel: false,
  liveVoiceRoute: false,
};

describe("shouldAskAuto", () => {
  it("asks for a chat started on Auto, and for one routed to an Auto pick it has not asked on", () => {
    expect(shouldAskAuto({ ...base, startedOnAuto: true })).toBe(true);
    expect(shouldAskAuto({ ...base, routeIsAutoPick: true })).toBe(true);
  });

  it("asks a routed chat once", () => {
    expect(shouldAskAuto({ ...base, routeIsAutoPick: true, askedBefore: true })).toBe(false);
  });

  it("never asks over a pin, a model the caller named, or a live voice route", () => {
    for (const blocker of ["pinned", "callerNamedModel", "liveVoiceRoute"] as const) {
      expect(shouldAskAuto({ ...base, startedOnAuto: true, routeIsAutoPick: true, [blocker]: true })).toBe(false);
    }
  });

  it("does not ask for an ordinary chat", () => {
    expect(shouldAskAuto(base)).toBe(false);
  });
});
