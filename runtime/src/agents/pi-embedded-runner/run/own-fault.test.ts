import { afterEach, describe, expect, it, vi } from "vitest";
import { log } from "../logger.js";
import { ownFaultOf } from "./own-fault.js";

const RUN = { requestSent: false, runId: "r1", provider: "anthropic", model: "claude-opus-5" };

describe("the log line of an error of Arc's own", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("holds the stack, with a secret in it masked", () => {
    const written = vi.spyOn(log, "error").mockImplementation(() => {});
    const key = `sk-ant-api03-${"a1B2c3D4".repeat(6)}`; // secret-scan-ok: made up here

    ownFaultOf({ ...RUN, error: new RangeError(`Invalid value ${key}`) });

    const line = String(written.mock.calls[0]?.[0]);
    expect(line).toContain("evt=own_fault runId=r1 own=true requestSent=false stack=RangeError: Invalid value");
    expect(line).toContain("own-fault.test.ts");
    expect(line).not.toContain(key);
  });

  it("says when there is no stack", () => {
    const written = vi.spyOn(log, "error").mockImplementation(() => {});

    ownFaultOf({ ...RUN, requestSent: true, error: "Maximum call stack size exceeded" });

    expect(String(written.mock.calls[0]?.[0])).toContain("stack=no stack: the model library passed on the text");
  });

  it("logs a mistake in code after a request too, and leaves the failure as it was", () => {
    const written = vi.spyOn(log, "error").mockImplementation(() => {});

    const failure = ownFaultOf({ ...RUN, requestSent: true, error: new TypeError("x is not iterable") });

    expect(failure).toBeUndefined();
    expect(String(written.mock.calls[0]?.[0])).toContain("own=false requestSent=true");
  });
});
