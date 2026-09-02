import { describe, expect, it } from "vitest";
import { buildResolvedRunTerminalErrorData } from "./terminal-lifecycle.js";

describe("resolved run terminal lifecycle", () => {
  it("includes bounded malformed tool-call metadata for the gateway recovery owner", () => {
    const parseError = "Unexpected end of JSON input";
    expect(
      buildResolvedRunTerminalErrorData(parseError, {
        toolName: "teammate",
        parseError,
      }),
    ).toEqual({
      phase: "error",
      error: parseError,
      malformedToolCall: {
        toolName: "teammate",
        parseError,
      },
    });
  });
});
