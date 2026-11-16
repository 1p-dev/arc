import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { ResolvedRoute } from "../routing/router.js";
import { autoMayAsk, shouldAskAuto } from "./due.js";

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

// The turn paths check this before they load Auto or read the routing table, so a chat on an Auto pick that has
// asked, or is pinned, costs nothing more on its later messages (the review, 2026-11-16).
describe("autoMayAsk", () => {
  const autoPick = { primary: { provider: "a", model: "m" }, fallbacks: [], source: "default", autoPick: { models: [] } };
  const plain = { primary: { provider: "a", model: "m" }, fallbacks: [], source: "default" };
  const entry = (extra: Record<string, unknown> = {}) => ({ sessionId: "s", updatedAt: 1, ...extra }) as SessionEntry;

  it("may ask for a chat started on Auto, and for an Auto pick's chat that has not asked and has no pin", () => {
    expect(autoMayAsk(entry({ autoModelPending: true }), plain as ResolvedRoute)).toBe(true);
    expect(autoMayAsk(entry(), autoPick as ResolvedRoute)).toBe(true);
  });

  it("does not for an Auto pick's chat that has asked or is pinned, a chat on no Auto pick, or no chat", () => {
    expect(autoMayAsk(entry({ autoModelAsked: true }), autoPick as ResolvedRoute)).toBe(false);
    expect(autoMayAsk(entry({ modelOverride: "m" }), autoPick as ResolvedRoute)).toBe(false);
    expect(autoMayAsk(entry(), plain as ResolvedRoute)).toBe(false);
    expect(autoMayAsk(undefined, autoPick as ResolvedRoute)).toBe(false);
  });
});
