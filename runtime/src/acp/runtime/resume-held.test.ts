import { describe, expect, it } from "vitest";
import { AcpRuntimeError } from "./errors.js";
import { RESUME_HELD_LEAD, resumeHeldError, resumeHeldMessage } from "./resume-held.js";

/** 25 Nov 2026, Frank: a harness that cannot resume its own session fails, held, and is resumed on it later. */
describe("a held harness session's failure", () => {
  it("names why, says nothing was started fresh and the session is kept, and how to start over on purpose", () => {
    const text = resumeHeldMessage("host.example.com-wsl is not connected now, so Claude Code cannot start there.");
    expect(text.startsWith(RESUME_HELD_LEAD)).toBe(true);
    expect(text).toContain(": host.example.com-wsl is not connected now, so Claude Code cannot start there. It is held");
    expect(text).toContain("nothing was started fresh");
    expect(text).toContain("start a new chat with the agent");
  });

  it("is a session start failure, its cause kept", () => {
    const cause = new Error("adapter gone");
    const error = resumeHeldError(cause);
    expect(error).toBeInstanceOf(AcpRuntimeError);
    expect(error.code).toBe("ACP_SESSION_INIT_FAILED");
    expect(error.cause).toBe(cause);
    expect(error.message).toContain("could not be resumed: adapter gone. It is held");
  });
});
