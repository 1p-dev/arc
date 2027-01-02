import { describe, expect, it } from "vitest";
import { classifyFailoverReason, formatAssistantErrorText } from "./errors.js";
import { isTimeoutErrorMessage, isTransientNetworkOrStreamDropMessage } from "./failover-matches.js";

describe("cut-connection phrases classify as timeout", () => {
  it.each([
    "LLM request failed: network connection was interrupted.",
    "The socket connection was closed unexpectedly.",
    "TypeError: terminated (other side closed)",
    "read tcp 10.0.0.1:443: read: connection reset by peer",
    "write tcp 10.0.0.1:443: software caused connection aborted",
    "WebSocket connection lost during response",
    "upstream connect error or disconnect/reset before headers",
  ])("classifies %s as timeout and a transient cut connection", (raw) => {
    expect(classifyFailoverReason(raw)).toBe("timeout");
    expect(isTransientNetworkOrStreamDropMessage(raw)).toBe(true);
  });

  it("does not match substring 'reconnection aborted'", () => {
    const raw = "[SSE] Reconnection aborted or disabled";
    expect(classifyFailoverReason(raw)).toBeNull();
    expect(isTransientNetworkOrStreamDropMessage(raw)).toBe(false);
  });

  it("keeps auth, billing, rate-limit, and overload precedence over broad transport wording", () => {
    expect(classifyFailoverReason("401 invalid_api_key (connection lost)")).toBe("auth_permanent");
    expect(classifyFailoverReason("402 insufficient credits; connection aborted")).toBe("billing");
    expect(classifyFailoverReason("429 rate limit exceeded; connection lost")).toBe("rate_limit");
    expect(classifyFailoverReason("529 overloaded_error; connection reset")).toBe("overloaded");
  });

  it("keeps stall deadlines out of transient cut-connection matching", () => {
    expect(classifyFailoverReason("Provider response stalled mid-stream after 300s")).toBe("timeout");
    expect(isTransientNetworkOrStreamDropMessage("Provider response stalled mid-stream after 300s")).toBe(false);
    expect(isTransientNetworkOrStreamDropMessage("Provider response stalled before first content after 180s")).toBe(
      false,
    );
  });
});

describe("a bare 'terminated' is a cut connection only as the whole error text", () => {
  it.each(["terminated", "Terminated", "  terminated\n", "Connection error."])(
    "reads %j as a cut connection: timeout and transient, like Connection error.",
    (raw) => {
      expect(classifyFailoverReason(raw)).toBe("timeout");
      expect(isTimeoutErrorMessage(raw)).toBe(true);
      expect(isTransientNetworkOrStreamDropMessage(raw)).toBe(true);
    },
  );

  it.each([
    "403 terminated",
    "terminated by the operator",
    "The process was terminated.",
    "CLI produced no output for 30s and was terminated.",
    "Request was aborted.",
  ])("leaves %j as it was", (raw) => {
    expect(isTimeoutErrorMessage(raw)).toBe(false);
    expect(isTransientNetworkOrStreamDropMessage(raw)).toBe(false);
    expect(classifyFailoverReason(raw)).not.toBe("timeout");
  });

  it("shows the person the same words as for Connection error., and leaves longer texts their own", () => {
    const shown = (errorMessage: string) =>
      formatAssistantErrorText({ stopReason: "error", errorMessage } as unknown as Parameters<
        typeof formatAssistantErrorText
      >[0]);
    expect(shown("terminated")).toBe("LLM request failed: network connection error.");
    expect(shown("terminated")).toBe(shown("Connection error."));
    for (const longer of ["403 terminated", "The process was terminated."]) {
      expect(shown(longer)).not.toBe("LLM request failed: network connection error.");
    }
  });
});
