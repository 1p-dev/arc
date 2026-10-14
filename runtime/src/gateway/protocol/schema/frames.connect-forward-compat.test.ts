import { Value } from "@sinclair/typebox/value";
import { describe, expect, it } from "vitest";
import { ConnectParamsSchema } from "./frames.js";

/**
 * [BEHAVIOUR, 2026-09-11] A newer companion must connect to an older instance.
 * Sidekick alpha.12 added `client.hardware`; instances on 0.3.225 and earlier
 * refused the whole connect frame ("invalid connect params"), and the Sidekick
 * treated that as a bad device token and signed itself out. The `client`
 * object now admits fields this gateway does not know; the frame's other
 * objects stay closed, and the known fields keep their shapes.
 */
const base = {
  minProtocol: 1,
  maxProtocol: 1,
  client: { id: "player-one-control-ui", version: "0.2.0-alpha.12", platform: "windows", mode: "webchat" },
};

describe("connect params: the client object tolerates fields a newer companion sends", () => {
  it("accepts a client field this gateway does not know, beside the ones it does", () => {
    expect(Value.Check(ConnectParamsSchema, base)).toBe(true);
    expect(
      Value.Check(ConnectParamsSchema, {
        ...base,
        client: { ...base.client, hardware: "ThinkPad X1, Core i7, 32 GB", nextYearsField: { anything: 1 } },
      }),
    ).toBe(true);
  });

  it("still refuses a known client field in the wrong shape, and an unknown top-level parameter", () => {
    expect(Value.Check(ConnectParamsSchema, { ...base, client: { ...base.client, version: "" } })).toBe(false);
    expect(Value.Check(ConnectParamsSchema, { ...base, client: { ...base.client, mode: "no-such-mode" } })).toBe(false);
    expect(Value.Check(ConnectParamsSchema, { ...base, futureTopLevel: true })).toBe(false);
  });
});
