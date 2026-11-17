import { describe, expect, it } from "vitest";
import { readOpenAIAccountLimit, usageLimitAnswer } from "./account-limit.js";
import { buildOpenAICodexResponsesForward, buildOpenAIResponsesForward } from "./responses-forward.js";

// How OpenAI's upstreams word a spent plan window, read for the model endpoint that forwards their wire. The shapes are
// the ChatGPT backend's `usage_limit_reached` as Codex CLI reads it, and its `x-codex-*` window headers.

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const HOUR = 60 * 60 * 1000;

function refusal(error: Record<string, unknown>, headers: Record<string, string> = {}, status = 429) {
  return { status, headers: new Headers(headers), body: JSON.stringify({ error }), now: NOW };
}

describe("reading a ChatGPT plan's usage limit off a refusal", () => {
  it("rests the account until the reset the error states, named for the window the headers say is spent", () => {
    const resetsAt = NOW + 3 * HOUR;
    expect(
      readOpenAIAccountLimit(
        refusal(
          { type: "usage_limit_reached", message: "The usage limit has been reached", resets_at: resetsAt / 1000 },
          { "x-codex-primary-used-percent": "100", "x-codex-primary-window-minutes": "300" },
        ),
      ),
    ).toEqual({ kind: "account", until: resetsAt, reason: "5h-limit" });
  });

  it("names the weekly window when that is the one spent, and reads an older reply's reset in seconds", () => {
    expect(
      readOpenAIAccountLimit(
        refusal(
          { type: "usage_limit_reached", resets_in_seconds: 2 * 24 * 3600 },
          {
            "x-codex-primary-used-percent": "40",
            "x-codex-primary-window-minutes": "300",
            "x-codex-secondary-used-percent": "100",
            "x-codex-secondary-window-minutes": "10080",
          },
        ),
      ),
    ).toEqual({ kind: "account", until: NOW + 48 * HOUR, reason: "weekly-limit" });
  });

  it("takes the reset from the spent window's header when the error gives none", () => {
    expect(
      readOpenAIAccountLimit(
        refusal(
          { type: "usage_limit_reached" },
          {
            "x-codex-primary-used-percent": "100",
            "x-codex-primary-window-minutes": "300",
            "x-codex-primary-reset-after-seconds": "5400",
          },
        ),
      ),
    ).toEqual({ kind: "account", until: NOW + 90 * 60 * 1000, reason: "5h-limit" });
  });

  it("reads the error of a stream that failed before its first output the same way", () => {
    const resetsAt = NOW + HOUR;
    const streamed = refusal({ code: "usage_limit_reached", resets_at: resetsAt / 1000 }, {}, 200);
    expect(readOpenAIAccountLimit(streamed)).toEqual({ kind: "account", until: resetsAt, reason: "usage-limit" });
  });

  it("says the limit is the account's but leaves the reset to the runtime when none is stated or it is not believable", () => {
    expect(readOpenAIAccountLimit(refusal({ type: "usage_limit_reached" }))).toEqual({ kind: "unstated" });
    expect(
      readOpenAIAccountLimit(refusal({ type: "usage_limit_reached", resets_at: (NOW + 40 * 24 * HOUR) / 1000 })),
    ).toEqual({ kind: "unstated" });
  });

  it("claims nothing that is not a spent plan window: a rate limit, a quota, a body that is not JSON", () => {
    expect(readOpenAIAccountLimit(refusal({ type: "requests", code: "rate_limit_exceeded" }))).toBeUndefined();
    expect(readOpenAIAccountLimit(refusal({ type: "insufficient_quota" }))).toBeUndefined();
    expect(readOpenAIAccountLimit({ status: 429, headers: new Headers(), body: "busy", now: NOW })).toBeUndefined();
  });
});

describe("the endpoint's own limit answer, in OpenAI's words", () => {
  it("is a usage_limit_reached with its reset, which reads back as the account's limit", () => {
    const until = NOW + 2 * HOUR;
    const body = usageLimitAnswer({ message: "Every account is resting.", until });

    expect(body).toEqual({
      error: { type: "usage_limit_reached", message: "Every account is resting.", resets_at: until / 1000 },
    });
    const refused = { status: 429, headers: new Headers(), body: JSON.stringify(body), now: NOW };
    expect(readOpenAIAccountLimit(refused)).toEqual({ kind: "account", until, reason: "usage-limit" });
  });

  it("is what both of OpenAI's forwards answer with", () => {
    expect(buildOpenAIResponsesForward().limitAnswer).toBe(usageLimitAnswer);
    expect(buildOpenAICodexResponsesForward().limitAnswer).toBe(usageLimitAnswer);
  });
});
