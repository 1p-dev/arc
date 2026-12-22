import { describe, expect, it } from "vitest";
import { AcpRuntimeError, toAcpRuntimeError } from "../runtime/errors.js";
import { acpErrorFromTurnEvent } from "./manager.utils.js";

describe("the error a runtime's error event fails its turn with", () => {
  it("carries a coding harness's structured endReason, which survives the command's error boundary", () => {
    const error = acpErrorFromTurnEvent({
      code: "ACP_TURN_FAILED",
      message: "Claude Code ended mid-turn: the link to Sidekick on Box was lost.",
      endReason: "the link to Sidekick on Box was lost",
    });

    expect(error).toBeInstanceOf(AcpRuntimeError);
    expect(error).toMatchObject({
      code: "ACP_TURN_FAILED",
      message: "Claude Code ended mid-turn: the link to Sidekick on Box was lost.",
      endReason: "the link to Sidekick on Box was lost",
    });
    // commands/agent.ts reads it after `toAcpRuntimeError`, which keeps the same instance.
    expect(toAcpRuntimeError({ error, fallbackCode: "ACP_TURN_FAILED", fallbackMessage: "x" }).endReason).toBe(
      "the link to Sidekick on Box was lost",
    );
  });

  it("carries none for an event without one, whatever its message says", () => {
    const error = acpErrorFromTurnEvent({
      code: "acp_turn_failed",
      message: "x ended mid-turn: the link to Sidekick on Box was lost.",
    });

    expect(error.code).toBe("ACP_TURN_FAILED");
    expect(error.endReason).toBeUndefined();
    expect(error).not.toHaveProperty("endReason");
  });

  it("falls back to the default code and message", () => {
    const error = acpErrorFromTurnEvent({ code: "not-a-code", message: "  " });

    expect(error.code).toBe("ACP_TURN_FAILED");
    expect(error.message).toBe("ACP turn failed before completion.");
  });
});
