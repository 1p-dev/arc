import { describe, expect, it } from "vitest";
import { TimeoutError } from "../infra/timeout.js";
import { describeStrandFailure } from "./context-search-shared.js";

/**
 * describeStrandFailure classifies a strand's failure by its name, not by
 * instanceof, because errors cross plugin bundle copies. The context search's
 * own TimeoutError was replaced by infra/timeout.ts's, which keeps the name.
 */
describe("describeStrandFailure", () => {
  it("reads the shared deadline's TimeoutError as a timeout", () => {
    expect(describeStrandFailure("notes", new TimeoutError("search notes", 1500), 1500)).toBe(
      "[notes] timed out (1500ms)",
    );
  });

  it("reads the request gate's deadline as a timeout too", () => {
    const gateTimeout = Object.assign(new Error('timed out (800ms after admission by gate "fold")'), {
      name: "GateTimeoutError",
    });
    expect(describeStrandFailure("fold", gateTimeout, 800)).toBe("[fold] timed out (800ms)");
  });

  it("keeps any other failure's message", () => {
    expect(describeStrandFailure("fts5", new Error("index unavailable"), 500)).toBe("[fts5] error: index unavailable");
  });
});
