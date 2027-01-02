import { readFileSync } from "node:fs";
import type { ProviderHarnessSignInChange } from "player-one/plugin-sdk/provider-sign-in";
import { describe, expect, it } from "vitest";
import {
  AGY_LIMIT_REST_FALLBACK_MS,
  AgyQuotaWatch,
  type AgySignInEvent,
  agyLimitResetMs,
  agyLimitRestsSignIn,
  agyPlanNameOf,
  agyQuotaGroupForModel,
  agyQuotaWindows,
  agySignInFailureOf,
  agySignInFailureOfError,
  isAgyLimitFailure,
  isAgyLimitSaidInReply,
  parseAgyUsageJson,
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

  it("is a limit for the other makers' models too, which leaves the sign-in's Gemini models running", () => {
    const thirdParty = new Error(
      "⚠ Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limits. Resets in 3h20m.",
    );
    expect(isAgyLimitFailure(thirdParty)).toBe(true);
    expect(agyLimitResetMs(thirdParty)).toBe(200 * 60_000);
    expect(agyLimitRestsSignIn(thirdParty)).toBe(false);
    expect(agyLimitRestsSignIn(new Error(REACHED))).toBe(true);
    expect(agyLimitRestsSignIn(new Error("getaddrinfo ENOTFOUND"))).toBe(false);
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

  it("a limit only the turn's text told of carries how long it rests when the quota can't be read", () => {
    const said = new Error(
      "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h54m0s.",
    );
    expect(isAgyLimitSaidInReply(said)).toBe(true);
    expect(isAgyLimitSaidInReply(new Error(`Antigravity CLI prompt failed: ${REACHED}`))).toBe(false);
    const { watch, told } = watched();
    watch.afterFailure(true, agyLimitResetMs(said), isAgyLimitSaidInReply(said));
    expect(told).toEqual([
      {
        kind: "resting",
        rest: {
          until: NOW + (2 * 60 + 54) * 60_000,
          reason: "limit",
          untilIfUnread: NOW + AGY_LIMIT_REST_FALLBACK_MS,
        },
      },
    ]);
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

describe("parseAgyUsageJson (agy 1.5.30+ read-only usage --json)", () => {
  const WSL_SAMPLE = JSON.stringify({
    conversation_id: "",
    status: "SUCCESS",
    duration_seconds: 0,
    num_turns: 0,
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            description: "Models within this group: Gemini 4 Neon, Gemini 4 Carbon, Gemini 4 Hydrogen",
            buckets: [
              {
                id: "gemini-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0.5541871190071106,
                reset_time: "2026-12-20T08:39:45Z",
              },
              {
                id: "gemini-5h",
                name: "Five Hour Limit Remaining",
                window: "5h",
                remaining_fraction: 0.8320414423942566,
                reset_time: "2026-12-15T00:45:16Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  });

  it("parses real agy 1.5.30 usage JSON, sorts 5h before weekly, and handles omitted reset_time", () => {
    const groups = parseAgyUsageJson(WSL_SAMPLE);
    expect(groups).toHaveLength(2);
    expect(groups?.[0]).toMatchObject({
      id: "gemini",
      name: "Gemini Models",
      buckets: [
        {
          id: "gemini-5h",
          window: "5h",
          remainingPercent: 83,
          usedPercent: 17,
          resetAt: Date.parse("2026-12-15T00:45:16Z"),
        },
        {
          id: "gemini-weekly",
          window: "weekly",
          remainingPercent: 55,
          usedPercent: 45,
          resetAt: Date.parse("2026-12-20T08:39:45Z"),
        },
      ],
    });
    expect(groups?.[1]?.buckets[0]).toMatchObject({
      id: "3p-5h",
      remainingPercent: 100,
      usedPercent: 0,
    });
    expect(groups?.[1]?.buckets[0]?.resetAt).toBeUndefined();
  });

  it("returns undefined for older agy output, failed status, non-usage commands, or malformed JSON", () => {
    expect(parseAgyUsageJson("")).toBeUndefined();
    expect(parseAgyUsageJson("unknown command: usage")).toBeUndefined();
    expect(
      parseAgyUsageJson(JSON.stringify({ status: "ERROR", command: { name: "usage", data: { groups: [] } } })),
    ).toBeUndefined();
    expect(
      parseAgyUsageJson(JSON.stringify({ status: "SUCCESS", command: { name: "other", data: { groups: [] } } })),
    ).toBeUndefined();
    expect(
      parseAgyUsageJson(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } })),
    ).toBeUndefined();
  });

  it("maps Gemini and unpinned starts to Gemini Models, and Claude/GPT models to Claude and GPT models", () => {
    const groups = parseAgyUsageJson(WSL_SAMPLE)!;
    expect(agyQuotaGroupForModel(undefined, groups)?.id).toBe("gemini");
    expect(agyQuotaGroupForModel("antigravity/gemini-4-neon[high]", groups)?.id).toBe("gemini");
    expect(agyQuotaGroupForModel("antigravity/claude-opus-5-5", groups)?.id).toBe("claude-gpt");
    expect(agyQuotaGroupForModel("gpt-oss-120b-medium", groups)?.id).toBe("claude-gpt");
  });

  it("formats UsageWindow labels matching ui/src/lib/machineSignIn.ts", () => {
    const groups = parseAgyUsageJson(WSL_SAMPLE)!;
    const windows = agyQuotaWindows(groups, Date.parse("2026-12-14T22:00:00Z"));
    expect(windows.map((w) => [w.label, w.usedPercent, w.accountWide])).toEqual([
      ["Gemini Models · 5h", 17, false],
      ["Gemini Models · Week", 45, false],
      ["Claude and GPT models · 5h", 0, false],
      ["Claude and GPT models · Week", 0, false],
    ]);
  });
});
