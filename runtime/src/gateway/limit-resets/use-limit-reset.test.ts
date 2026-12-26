import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { ProviderLimitResetOutcome, ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { LIMIT_RESET_RETRY_MS, type LimitResetAttemptRecord, type LimitResetClaim } from "./attempts.js";
import { useLimitReset, type UseLimitResetDeps } from "./use-limit-reset.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const FIRST = "6b1f0c1e-3a52-4c8e-9d0a-0d8f2f7f1a11";
const SECOND = "7c2f0c1e-3a52-4c8e-9d0a-0d8f2f7f1a22";
const request = { profileId: "example:sam", resetId: "r1", attemptId: FIRST, by: "operator" };

function snapshot(usedPercent: number, overrides: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot {
  return {
    provider: "example",
    displayName: "Example",
    profileId: "example:sam",
    windows: [{ label: "Week", usedPercent, resetAt: NOW + 3_600_000 }],
    limitResets: {
      count: 1,
      use: "arc",
      resets: [{ id: "r1", left: 1, refills: ["Week"], usableNow: true }],
      readAt: NOW - 1,
    },
    ...overrides,
  };
}

/** The flow with a stand-in for the provider, its answers in turn, and what the account reads after each. */
function rig(options: {
  answers?: Array<ProviderLimitResetOutcome | Error>;
  held?: ProviderUsageSnapshot | undefined;
  after?: Array<ProviderUsageSnapshot | undefined>;
  claim?: LimitResetClaim;
}) {
  const order: string[] = [];
  const answers = [...(options.answers ?? ["used"])];
  const after = [...(options.after ?? [snapshot(0)])];
  const later: Array<() => Promise<void>> = [];
  const send = vi.fn(async (attempt: LimitResetAttemptRecord) => {
    order.push(`send ${attempt.attemptId}`);
    const answer = answers.shift() ?? "unknown";
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  });
  const deps = {
    heldSnapshot: vi.fn(() => ("held" in options ? options.held : snapshot(100))),
    resolveTarget: vi.fn<UseLimitResetDeps["resolveTarget"]>(async () => ({ accountKey: "example/1", send })),
    claim: vi.fn<UseLimitResetDeps["claim"]>(async (attempt) => {
      order.push("claim");
      return options.claim ?? { ok: true, attempt, repeat: false, alreadyUsed: false };
    }),
    settle: vi.fn<UseLimitResetDeps["settle"]>(async (_attempt, usedAt) => {
      order.push(usedAt === undefined ? "forget" : "settle");
    }),
    reread: vi.fn(async () => {
      order.push("reread");
      return after.length > 1 ? after.shift() : after[0];
    }),
    liftPause: vi.fn<UseLimitResetDeps["liftPause"]>(async () => {
      order.push("lift");
      return true;
    }),
    later: vi.fn((work: () => Promise<void>) => {
      later.push(work);
    }),
    now: () => NOW,
  } satisfies UseLimitResetDeps;
  return { deps, order, send, later };
}

describe("useLimitReset", () => {
  it("claims the account, uses the reset, records it, reads the usage again and lifts the pause", async () => {
    const r = rig({});
    const answer = await useLimitReset(request, r.deps);
    expect(r.order).toEqual(["claim", `send ${FIRST}`, "settle", "reread", "lift"]);
    expect(r.deps.claim.mock.calls[0]?.[0]).toMatchObject({ accountKey: "example/1", attemptId: FIRST, left: 1 });
    expect(answer).toMatchObject({ ok: true, result: { outcome: "used", cooldownCleared: true, stillBlocked: false } });
  });

  it.each([
    ["unconfirmed_attempt", "unconfirmed_attempt"],
    ["too_late", "too_late"],
    ["reading_too_old", "not_available"],
    ["used_since", "used_since"],
    ["not_listed", "not_available"],
  ] as const)("sends nothing when the claim is refused: %s", async (error, code) => {
    const r = rig({ claim: { ok: false, error } });
    expect(await useLimitReset({ ...request, notUsedSince: NOW - 5 }, r.deps)).toMatchObject({
      ok: false,
      error: code,
    });
    expect(r.deps.claim.mock.calls[0]?.[1]).toMatchObject({ notUsedSince: NOW - 5 });
    expect(r.send).not.toHaveBeenCalled();
  });

  it("sends nothing when the attempt can't be saved, or the account can't be reached", async () => {
    const unsaved = rig({});
    unsaved.deps.claim.mockRejectedValueOnce(new Error("disk full"));
    expect(await useLimitReset(request, unsaved.deps)).toMatchObject({ ok: false, error: "not_saved" });
    expect(unsaved.send).not.toHaveBeenCalled();
    const unreachable = rig({});
    unreachable.deps.resolveTarget.mockResolvedValueOnce(undefined);
    expect(await useLimitReset(request, unreachable.deps)).toMatchObject({ ok: false, error: "not_available" });
    expect(unreachable.deps.claim).not.toHaveBeenCalled();
  });

  it.each([
    ["the account shows no resets", snapshot(100, { limitResets: undefined })],
    [
      "only the provider's site can use them",
      snapshot(100, { limitResets: { count: 1, use: "link", resets: [], readAt: NOW } }),
    ],
  ])("claims it as not usable when %s", async (_name, held) => {
    const r = rig({ held });
    await useLimitReset(request, r.deps);
    expect(r.deps.claim.mock.calls[0]?.[1]).toMatchObject({ isUsable: false });
  });

  it("leaves a lost answer open, and says until when it may be repeated", async () => {
    const r = rig({ answers: [new Error("socket hang up")], after: [snapshot(100)] });
    expect(await useLimitReset(request, r.deps)).toMatchObject({
      ok: true,
      result: { outcome: "unknown", cooldownCleared: false, retryUntil: NOW + LIMIT_RESET_RETRY_MS },
    });
    expect(r.deps.settle).not.toHaveBeenCalled();
  });

  const attempt: LimitResetAttemptRecord = {
    provider: "example",
    profileId: "example:sam",
    resetId: "r1",
    attemptId: FIRST,
    at: NOW - 1000,
    left: 1,
  };

  it.each(["nothing_to_reset", "none_left", "not_usable"] as const)(
    "still says unknown when a repeat is answered %s, which says nothing about the first try",
    async (answer) => {
      const r = rig({ answers: [answer], claim: { ok: true, attempt, repeat: true, alreadyUsed: false } });
      expect(await useLimitReset(request, r.deps)).toMatchObject({ ok: true, result: { outcome: "unknown" } });
      expect(r.deps.settle).not.toHaveBeenCalled();
    },
  );

  it("asks nobody again for an attempt already known to have used one", async () => {
    const r = rig({ claim: { ok: true, attempt, repeat: true, alreadyUsed: true } });
    expect(await useLimitReset(request, r.deps)).toMatchObject({ ok: true, result: { outcome: "already_used" } });
    expect(r.send).not.toHaveBeenCalled();
  });

  it("uses one reset when it is pressed twice at once, and none of another meanwhile", async () => {
    const r = rig({});
    const [first, twice, other] = await Promise.all([
      useLimitReset(request, r.deps),
      useLimitReset(request, r.deps),
      useLimitReset({ ...request, attemptId: SECOND }, r.deps),
    ]);
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(twice).toBe(first);
    expect(other).toMatchObject({ ok: false, error: "busy" });
  });

  it.each([
    ["a limit still reads full", snapshot(100), true],
    ["the usage can't be read", undefined, false],
    ["only an old reading is left", snapshot(0, { stale: true }), false],
  ])("keeps the pause while %s, and looks again a minute later", async (_name, reading, stillBlocked) => {
    const r = rig({ after: [reading, snapshot(0)] });
    expect(await useLimitReset(request, r.deps)).toMatchObject({
      ok: true,
      result: { outcome: "used", cooldownCleared: false, stillBlocked },
    });
    expect(r.deps.liftPause).not.toHaveBeenCalled();
    await r.later[0]?.();
    expect(r.deps.liftPause).toHaveBeenCalledTimes(1);
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(r.later).toHaveLength(1);
  });

  it("lifts pauses on single models only when a model's full limit was refilled", async () => {
    const withModel = (usedPercent: number) =>
      snapshot(0, { windows: [{ label: "Model", usedPercent, accountWide: false }] });
    const refilled = rig({ held: withModel(100), after: [withModel(0)] });
    await useLimitReset(request, refilled.deps);
    expect(refilled.deps.liftPause).toHaveBeenCalledWith("example:sam", true);
    const other = rig({ held: snapshot(100), after: [withModel(100)] });
    await useLimitReset(request, other.deps);
    expect(other.deps.liftPause).toHaveBeenCalledWith("example:sam", false);
  });

  it.each(["nothing_to_reset", "none_left", "not_usable"] as const)("lifts no pause on %s", async (outcome) => {
    const r = rig({ answers: [outcome] });
    expect(await useLimitReset(request, r.deps)).toMatchObject({
      ok: true,
      result: { outcome, cooldownCleared: false },
    });
    expect(r.deps.liftPause).not.toHaveBeenCalled();
    expect(r.order).toContain("forget");
  });
});

describe("who may use a limit reset", () => {
  it("is only the operator's method and the agents' card", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const callers = fs
      .readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
      .filter((file) => /limit-resets\/use-limit-reset/u.test(fs.readFileSync(path.join(root, file), "utf8")))
      .map((file) => file.split(path.sep).join("/"))
      .toSorted();
    expect(callers).toEqual(["agents/tools/providers-use-reset.ts", "gateway/server-methods/providers-limit-reset.ts"]);
  });
});
