import { describe, expect, it } from "vitest";
import { isRunnerAbortError, isSessionsYieldAbort } from "./abort.js";

describe("isRunnerAbortError", () => {
  it("matches AbortError by name", () => {
    expect(isRunnerAbortError(Object.assign(new Error("x"), { name: "AbortError" }))).toBe(true);
  });

  it("matches any message containing 'aborted' (provider-agnostic)", () => {
    // The raw DOMException Ollama/DeepSeek throws on abort.
    expect(isRunnerAbortError(new Error("The operation was aborted"))).toBe(true);
  });

  it("rejects non-abort errors and non-objects", () => {
    expect(isRunnerAbortError(new Error("network reset"))).toBe(false);
    expect(isRunnerAbortError("aborted")).toBe(false);
    expect(isRunnerAbortError(null)).toBe(false);
  });
});

describe("isSessionsYieldAbort", () => {
  // Regression: the tools_load auto-bump continuation must read as a clean yield
  // on EVERY provider, not just the SDKs whose abort error carries cause.
  it("recognises a raw provider abort via the signal reason (Ollama/DeepSeek)", () => {
    // No `cause` on the error — only the authoritative signal reason saves it.
    expect(
      isSessionsYieldAbort({
        yieldDetected: true,
        err: new Error("The operation was aborted"),
        signalReason: "sessions_yield",
      }),
    ).toBe(true);
  });

  it("still recognises the SDK abort via err.cause (Anthropic/OpenAI)", () => {
    expect(
      isSessionsYieldAbort({
        yieldDetected: true,
        err: Object.assign(new Error("aborted"), { cause: "sessions_yield" }),
        signalReason: undefined,
      }),
    ).toBe(true);
  });

  it("does not treat the abort as a yield unless the yield trigger fired", () => {
    expect(
      isSessionsYieldAbort({
        yieldDetected: false,
        err: new Error("The operation was aborted"),
        signalReason: "sessions_yield",
      }),
    ).toBe(false);
  });

  it("does not swallow a user-stop/timeout abort that races in after yieldDetected", () => {
    // yieldDetected is set, but the run was aborted for a DIFFERENT reason and
    // the error carries no sessions_yield cause — must stay a real abort.
    expect(
      isSessionsYieldAbort({
        yieldDetected: true,
        err: Object.assign(new Error("aborted"), { name: "AbortError" }),
        signalReason: "user_stop",
      }),
    ).toBe(false);
  });

  it("requires an abort-shaped error even when the signal reason matches", () => {
    expect(
      isSessionsYieldAbort({
        yieldDetected: true,
        err: new Error("billing: insufficient credit"),
        signalReason: "sessions_yield",
      }),
    ).toBe(false);
  });
});
