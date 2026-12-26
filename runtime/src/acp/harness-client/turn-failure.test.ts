import { RequestError } from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  holdHarnessSessionKey,
  recordHarnessSessionRoute,
  resetHarnessSessionKeysForTests,
} from "../../seat-keys/harness-session-registry.js";
import { HarnessRequestError } from "./connection.js";
import {
  describeHarnessAuthFailure,
  describeHarnessFailure,
  harnessFailureEndpoint,
  isHarnessControlRejection,
} from "./turn-failure.js";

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
      "Arc couldn't fetch its codex adapter (@agentclientprotocol/codex-acp@99.0.0): No matching version found for @agentclientprotocol/codex-acp@99.0.0.",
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

// A 401 on a session Arc's endpoint routes to a provider account is that account's credential
// refused upstream, and harness_setup (the harness's own sign-in) cannot fix it.
describe("an auth failure on an endpoint-routed harness", () => {
  afterEach(() => {
    resetHarnessSessionKeysForTests();
  });

  it("names the endpoint and says the provider refused its credential, with no harness_setup", () => {
    const error = rpc("Internal error: API Error: 401 Unauthorized");
    const message = describeHarnessFailure({
      harness: "kimi",
      command: "npx kimi-acp",
      error,
      endpoint: { name: "kimi/k3.1-pro" },
    });
    expect(message).toContain("kimi/k3.1-pro");
    expect(message).toMatch(/through Arc's endpoint/u);
    expect(message).toMatch(/provider refused/u);
    expect(message).not.toContain("harness_setup");
    expect(message).not.toContain("is not authenticated");
  });

  it("names the endpoint from what only the adapter's output showed, without quoting it", () => {
    const error = rpc("the ACP connection closed", { stderr: "HTTP 401 Unauthorized token abc-secret-xyz" });
    const message = describeHarnessFailure({ harness: "kimi", command: "x", error, endpoint: { name: "kimi" } });
    expect(message).toMatch(/provider refused/u);
    expect(message).not.toContain("harness_setup");
    expect(message).not.toContain("abc-secret-xyz");
  });

  it("says Arc's endpoint when no model is known for the session", () => {
    const message = describeHarnessAuthFailure({ harness: "codex", texts: ["HTTP 401 Unauthorized"], endpoint: {} });
    expect(message).toMatch(/through Arc's endpoint/u);
    expect(message).not.toContain("harness_setup");
  });

  it("keeps the harness_setup wording when the adapter itself says it has no sign-in", () => {
    const error = rpc("Authentication required (code -32000)");
    const message = describeHarnessFailure({ harness: "kimi", command: "x", error, endpoint: { name: "kimi" } });
    expect(message).toMatch(/^kimi is not authenticated — run harness_setup/u);
  });

  it("keeps the harness_setup wording for a harness on its own login", () => {
    const error = rpc("Internal error: API Error: 401 Unauthorized");
    const message = describeHarnessFailure({ harness: "antigravity", command: "agy acp", error });
    expect(message).toMatch(/^antigravity is not authenticated — run harness_setup/u);
  });

  it("reads the route and served model of the session from the key registry", () => {
    expect(harnessFailureEndpoint("agent:main:acp:own")).toBeUndefined();
    recordHarnessSessionRoute("agent:main:acp:routed", true);
    expect(harnessFailureEndpoint("agent:main:acp:routed")).toEqual({});
    holdHarnessSessionKey({
      keyId: "hk_fixture",
      sessionKey: "agent:main:acp:routed",
      harness: "kimi",
      access: {
        token: "fixture-token", // secret-scan-ok: test fixture, not a credential
        endpoints: {},
        models: { main: "k3.1-pro", provider: "kimi", served: [] },
      },
    });
    expect(harnessFailureEndpoint("agent:main:acp:routed")).toEqual({ name: "kimi/k3.1-pro" });
  });

  it("does not repeat a provider already in the served model's id, and handles missing provider or model", () => {
    recordHarnessSessionRoute("agent:main:acp:q", true);
    holdHarnessSessionKey({
      keyId: "hk_q",
      sessionKey: "agent:main:acp:q",
      harness: "kimi",
      access: { token: "t", endpoints: {}, models: { main: "kimi/k3.1-pro", provider: "kimi", served: [] } }, // secret-scan-ok: fixture
    });
    expect(harnessFailureEndpoint("agent:main:acp:q")).toEqual({ name: "kimi/k3.1-pro" });

    recordHarnessSessionRoute("agent:main:acp:bare", true);
    holdHarnessSessionKey({
      keyId: "hk_bare",
      sessionKey: "agent:main:acp:bare",
      harness: "kimi",
      access: { token: "t", endpoints: {}, models: { main: "k3.1-pro", provider: "", served: [] } }, // secret-scan-ok: fixture
    });
    expect(harnessFailureEndpoint("agent:main:acp:bare")).toEqual({ name: "k3.1-pro" });

    recordHarnessSessionRoute("agent:main:acp:prov-only", true);
    holdHarnessSessionKey({
      keyId: "hk_prov",
      sessionKey: "agent:main:acp:prov-only",
      harness: "kimi",
      access: { token: "t", endpoints: {}, models: { provider: "kimi", served: [] } }, // secret-scan-ok: fixture
    });
    expect(harnessFailureEndpoint("agent:main:acp:prov-only")).toEqual({ name: "kimi" });
  });
});

describe("a provider's server error an adapter reports as a line of its own", () => {
  const say = (harness: string, line: string) =>
    describeHarnessFailure({ harness, command: "x", error: new Error(line) });

  it.each([
    ["⚠ NOT_FOUND (code 404): Requested entity was not found.", "NOT_FOUND, code 404"],
    ["⚠ UNAVAILABLE (code 503): The service is currently unavailable.", "UNAVAILABLE, code 503"],
  ])("says %s passes and a message resumes the conversation, with the line itself", (line, named) => {
    const message = say("antigravity", line);
    expect(message).toContain(`server error (${named})`);
    expect(message).toContain("send a message to resume it");
    expect(message).toContain(`Underlying error: ${line}`);
  });

  it("keeps a limit's own words, which name its reset", () => {
    const line = "⚠ RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h54m.";
    expect(say("antigravity", line)).toBe(line);
  });

  it("keeps the words of a request the provider refused", () => {
    const line = "⚠ INVALID_ARGUMENT (code 400): Request contains an invalid argument.";
    expect(say("antigravity", line)).toBe(line);
  });

  it("reads no such line for a harness whose adapter reports none", () => {
    const line = "⚠ NOT_FOUND (code 404): Requested entity was not found.";
    expect(say("claude", line)).toBe(line);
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
