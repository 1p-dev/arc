/**
 * `routing.test` simulates a job's need: the routing tool's `simulate` and the
 * models tool's `pick` send `{ need }` in the context, and the handler must
 * hand it to the router, or every simulation of a need answers the ordinary
 * route instead.
 */
import { describe, expect, it } from "vitest";
import { sanitizeContext } from "./routing.js";

describe("routing.test's context", () => {
  it("carries a job's need to the router", () => {
    expect(sanitizeContext({ surface: "fold", need: "cheap" })).toMatchObject({ surface: "fold", need: "cheap" });
    expect(sanitizeContext({ need: "fast" }).need).toBe("fast");
  });

  it("drops a need the catalogue does not rank", () => {
    for (const need of ["default", "quick", 3, null]) {
      expect(sanitizeContext({ need })).not.toHaveProperty("need");
    }
  });
});
