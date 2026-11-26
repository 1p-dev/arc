import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { recordAgyQuota } from "./antigravity-quota-store.js";
import {
  AGY_LIMIT_REST_FALLBACK_MS,
  AGY_QUOTA_MAX_BYTES,
  AgyQuotaWatch,
  agyRestingFrom,
  agySignInFailureOf,
  agySignInFailureOfError,
  antigravityResting,
  antigravityRestingRefusal,
  isAgyLimitFailure,
  parseAgyUsage,
  resetAntigravityRestingForTests,
} from "./antigravity-quota.js";

/**
 * Antigravity CLI's quota as agy's `/usage` answer says it (the last stored read), and the resting state a turn's
 * Google limit puts that sign-in on that computer in. Arc runs no `agy -p` of its own.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");
const GEMINI_RESET = "2026-12-03T21:17:23Z";
const FIVE_H_RESET = "2026-11-27T01:00:00Z";

function answer(gemini: number, claude5h = 1, claudeReset = "1970-01-01T00:00:00Z"): string {
  return JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Hydrogen, Gemini 3.8 Flash",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: gemini,
                reset_time: GEMINI_RESET,
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: claude5h, reset_time: claudeReset },
            ],
          },
        ],
      },
    },
    usage: { inputTokens: 0, outputTokens: 0 },
  });
}

/** A stored `/usage` read, as the store holds one. */
function readOf(text: string, at: number) {
  const quota = parseAgyUsage(text, at);
  if (!quota) {
    throw new Error("the test's answer did not parse");
  }
  return quota;
}

afterEach(() => {
  resetAntigravityRestingForTests();
});

describe("parsing agy's /usage answer", () => {
  it("reads groups, models and buckets, and takes a 1970 reset as none", () => {
    const quota = parseAgyUsage(answer(0.9938), NOW);
    expect(quota?.readAt).toBe(NOW);
    expect(quota?.groups).toEqual([
      {
        name: "Gemini Models",
        models: ["Gemini 4 Hydrogen", "Gemini 3.8 Flash"],
        buckets: [
          { id: "gemini-weekly", window: "weekly", remainingFraction: 0.9938, resetsAt: Date.parse(GEMINI_RESET) },
        ],
      },
      {
        name: "Claude and GPT models",
        models: [],
        buckets: [
          { id: "3p-weekly", window: "weekly", remainingFraction: 1 },
          { id: "3p-5h", window: "5h", remainingFraction: 1 },
        ],
      },
    ]);
  });

  it.each([
    ["empty", ""],
    ["not JSON", "Error: not signed in"],
    ["a failed command", JSON.stringify({ status: "ERROR", command: { data: { groups: [] } } })],
    ["no groups", JSON.stringify({ status: "SUCCESS", command: { data: {} } })],
    [
      "groups with junk buckets",
      JSON.stringify({
        status: "SUCCESS",
        command: { data: { groups: [{ buckets: [{ id: 1 }, "x", { id: "b" }] }, 7] } },
      }),
    ],
    ["an array", "[1,2]"],
    ["oversized", `{"status":"SUCCESS","pad":"${"x".repeat(AGY_QUOTA_MAX_BYTES)}"}`],
  ])("is none for %s", (_what, text) => {
    expect(parseAgyUsage(text, NOW)).toBeUndefined();
  });

  it("clamps a fraction outside 0..1 and ignores unknown fields", () => {
    const text = JSON.stringify({
      status: "SUCCESS",
      extra: { anything: true },
      command: { data: { groups: [{ name: "G", buckets: [{ id: "b", remaining_fraction: -2, odd: 1 }] }] } },
    });
    expect(parseAgyUsage(text, NOW)?.groups[0]?.buckets).toEqual([{ id: "b", remainingFraction: 0 }]);
  });
});

describe("resting at a limit", () => {
  const quotaAt = (gemini: number, claude5h = 1, claudeReset?: string) => {
    const quota = parseAgyUsage(answer(gemini, claude5h, claudeReset), NOW);
    if (!quota) {
      throw new Error("fixture did not parse");
    }
    return quota;
  };

  it("rests until the reset of the empty bucket of the session's model's group", () => {
    expect(agyRestingFrom({ quota: quotaAt(0), model: "gemini-4-hydrogen", now: NOW })).toEqual({
      until: Date.parse(GEMINI_RESET),
      reason: "weekly-limit",
    });
    // Near empty counts too.
    expect(agyRestingFrom({ quota: quotaAt(0.004), model: "gemini-3.8-flash", now: NOW })?.until).toBe(
      Date.parse(GEMINI_RESET),
    );
  });

  it("does not rest a model whose own group has room", () => {
    expect(agyRestingFrom({ quota: quotaAt(0), model: "claude-sonnet-4-6", now: NOW })).toBeUndefined();
    expect(agyRestingFrom({ quota: quotaAt(0.5), model: "gemini-4-hydrogen", now: NOW })).toBeUndefined();
  });

  it("with no model known, rests only when every group is out", () => {
    expect(agyRestingFrom({ quota: quotaAt(0), now: NOW })).toBeUndefined();
    expect(agyRestingFrom({ quota: quotaAt(0, 0, FIVE_H_RESET), now: NOW })).toEqual({
      until: Date.parse(GEMINI_RESET),
      reason: "weekly-limit",
    });
  });

  it("never rests on an empty bucket that names no reset (1970), nor on one already past", () => {
    expect(agyRestingFrom({ quota: quotaAt(1, 0), model: "claude-opus", now: NOW })).toBeUndefined();
    expect(
      agyRestingFrom({ quota: quotaAt(0), model: "gemini-4-hydrogen", now: Date.parse(GEMINI_RESET) + 1 }),
    ).toBeUndefined();
  });

  it("after a turn failed on a Google limit, rests until the soonest reset of a used bucket", () => {
    expect(
      agyRestingFrom({ quota: quotaAt(0.4, 0.3, FIVE_H_RESET), model: "claude-x", limitHit: true, now: NOW }),
    ).toEqual({ until: Date.parse(FIVE_H_RESET), reason: "5h-limit" });
    // Nothing used that resets: nothing to say when, so no rest.
    expect(agyRestingFrom({ quota: quotaAt(1), model: "claude-x", limitHit: true, now: NOW })).toBeUndefined();
  });

  it("is kept by computer, holds for every agent there, refuses with the reset time, and ends at it", async () => {
    recordAgyQuota({ agentId: "agy", nodeId: "node-1", quota: readOf(answer(0), NOW) });
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1", agentId: "agy", nodeId: "node-1" },
      { now: () => NOW, model: () => "gemini-4-hydrogen" },
    );
    watch.afterFailure(true);
    const computer = { name: "studio-mac", nodeId: "node-1" };
    expect(antigravityRestingRefusal({ agentId: "agy", computer, now: NOW, refused: "start" })).toBe(
      "Antigravity CLI on studio-mac is at its Google limit until 2026-12-03T21:17:23.000Z (weekly-limit), so its session was not started. It can run again after that time.",
    );
    // agy keeps one sign-in per computer: another agent there shares it, and rests with it.
    expect(antigravityRestingRefusal({ agentId: "other", computer, now: NOW, refused: "start" })).toContain(
      "at its Google limit",
    );
    // The same agent on another computer is another sign-in.
    expect(
      antigravityRestingRefusal({
        agentId: "agy",
        computer: { name: "x", nodeId: "node-2" },
        now: NOW,
        refused: "turn",
      }),
    ).toBeUndefined();
    expect(antigravityResting({ agentId: "agy", nodeId: "node-1", now: Date.parse(GEMINI_RESET) })).toBeUndefined();
  });

  it("knows a limit failure by its record, never by its words", () => {
    expect(isAgyLimitFailure({ rpcCode: 429 })).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { status: "RESOURCE_EXHAUSTED" } })).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { error: { code: 429 } } })).toBe(true);
    expect(isAgyLimitFailure(new Error("RESOURCE_EXHAUSTED: quota"))).toBe(false);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { message: "quota exceeded" } })).toBe(false);
    expect(isAgyLimitFailure(undefined)).toBe(false);
  });
});

describe("a session's limits, with no read of its own", () => {
  function watchFor(nodeId: string) {
    let now = NOW;
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1", agentId: "agy", nodeId },
      { now: () => now, model: () => "gemini-4-hydrogen" },
    );
    return {
      watch,
      advance: (ms: number) => (now += ms),
      resting: () => antigravityResting({ agentId: "agy", nodeId, now }),
    };
  }

  it("shows the last stored read, of whatever age", () => {
    const { watch } = watchFor("node-latest");
    expect(watch.latest).toBeUndefined();
    const old = readOf(answer(0.5), NOW - 6 * 60 * 60_000);
    recordAgyQuota({ agentId: "agy", nodeId: "node-latest", quota: old });
    expect(watch.latest?.readAt).toBe(old.readAt);
    expect(watch.latest?.groups).toHaveLength(2);
  });

  it("a turn's Google limit rests the sign-in until the stored read's reset", () => {
    recordAgyQuota({ agentId: "agy", nodeId: "node-stored", quota: readOf(answer(0.5), NOW) });
    const { watch, resting } = watchFor("node-stored");
    watch.afterFailure(false);
    expect(resting()).toBeUndefined();
    watch.afterFailure(true);
    expect(resting()?.until).toBe(Date.parse(GEMINI_RESET));
  });

  it("with no stored read to say when, a turn's limit rests it for the fallback, then lets the next turn try", () => {
    const { watch, advance, resting } = watchFor("node-none");
    watch.afterFailure(true);
    expect(resting()).toEqual({ until: NOW + AGY_LIMIT_REST_FALLBACK_MS, reason: "limit" });
    advance(AGY_LIMIT_REST_FALLBACK_MS);
    expect(resting()).toBeUndefined();
  });

  it("never runs agy's headless mode: the module has no `-p` command and nothing that runs one", () => {
    const source = readFileSync(new URL("./antigravity-quota.ts", import.meta.url), "utf8");
    const runtime = readFileSync(new URL("./runtime.ts", import.meta.url), "utf8");
    for (const text of [source, runtime]) {
      expect(text).not.toMatch(/["']-p["']/u);
      expect(text).not.toMatch(/runComputerCommand|runAgyUsage/u);
    }
  });
});

describe("a failure of the sign-in itself", () => {
  it.each([
    ["Authentication required", "expired"],
    ["Error: not logged in. Run `agy` to sign in.", "expired"],
    ["You are not signed in", "expired"],
    ["Please log in to continue", "expired"],
    ["Your account is not eligible for Antigravity. Verify your account to continue.", "needs-verifying"],
    ["Please verify your Google account", "needs-verifying"],
  ] as const)("reads %j as %s", (text, status) => {
    expect(agySignInFailureOf([text])).toBe(status);
  });

  it.each(["429 RESOURCE_EXHAUSTED", "getaddrinfo ENOTFOUND", "agy: command not found", ""])(
    "reads %j as no failure of the sign-in",
    (text) => {
      expect(agySignInFailureOf([text])).toBeUndefined();
    },
  );

  it("reads a failed prompt's message, stderr tail and JSON-RPC data", () => {
    expect(agySignInFailureOfError(new Error("Antigravity CLI prompt failed: Authentication required"))).toBe(
      "expired",
    );
    expect(agySignInFailureOfError({ message: "failed", stderr: "not authenticated" })).toBe("expired");
    expect(
      agySignInFailureOfError({ message: "failed", rpcData: { error: { message: "not eligible for Antigravity" } } }),
    ).toBe("needs-verifying");
    expect(agySignInFailureOfError({ message: "failed", rpcCode: 429 })).toBeUndefined();
    expect(agySignInFailureOfError(undefined)).toBeUndefined();
  });
});

