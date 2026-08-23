import { describe, it, expect } from "vitest";
import { classifyBridgeThrow } from "./flowRuntimeLocalBridge.js";

// #597. The bridge mapped every handler throw to HTTP 500, so a permanent
// caller-input error -- SessionInputTargetNotFoundError, "the target chat does
// not exist" -- reached the flow artifact as an indistinguishable internal
// fault. The artifact crashed unhandled and a healing pass ran that could not
// help. Observed on ai.host.example.com, 2026-08-23.
//
// The production discriminator is the error's `name`, the same way
// job-completion-turn.ts already identifies this error across the
// plugin/easyclaw boundary, so these construct the error by name rather than
// importing the class (plugin has no such import, by design).

function targetNotFound(message = "target chat does not exist"): Error {
  const err = new Error(message);
  err.name = "SessionInputTargetNotFoundError";
  return err;
}

describe("classifyBridgeThrow (#597)", () => {
  it("answers 4xx with a machine code for a permanent caller-input error", () => {
    expect(classifyBridgeThrow(targetNotFound())).toEqual({
      status: 422,
      error: { error: "session_target_not_found", message: "target chat does not exist" },
    });
  });

  it("keeps every other throw a 500 with no error code -- the inversion that must not move", () => {
    // A genuine internal fault stays a 500 and carries only a message, so the
    // artifact and the trail still read it as internal. Widening the caller-input
    // branch to catch this is the mutation that must fail.
    expect(classifyBridgeThrow(new Error("something broke inside"))).toEqual({
      status: 500,
      error: { message: "something broke inside" },
    });
  });

  it("treats a non-Error throw as internal, not caller-input", () => {
    expect(classifyBridgeThrow("boom")).toEqual({ status: 500, error: { message: "boom" } });
  });

  it("does not classify by message text -- an ordinary error that happens to mention a chat is still 500", () => {
    // The discriminator is the typed name, not the words. An internal fault
    // whose message contains "target chat" must not be downgraded to a caller
    // error.
    expect(classifyBridgeThrow(new Error("target chat cache write failed"))).toEqual({
      status: 500,
      error: { message: "target chat cache write failed" },
    });
  });
});
