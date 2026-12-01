import { readFileSync } from "node:fs";
import type { ProviderHarnessSignInChange } from "player-one/plugin-sdk/provider-sign-in";
import { describe, expect, it } from "vitest";
import {
  AGY_LIMIT_REST_FALLBACK_MS,
  AgyQuotaWatch,
  type AgySignInEvent,
  agyLimitResetMs,
  agyPlanNameOf,
  agySignInFailureOf,
  agySignInFailureOfError,
  isAgyLimitFailure,
} from "./antigravity-quota.js";

/**
 * Antigravity CLI's Google limits (A-1127): Google shares no quota left, so Arc reads none. A turn that fails on
 * Google's limit, by its record or by agy's fixed quota message, rests the sign-in's account; Arc runs no `agy -p`.
 */

const NOW = Date.parse("2026-11-26T22:00:00Z");

describe("a Google limit failure", () => {
  it("is known by its record: JSON-RPC 429, or RESOURCE_EXHAUSTED or 429 in its data", () => {
    expect(isAgyLimitFailure({ rpcCode: 429 })).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { status: "RESOURCE_EXHAUSTED" } })).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { error: { code: 429 } } })).toBe(true);
  });

  it("is known by agy's fixed message: You have exhausted your quota on this model.", () => {
    expect(
      isAgyLimitFailure(new Error("Antigravity CLI prompt failed: You have exhausted your quota on this model.")),
    ).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, message: "You have exhausted your quota on this model." })).toBe(true);
  });

  it.each(["QUOTA_EXHAUSTED", "MODEL_QUOTA_EXHAUSTED", "RESOURCE_EXHAUSTED"])(
    "is known by Google's %s code in its message",
    (code) => {
      expect(isAgyLimitFailure(new Error(`Antigravity CLI prompt failed: ${code}: try again later`))).toBe(true);
    },
  );

  it("is not any other failure, nor a code that only looks like one", () => {
    expect(isAgyLimitFailure(new Error("quota exceeded"))).toBe(false);
    expect(isAgyLimitFailure(new Error("NOT_QUOTA_EXHAUSTED_YET"))).toBe(false);
    expect(isAgyLimitFailure({ rpcCode: -32603, rpcData: { message: "quota exceeded" } })).toBe(false);
    expect(isAgyLimitFailure(new Error("getaddrinfo ENOTFOUND"))).toBe(false);
    expect(isAgyLimitFailure(undefined)).toBe(false);
  });
});

/** Google's refusal for a spent plan quota, as agy reported it on 27 Nov 2026 at 01:47. */
const REACHED = "Individual quota reached for Gemini Models. Resets in 2h54m.";

describe("Google's named reset", () => {
  it("is a limit, by Google's fixed sentence", () => {
    expect(isAgyLimitFailure(new Error(REACHED))).toBe(true);
    expect(isAgyLimitFailure({ rpcCode: -32603, message: REACHED })).toBe(true);
  });

  it("reads Google's 'Resets in' wait in days, hours, minutes and seconds", () => {
    expect(agyLimitResetMs(new Error(REACHED))).toBe((2 * 60 + 54) * 60_000);
    expect(agyLimitResetMs(new Error("Individual quota reached. Resets in 1d 3h."))).toBe((24 + 3) * 3_600_000);
    expect(agyLimitResetMs(new Error("Individual quota reached. Resets in 45m"))).toBe(45 * 60_000);
    expect(agyLimitResetMs(new Error("Individual quota reached. Resets in 30s"))).toBe(30_000);
  });

  it("reads no wait when Google names none or an implausible one, so the fallback holds", () => {
    expect(agyLimitResetMs(new Error("You have exhausted your quota on this model."))).toBeUndefined();
    expect(agyLimitResetMs(new Error("Individual quota reached. Resets in 9d"))).toBeUndefined();
    expect(agyLimitResetMs(undefined)).toBeUndefined();
    expect(agyLimitResetMs({ rpcCode: 429 })).toBeUndefined();
  });
});

describe("a session's view of its sign-in", () => {
  function watched() {
    const told: ProviderHarnessSignInChange[] = [];
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1" },
      { now: () => NOW, onSignIn: (c) => told.push(c) },
    );
    return { watch, told };
  }

  it("a turn's Google limit rests the account until the reset Google names", () => {
    const { watch, told } = watched();
    watch.afterFailure(true, agyLimitResetMs(new Error(REACHED)));
    expect(told).toEqual([{ kind: "resting", rest: { until: NOW + (2 * 60 + 54) * 60_000, reason: "limit" } }]);
  });

  it("a turn's Google limit rests the account for the fallback when Google names no reset", () => {
    const { watch, told } = watched();
    watch.afterFailure(false);
    expect(told).toEqual([]);
    watch.afterFailure(true);
    expect(told).toEqual([{ kind: "resting", rest: { until: NOW + AGY_LIMIT_REST_FALLBACK_MS, reason: "limit" } }]);
  });

  it("a session's failed turns and its good ones tell the account, without holding up the watch", () => {
    const events: AgySignInEvent[] = [];
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1" },
      { now: () => NOW, onSignIn: (event) => void events.push(event) },
    );
    watch.noteSignInFailure(
      Object.assign(new Error("Antigravity CLI prompt failed: Authentication required"), { rpcCode: -32000 }),
    );
    watch.noteSignInFailure({
      message: "failed",
      rpcData: { message: "You are not eligible for Antigravity. Verify your account." },
    });
    watch.noteSignInFailure(new Error("Antigravity CLI prompt failed: 429 RESOURCE_EXHAUSTED"));
    watch.afterSuccess();
    expect(events).toEqual([
      { kind: "failed", status: "expired" },
      { kind: "failed", status: "needs-verifying" },
      { kind: "turn-ok" },
    ]);
  });

  it("a turn that ends well says the sign-in works, and a sign-in failure says which", () => {
    const { watch, told } = watched();
    watch.afterSuccess();
    watch.noteSignInFailure(new Error("Authentication required"));
    watch.noteSignInFailure(new Error("getaddrinfo ENOTFOUND"));
    expect(told).toEqual([{ kind: "turn-ok" }, { kind: "failed", status: "expired" }]);
  });

  it("reads the plan from session/new's tier, and nothing else", () => {
    expect(agyPlanNameOf({ _meta: { antigravity: { tier: { name: " Google AI Ultra " } } } })).toBe("Google AI Ultra");
    expect(agyPlanNameOf({ _meta: { antigravity: { tier: { name: "a\nb" } } } })).toBeUndefined();
    expect(agyPlanNameOf({})).toBeUndefined();
  });

  it("never runs agy's headless mode: the extension has no `-p` command and nothing that runs one", () => {
    const files = ["./antigravity-quota.ts", "./antigravity-sign-in.ts", "./antigravity-setup.ts", "./index.ts"];
    for (const file of files) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(text, file).not.toMatch(/["']-p["']/u);
      expect(text, file).not.toMatch(/runComputerCommand|runAgyUsage/u);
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
