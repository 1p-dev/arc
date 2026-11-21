import { RequestError } from "@agentclientprotocol/sdk";
import { describe, expect, it } from "vitest";
import { HarnessRequestError } from "./connection.js";
import { describeHarnessAuthFailure, describeHarnessFailure, isHarnessControlRejection } from "./turn-failure.js";

function rpc(message: string, details: { code?: number; data?: unknown; stderr?: string } = {}): HarnessRequestError {
  return new HarnessRequestError(`claude session/prompt failed: ${message}`, {
    cause: new RequestError(details.code ?? -32000, message, details.data),
    ...(details.stderr ? { stderr: details.stderr } : {}),
    ...(details.code !== undefined ? { rpcCode: details.code } : {}),
    ...(details.data !== undefined ? { rpcData: details.data } : {}),
  });
}

describe("describeHarnessAuthFailure", () => {
  it("says the canonical JSON-RPC auth failure plainly, with the next step", () => {
    const message = describeHarnessAuthFailure({ harness: "codex", texts: ["Authentication required (code -32000)"] });
    expect(message).toContain("codex is not authenticated");
    expect(message).toContain("harness_setup");
    expect(message).toContain("Underlying error: Authentication required (code -32000)");
  });

  it.each([
    "Error: not logged in. Please run `claude login`.",
    "gemini: invalid API key provided",
    "HTTP 401 Unauthorized",
    "credentials expired; re-authenticate to continue",
    "OAuth token expired",
  ])("reads %s as a sign-in it lacks", (underlying) => {
    expect(describeHarnessAuthFailure({ harness: "claude", texts: [underlying] })).toContain(
      "claude is not authenticated",
    );
  });

  it("reads nothing else as one", () => {
    expect(
      describeHarnessAuthFailure({
        harness: "codex",
        texts: [
          "Resource not found (code -32002)",
          "adapter start failed",
          "ENOENT: no such file or directory",
          undefined,
        ],
      }),
    ).toBeUndefined();
  });

  it("bounds the underlying detail to one trimmed line", () => {
    const message = describeHarnessAuthFailure({
      harness: "codex",
      texts: [`\n\n   Authentication required ${"x".repeat(400)}\nsecond line`],
    });
    expect(message).not.toContain("second line");
    expect((message ?? "").length).toBeLessThan(400);
  });
});

describe("describeHarnessFailure", () => {
  it("adds Codex's own usage notice, with its reset time", () => {
    const error = rpc("Internal error", {
      code: -32603,
      data: { codexErrorInfo: "usageLimitExceeded", message: "You've hit your usage limit. Try again at 4:50 PM." },
    });
    expect(describeHarnessFailure({ harness: "codex", command: "npx codex-acp", error })).toBe(
      "claude session/prompt failed: Internal error: You've hit your usage limit. Try again at 4:50 PM.",
    );
  });

  it("says an adapter npm could not fetch as Arc's fetch, from the adapter's stderr", () => {
    const error = rpc("the ACP connection closed", {
      stderr:
        "npm error code ETARGET npm error notarget No matching version found for @agentclientprotocol/codex-acp@99.0.0.",
    });
    expect(
      describeHarnessFailure({ harness: "codex", command: "npx -y @agentclientprotocol/codex-acp@99.0.0", error }),
    ).toBe(
      "Player One couldn't fetch its codex adapter (@agentclientprotocol/codex-acp@99.0.0): No matching version found for @agentclientprotocol/codex-acp@99.0.0.",
    );
  });

  // Security review of arc/ha-int 60122f12a3, L13: what the harness printed reached the person's error and the transcript.
  it("never quotes the adapter's own output, which stays on the error for a person's diagnosis", () => {
    // A key's shape, built here so no key-shaped literal sits in the source.
    const printed = ["sk", "ant", "api03", "abcdefghijklmnopqrstuvwxyz0123456789"].join("-");
    const stderr = `starting\nfatal: bad config ${printed}\nprompt was: deploy to prod`;
    const error = rpc("the ACP connection closed", { stderr });
    const message = describeHarnessFailure({ harness: "claude", command: "npx x", error });
    // The request's own message, and nothing the adapter printed.
    expect(message).toBe(error.message);
    expect(message).not.toContain("bad config");
    expect(message).not.toContain("deploy to prod");
    expect(error.stderr).toBe(stderr);
  });

  it("says a sign-in it lacks from its output without quoting the output", () => {
    const error = rpc("the ACP connection closed", { stderr: "Error: Not logged in. Token abc-secret-xyz expired" });
    const message = describeHarnessFailure({ harness: "claude", command: "npx x", error });
    expect(message).toMatch(/^claude is not authenticated/u);
    expect(message).not.toContain("abc-secret-xyz");
  });
});

describe("isHarnessControlRejection", () => {
  it("is an unknown method or invalid params from the adapter, nothing else", () => {
    expect(isHarnessControlRejection(rpc("Invalid params", { code: -32602 }))).toBe(true);
    expect(isHarnessControlRejection(rpc("Method not found", { code: -32601 }))).toBe(true);
    expect(isHarnessControlRejection(rpc("Internal error", { code: -32603 }))).toBe(false);
    expect(isHarnessControlRejection(new Error("Invalid params"))).toBe(false);
  });
});
