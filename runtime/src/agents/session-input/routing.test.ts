import { describe, expect, it } from "vitest";
import { sessionInputRoutingRunParams } from "./gateway.js";

/** A telephone caller's turn declares its surface and scope on the queue input; the run must receive both. */
describe("session input routing on a queued system turn", () => {
  it("maps surface and voice mode onto the run's routing and the scope onto routingScope", () => {
    expect(sessionInputRoutingRunParams({ surface: "voice", voiceMode: true, scope: "telephony" })).toEqual({
      routing: { surface: "voice", voiceMode: true },
      routingScope: "telephony",
    });
  });

  it("carries only what was declared", () => {
    expect(sessionInputRoutingRunParams({ scope: " telephony " })).toEqual({ routingScope: "telephony" });
    expect(sessionInputRoutingRunParams({ voiceMode: false })).toEqual({ routing: { voiceMode: false } });
    expect(sessionInputRoutingRunParams({ surface: " " })).toEqual({});
    expect(sessionInputRoutingRunParams(undefined)).toEqual({});
  });
});
