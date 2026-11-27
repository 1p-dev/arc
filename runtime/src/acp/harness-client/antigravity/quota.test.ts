import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { HarnessSignInChange } from "../../../agents/harnesses/types.js";
import {
  AGY_LIMIT_REST_FALLBACK_MS,
  AgyQuotaWatch,
  agyPlanNameOf,
  agySignInFailureOf,
  agySignInFailureOfError,
  isAgyLimitFailure,
} from "./quota.js";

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

describe("a session's view of its sign-in", () => {
  function watched() {
    const told: HarnessSignInChange[] = [];
    const watch = new AgyQuotaWatch(
      { sessionKey: "agent:agy:acp:1" },
      { now: () => NOW, onSignIn: (c) => told.push(c) },
    );
    return { watch, told };
  }

  it("a turn's Google limit rests the account for the fallback, since Google does not say when it resets", () => {
    const { watch, told } = watched();
    watch.afterFailure(false);
    expect(told).toEqual([]);
    watch.afterFailure(true);
    expect(told).toEqual([{ kind: "resting", rest: { until: NOW + AGY_LIMIT_REST_FALLBACK_MS, reason: "limit" } }]);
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

  it("never runs agy's headless mode: the module has no `-p` command and nothing that runs one", () => {
    const source = readFileSync(new URL("./quota.ts", import.meta.url), "utf8");
    const runtime = readFileSync(new URL("../runtime.ts", import.meta.url), "utf8");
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
