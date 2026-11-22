import { describe, expect, it } from "vitest";
import { CLAUDE_HARNESS, CODEX_HARNESS, type HarnessDefinition } from "../../canon/harnesses/index.js";
import { harnessNoticeText, readHarnessFailureNotice, readHarnessUpdateNotice } from "./notices.js";

/**
 * A harness's limits, read where its definition says it puts them (`acp.notices`) and never from its words, so its
 * turn writes each as Arc's own `usage-limit` or `rate-limit` entry. Shared code: the definitions decide.
 */

const claude = CLAUDE_HARNESS.acp.notices;
const usage = (record: Record<string, unknown>) => ({
  sessionUpdate: "usage_update",
  used: 1,
  size: 2,
  _meta: { "_claude/rateLimit": record },
});

describe("a limit in a session update", () => {
  it("is a usage limit reached when rejected, close when warned, with when it lifts in milliseconds", () => {
    expect(
      readHarnessUpdateNotice(usage({ status: "rejected", resetsAt: 1795400000, rateLimitType: "five_hour" }), claude),
    ).toEqual({
      kind: "usage-limit",
      reached: true,
      resetsAt: 1795400000000,
      limit: "five_hour",
    });
    expect(readHarnessUpdateNotice(usage({ status: "allowed_warning", utilization: 0.85 }), claude)).toEqual({
      kind: "usage-limit",
      reached: false,
      utilization: 0.85,
    });
  });

  it("is none while allowed, for any other update, and for a harness whose definition names no record", () => {
    expect(readHarnessUpdateNotice(usage({ status: "allowed" }), claude)).toBeUndefined();
    expect(readHarnessUpdateNotice({ sessionUpdate: "agent_message_chunk", _meta: {} }, claude)).toBeUndefined();
    expect(
      readHarnessUpdateNotice(usage({ status: "rejected" }), (CODEX_HARNESS as HarnessDefinition).acp.notices),
    ).toBeUndefined();
  });
});

describe("a limit in a failed prompt", () => {
  const failure = (data: Record<string, unknown>) => ({ code: -32603, message: "Internal error: …", data });

  it("is the usage limit its record says it reached, with when it lifts, over the failure's kind", () => {
    expect(
      readHarnessFailureNotice(
        failure({ errorKind: "rate_limit", rateLimit: { status: "rejected", resetsAt: 1795400000 } }),
        claude,
      ),
    ).toEqual({ kind: "usage-limit", reached: true, resetsAt: 1795400000000, failure: true });
  });

  it("is a rate limit when only the kind says so, and none for another kind or a harness that names none", () => {
    expect(readHarnessFailureNotice(failure({ errorKind: "rate_limit" }), claude)).toEqual({
      kind: "rate-limit",
      reached: true,
      failure: true,
    });
    // As the connection rejects a failed request: its JSON-RPC data kept as `rpcData`.
    expect(
      readHarnessFailureNotice(Object.assign(new Error("failed"), { rpcData: { errorKind: "rate_limit" } }), claude),
    ).toMatchObject({ kind: "rate-limit" });
    expect(readHarnessFailureNotice(failure({ errorKind: "overloaded" }), claude)).toBeUndefined();
    expect(readHarnessFailureNotice(new Error("rate limited"), claude)).toBeUndefined();
    expect(
      readHarnessFailureNotice(failure({ errorKind: "rate_limit" }), (CODEX_HARNESS as HarnessDefinition).acp.notices),
    ).toBeUndefined();
  });
});

describe("what a limit's entry says", () => {
  it("names the harness, whether it is reached, how much is used and when it lifts", () => {
    expect(
      harnessNoticeText("Claude Code", { kind: "usage-limit", reached: true, resetsAt: Date.UTC(2026, 10, 22, 14) }),
    ).toBe("Claude Code reached its usage limit; it resets at 2026-11-22T14:00:00.000Z.");
    expect(harnessNoticeText("Claude Code", { kind: "usage-limit", reached: false, utilization: 0.9 })).toBe(
      "Claude Code is close to its usage limit (90% used).",
    );
    expect(harnessNoticeText("Claude Code", { kind: "rate-limit", reached: true })).toBe(
      "Claude Code was rate limited: too many requests just now.",
    );
  });
});
