import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { closeUsageDb, setUsageDbPathForTests } from "../gateway/usage-db/database.js";
import { recordUsageEvent, type UsageEventInput } from "../gateway/usage-db/store.js";
import { holdHarnessSessionKey, resetHarnessSessionKeysForTests } from "../seat-keys/harness-session-registry.js";
import {
  failedTurnProxyCallMessage,
  harnessTurnEndpointCalls,
  harnessTurnEndpointUsage,
} from "./acp-turn-endpoint-usage.js";

// What a harness turn spent is what the endpoint recorded for the session's own key since the turn took the session.
// Another session's calls, a call from before the turn and a call that billed nothing must never count, or one chat's
// footer would show another's spend.

const SESSION = "agent:claude:acp:one";
const OTHER_SESSION = "agent:claude:acp:two";
const TURN_START = 1_000_000;
let directory = "";

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "acp-turn-endpoint-usage-"));
  setUsageDbPathForTests(join(directory, "usage.db"));
  holdHarnessSessionKey({ keyId: "ak_one", sessionKey: SESSION, harness: "claude" });
  holdHarnessSessionKey({ keyId: "ak_two", sessionKey: OTHER_SESSION, harness: "claude" });
});

afterEach(() => {
  resetHarnessSessionKeysForTests();
  closeUsageDb();
  setUsageDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function call(overrides: Partial<UsageEventInput> & { at: number }): void {
  const { at, ...rest } = overrides;
  recordUsageEvent({
    source: "proxy-call",
    subjectId: "ak_one",
    model: "anthropic/claude-opus-5-5",
    tokens: { input: 100, output: 20, cacheRead: 1_000, cacheWrite: 50, costUsd: 0.01 },
    now: at,
    ...rest,
  });
}

describe("a harness turn's usage from the endpoint's calls", () => {
  it("sums the billed calls recorded under the session's key since the turn began", () => {
    call({ at: TURN_START + 10 });
    call({ at: TURN_START + 20, tokens: { input: 300, output: 60, cacheRead: 3_000, cacheWrite: 0, costUsd: 0.03 } });

    const usage = harnessTurnEndpointUsage({ sessionKey: SESSION, sinceMs: TURN_START });
    expect(usage).toMatchObject({ calls: 2, input: 400, output: 80, cacheRead: 4_000, cacheWrite: 50 });
    expect(usage?.costUsd).toBeCloseTo(0.04);
  });

  it("never counts another session's calls, nor the session's calls from before the turn", () => {
    call({ at: TURN_START + 10 });
    call({ at: TURN_START + 15, subjectId: "ak_two" });
    call({ at: TURN_START - 1 });
    call({ at: TURN_START - 60_000 });

    expect(harnessTurnEndpointUsage({ sessionKey: SESSION, sinceMs: TURN_START })).toMatchObject({
      calls: 1,
      input: 100,
    });
    expect(harnessTurnEndpointUsage({ sessionKey: OTHER_SESSION, sinceMs: TURN_START })).toMatchObject({ calls: 1 });
  });

  it("never counts a call that billed nothing, a failed or an aborted one", () => {
    call({ at: TURN_START + 10 });
    call({ at: TURN_START + 11, outcome: "error" });
    call({ at: TURN_START + 12, outcome: "aborted" });

    expect(harnessTurnEndpointUsage({ sessionKey: SESSION, sinceMs: TURN_START })).toMatchObject({ calls: 1 });
  });

  it("never counts the calls the instance's own agents make, which are no harness's", () => {
    call({ at: TURN_START + 10, source: "session-turn", subjectId: "claude" });
    call({ at: TURN_START + 11, source: "system-call", subjectId: "ak_one" });

    expect(harnessTurnEndpointUsage({ sessionKey: SESSION, sinceMs: TURN_START })).toBeUndefined();
  });

  it("is none for a turn with no endpoint calls", () => {
    expect(harnessTurnEndpointUsage({ sessionKey: SESSION, sinceMs: TURN_START })).toBeUndefined();
  });

  it("is none for a session with no endpoint key, whatever the log holds for other keys", () => {
    call({ at: TURN_START + 10 });
    expect(harnessTurnEndpointUsage({ sessionKey: "agent:claude:acp:own-login", sinceMs: TURN_START })).toBeUndefined();
  });

  it("finds the session's key as the registry does, whatever the case and spacing of its name", () => {
    call({ at: TURN_START + 10 });
    expect(harnessTurnEndpointUsage({ sessionKey: ` ${SESSION.toUpperCase()} `, sinceMs: TURN_START })).toMatchObject({
      calls: 1,
    });
  });

  it("is none, and does not throw, when the log cannot be read: a metering fault never fails the turn", () => {
    const usage = harnessTurnEndpointUsage(
      { sessionKey: SESSION, sinceMs: TURN_START },
      {
        keyIdOf: () => "ak_one",
        sum: () => {
          throw new Error("database is locked");
        },
      },
    );
    expect(usage).toBeUndefined();
  });
});

describe("a harness turn's endpoint call outcomes", () => {
  it("counts ok, error, and aborted proxy calls and keeps the last call and last error details", () => {
    call({ at: TURN_START - 10, outcome: "error", upstreamStatus: 500, errorReason: "upstream_5xx" });
    call({ at: TURN_START + 10, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    call({ at: TURN_START + 20, outcome: "error", upstreamStatus: 429, errorReason: "rate_limit" });
    call({ at: TURN_START + 25, subjectId: "ak_two", outcome: "ok" });

    const summary = harnessTurnEndpointCalls({ sessionKey: SESSION, sinceMs: TURN_START });
    expect(summary).toEqual({
      ok: 0,
      error: 2,
      aborted: 0,
      lastCall: {
        outcome: "error",
        ts: TURN_START + 20,
        model: "anthropic/claude-opus-5-5",
        upstreamStatus: 429,
        errorReason: "rate_limit",
      },
      lastError: {
        ts: TURN_START + 20,
        model: "anthropic/claude-opus-5-5",
        upstreamStatus: 429,
        errorReason: "rate_limit",
      },
    });
    expect(failedTurnProxyCallMessage(summary, undefined)).toContain("429");
    expect(failedTurnProxyCallMessage(summary, undefined)).toContain("rate_limit");
  });

  it("keeps lastError when a later call succeeded, and returns no failure message", () => {
    call({ at: TURN_START + 10, outcome: "error", upstreamStatus: 502, errorReason: "upstream_5xx" });
    call({ at: TURN_START + 20, outcome: "ok" });

    const summary = harnessTurnEndpointCalls({ sessionKey: SESSION, sinceMs: TURN_START });
    expect(summary).toEqual({
      ok: 1,
      error: 1,
      aborted: 0,
      lastCall: { outcome: "ok", ts: TURN_START + 20, model: "anthropic/claude-opus-5-5" },
      lastError: {
        ts: TURN_START + 10,
        model: "anthropic/claude-opus-5-5",
        upstreamStatus: 502,
        errorReason: "upstream_5xx",
      },
    });
    expect(failedTurnProxyCallMessage(summary, TURN_START + 5)).toBeUndefined();
  });

  it("returns undefined without throwing for an unkeyed session or unreadable log", () => {
    expect(harnessTurnEndpointCalls({ sessionKey: "agent:claude:acp:own-login", sinceMs: TURN_START })).toBeUndefined();
    expect(
      harnessTurnEndpointCalls(
        { sessionKey: SESSION, sinceMs: TURN_START },
        {
          keyIdOf: () => "ak_one",
          summarizeOutcomes: () => {
            throw new Error("database is locked");
          },
        },
      ),
    ).toBeUndefined();
  });
});
