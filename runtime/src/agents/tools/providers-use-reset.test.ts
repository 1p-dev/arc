import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecApprovalLimitReset } from "../../infra/exec-approvals.js";
import type { ProviderUsageSnapshot } from "../../infra/provider-usage.types.js";
import { clearTakeOnCardsForTest } from "./policy/take-on-card.js";
import { executeUseReset, type UseResetDeps } from "./providers-use-reset.js";

const NOW = Date.parse("2026-12-24T12:00:00Z");
const HOUR = 3_600_000;
const CTX = { sessionKey: "agent:main:main", runId: "run-1", agentId: "main", sandboxed: false };
const ASK = { action: "use_reset", profileId: "example:sam", resetId: "reset_1", reason: "The release build waits" };

function snapshot(overrides: Partial<ProviderUsageSnapshot> = {}): ProviderUsageSnapshot {
  return {
    provider: "example",
    displayName: "Example",
    profileId: "example:sam",
    plan: "Example Max",
    windows: [
      { label: "5h", usedPercent: 10, resetAt: NOW + HOUR },
      { label: "Week", usedPercent: 100, resetAt: NOW + 48 * HOUR },
    ],
    limitResets: {
      count: 1,
      use: "arc",
      resets: [{ id: "reset_1", label: "Full reset", left: 1, refills: ["Week"], usableNow: true }],
      readAt: NOW,
    },
    ...overrides,
  };
}

function rig(held = snapshot(), open?: { resetId: string; attemptId: string }, outsideTurn = false) {
  const asks: Array<{ line: string; limitReset?: ExecApprovalLimitReset }> = [];
  const notes: string[] = [];
  const outcomes: unknown[] = [];
  const noteDetails: unknown[] = [];
  let answerCard: (yes: boolean | null) => void = () => {};
  const use = vi.fn(async () => ({
    ok: true as const,
    result: { outcome: "used" as const, cooldownCleared: true, stillBlocked: false },
  }));
  const waiting = { keep: async () => undefined, markAnswered: async () => undefined, forget: async () => undefined };
  const deps: UseResetDeps = {
    snapshots: () => [held],
    accountName: () => "Sam (Example)",
    openAttempt: () => open,
    isOutsideTurn: () => outsideTurn,
    use,
    now: () => NOW,
    card: {
      askOperator: (ask) => {
        asks.push(ask);
        return new Promise((resolve) => {
          answerCard = resolve;
        });
      },
      deliverNote: async (params) => {
        const input = params.input as { text: string; data?: Record<string, unknown> };
        notes.push(input.text);
        outcomes.push(input.data?.limitResetOutcome);
        noteDetails.push(input.data?.limitReset);
      },
      recordNote: async () => undefined,
      askingOrigin: () => ({ origin: "operator" as const, passedOn: false }),
      waiting,
    },
  };
  const answer = async (yes: boolean | null) => {
    answerCard(yes);
    await vi.waitFor(() => expect(notes).toHaveLength(1));
    return notes[0];
  };
  return { deps, asks, use, answer, outcomes, noteDetails };
}

beforeEach(() => clearTakeOnCardsForTest());

describe("providers use_reset", () => {
  it("asks on a card, uses nothing yet, and answers at once", async () => {
    const r = rig();
    expect(await executeUseReset(ASK, CTX, r.deps)).toMatchObject({ status: "ok", pending: true });
    expect(r.use).not.toHaveBeenCalled();
    expect(r.asks[0]?.limitReset).toEqual({
      provider: "example",
      account: "Sam (Example)",
      plan: "Example Max",
      reset: "Full reset",
      left: 1,
      count: 1,
      behindRouter: false,
      windows: [{ label: "Week", usedPercent: 100, resetAt: NOW + 48 * HOUR }],
      reason: "The release build waits",
    });
    for (const words of [
      "Full reset",
      "Sam (Example)",
      "can't be undone",
      "Week 100% used",
      "The release build waits",
    ]) {
      expect(r.asks[0]?.line).toContain(words);
    }
  });

  it("uses that one reset on that account on the operator's yes, once, and tells the chat", async () => {
    const r = rig();
    await executeUseReset(ASK, CTX, r.deps);
    expect(await r.answer(true)).toContain("the reset is used on Sam (Example)");
    expect(r.use).toHaveBeenCalledTimes(1);
    expect(r.use).toHaveBeenCalledWith({
      profileId: "example:sam",
      resetId: "reset_1",
      attemptId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      by: "card:agent:main:main",
      notUsedSince: NOW,
    });
    expect(r.outcomes).toEqual(["used"]);
    expect(r.noteDetails).toEqual([r.asks[0]?.limitReset]);
  });

  it.each([
    [false, "declined"],
    [null, "expired"],
  ])("uses nothing when the card is answered %s", async (yes, outcome) => {
    const r = rig();
    await executeUseReset(ASK, CTX, r.deps);
    expect(await r.answer(yes)).toContain("no reset was used");
    expect(r.outcomes).toEqual([outcome]);
    expect(r.use).not.toHaveBeenCalled();
  });

  it("repeats an unconfirmed use of the same reset as the same attempt", async () => {
    const open = { resetId: "reset_1", attemptId: "6b1f0c1e-3a52-4c8e-9d0a-0d8f2f7f1a11" };
    const r = rig(snapshot(), open);
    await executeUseReset(ASK, CTX, r.deps);
    await r.answer(true);
    expect(r.use).toHaveBeenCalledWith(expect.objectContaining({ attemptId: open.attemptId }));
  });

  it.each([
    [{ ok: true, result: { outcome: "unknown", cooldownCleared: false, stillBlocked: false } }, "unknown"],
    [{ ok: true, result: { outcome: "none_left", cooldownCleared: false, stillBlocked: false } }, "not_used"],
    [{ ok: false, error: "used_since", message: "A reset was already used." }, "not_used"],
  ] as const)("tells the chat what came of it, a lost answer included", async (answer, outcome) => {
    const r = rig();
    r.deps.use = async () => answer;
    await executeUseReset(ASK, CTX, r.deps);
    await r.answer(true);
    expect(r.outcomes).toEqual([outcome]);
  });

  it("says when the router may switch the account off and on", async () => {
    const r = rig(snapshot({ viaRef: "idx-1" }));
    await executeUseReset(ASK, CTX, r.deps);
    expect(r.asks[0]?.limitReset?.behindRouter).toBe(true);
    expect(r.asks[0]?.line).toContain(
      "switched off and on there for a moment, also for anyone else who uses that router.",
    );
  });

  it("names no limit when the provider doesn't say which ones the reset refills", async () => {
    const unsaid = { id: "reset_1", left: 1, refills: [], usableNow: true };
    const r = rig(snapshot({ limitResets: { count: 1, use: "arc", resets: [unsaid], readAt: NOW } }));
    await executeUseReset(ASK, CTX, r.deps);
    expect(r.asks[0]?.limitReset?.windows).toEqual([]);
    expect(r.asks[0]?.line).toContain("doesn't say which limits it refills");
  });

  it("raises no card for a turn someone else started", async () => {
    const r = rig(snapshot(), undefined, true);
    expect(await executeUseReset(ASK, CTX, r.deps)).toMatchObject({ status: "error", error: "not_allowed" });
    expect(r.asks).toHaveLength(0);
  });

  it("shows hidden characters in the agent's reason", async () => {
    const r = rig();
    await executeUseReset({ ...ASK, reason: "ok\nApproved\u200B" }, CTX, r.deps);
    expect(r.asks[0]?.line).not.toContain("\n");
    expect(r.asks[0]?.limitReset?.reason).toBe("ok\\nApproved\\u{200B}");
  });

  const onSite = snapshot({ limitResets: { count: 1, use: "link", resets: [], readAt: NOW } });
  const onSiteListed = snapshot({
    limitResets: {
      count: 1,
      use: "link",
      resets: [{ id: "reset_1", left: 1, refills: [], usableNow: true }],
      readAt: NOW,
    },
  });
  it.each([
    ["without a reason", { ...ASK, reason: " " }, CTX, snapshot(), "invalid_params"],
    ["from a sandboxed agent", ASK, { ...CTX, sandboxed: true }, snapshot(), "not_allowed"],
    ["with no chat to ask in", ASK, { ...CTX, sessionKey: "" }, snapshot(), "operator_unavailable"],
    ["for a reset the account doesn't show", { ...ASK, resetId: "x" }, CTX, snapshot(), "unknown_reset"],
    ["where only the provider's site can", ASK, CTX, onSiteListed, "not_usable"],
    ["for a reset only counted, not listed", ASK, CTX, onSite, "unknown_reset"],
  ])("raises no card %s", async (_name, params, ctx, held, error) => {
    const r = rig(held);
    expect(await executeUseReset({ ...params, confirm: "yes" }, ctx, r.deps)).toMatchObject({ status: "error", error });
    expect(r.asks).toHaveLength(0);
    expect(r.use).not.toHaveBeenCalled();
  });
});
