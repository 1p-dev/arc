/**
 * The rule that decides whether a lost request may be resent.
 *
 * THE CASE THAT BITES is `an unknown failure code is uncertain`: flip that
 * default and a peer that accepted a message is reported as unreachable, the
 * caller resends, and somebody's agent runs the same turn twice on another
 * machine. The regression pins around it are the codes that genuinely prove a
 * request never left, and the 5xx that looks definitive and is not.
 */

import { describe, expect, it } from "vitest";
import { A2A_NEVER_ARRIVED_CODES, classifyA2aCallFailure, readA2aFailureCode } from "./failure.js";

function withCode(code: string): Error {
  const error = new TypeError("fetch failed");
  (error as { cause?: unknown }).cause = Object.assign(new Error("underlying"), { code });
  return error;
}

describe("classifying a failed call", () => {
  it("reads a code out of the cause chain, which is where Node puts it", () => {
    expect(readA2aFailureCode(withCode("ECONNREFUSED"))).toBe("ECONNREFUSED");
    expect(readA2aFailureCode(new Error("plain"))).toBeUndefined();
  });

  it.each([...A2A_NEVER_ARRIVED_CODES])("calls %s unreachable, because the request never left", (code) => {
    expect(classifyA2aCallFailure(withCode(code), { answered: false })).toMatchObject({
      kind: "refused",
      reason: "peer_unreachable",
    });
  });

  it("calls a socket reset uncertain, because the peer may already have it", () => {
    expect(classifyA2aCallFailure(withCode("UND_ERR_SOCKET"), { answered: false }).kind).toBe("uncertain");
    expect(classifyA2aCallFailure(withCode("UND_ERR_HEADERS_TIMEOUT"), { answered: false }).kind).toBe("uncertain");
  });

  it("calls a code it has never met uncertain rather than guessing", () => {
    expect(classifyA2aCallFailure(withCode("ESOMETHINGNEW"), { answered: false }).kind).toBe("uncertain");
    expect(classifyA2aCallFailure(new Error("no code at all"), { answered: false }).kind).toBe("uncertain");
  });

  it("calls a 4xx a refusal and a 5xx uncertain", () => {
    expect(classifyA2aCallFailure(new Error("403"), { answered: true, status: 403 })).toMatchObject({
      kind: "refused",
      reason: "peer_refused",
    });
    // A gateway in front of an instance that accepted the message answers 502
    // exactly as readily as a broken handler does.
    expect(classifyA2aCallFailure(new Error("502"), { answered: true, status: 502 }).kind).toBe("uncertain");
  });
});
