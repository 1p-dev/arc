import { describe, expect, it } from "vitest";
import {
  type DisplacementReason,
  explainDisplacement,
  explainTerminalWalk,
  type TraceReason,
  type TraceStep,
} from "./displacement.js";

/**
 * The sweep the operator asked for on 2026-08-21, pinned as a table over EVERY reason that can displace a model:
 * the visible line is "Fallen back to <served>.", the WHY names the model
 * that actually failed with its reason in plain words BEFORE any incidental
 * skip, the TO WHAT is the chain in walk order ending in the served model,
 * and the remedy follows the real failure, never the incidental skip.
 *
 * The live bug (chat eecaa2c6, 0.3.166): the pinned gpt-5.6-luna was deferred
 * on context fit without a trace row, so `why` was composed from the only row
 * present -- an incidental "kimi/k3 not in the catalogue" compile skip -- and
 * prescribed "fix the routing entry". Every row below includes that incidental
 * skip, and the last case is the bug shape itself: the failed model absent
 * from the trace.
 */

const SERVED = "anthropic/claude-opus-5";
const CHOSEN = "openai-codex/gpt-5.6-luna";
const INCIDENTAL: TraceStep = { ref: "kimi/k3", outcome: "skipped", reason: "not_in_catalog" };
const NOW = 1_787_260_000_000;

type Row = {
  reason: TraceReason;
  outcome: "skipped" | "failed";
  note?: string;
  until?: number;
  phrase: string;
  remedy: string;
};

const ROWS: Row[] = [
  {
    reason: "context_too_small",
    outcome: "skipped",
    note: "context window 400k can't hold this thread (~620k tokens)",
    phrase: "too large for its context window (compaction) — context window 400k can't hold this thread (~620k tokens)",
    remedy: "compact the conversation or start a new chat",
  },
  {
    reason: "overloaded",
    outcome: "failed",
    phrase: "provider overloaded",
    remedy: "wait for it to recover",
  },
  {
    reason: "rate_limit",
    outcome: "failed",
    until: NOW + 10 * 60_000,
    phrase: "rate-limited, about 10 minutes to go",
    remedy: "wait for it to recover",
  },
  {
    reason: "billing",
    outcome: "failed",
    phrase: "billing problem on the account",
    remedy: "check the account's billing with the provider",
  },
  {
    reason: "auth",
    outcome: "failed",
    phrase: "signed out on every usable account, needs reconnecting",
    remedy: "reconnect the account under Admin → Accounts & Pools",
  },
  {
    reason: "auth_permanent",
    outcome: "failed",
    phrase: "every usable account was rejected, needs reconnecting",
    remedy: "reconnect the account under Admin → Accounts & Pools",
  },
  {
    reason: "session_expired",
    outcome: "failed",
    phrase: "session expired on every usable account, needs signing in again",
    remedy: "reconnect the account under Admin → Accounts & Pools",
  },
  { reason: "timeout", outcome: "failed", phrase: "timed out", remedy: "wait for it to recover" },
  {
    reason: "format",
    outcome: "failed",
    phrase: "request rejected by the provider",
    remedy: "pick another model",
  },
  {
    reason: "model_not_found",
    outcome: "failed",
    phrase: "model not found",
    remedy: "fix or replace the routing entry",
  },
  {
    // Operator's mai card (2026-08-21): pinned kimi-k3, every moonshot account
    // switched off -> the walk's failure must say so, not "failed (unknown)".
    reason: "no_usable_account",
    outcome: "failed",
    phrase: "no usable account (switched off or cooling down)",
    remedy: "re-enable or reconnect an account under Admin → Accounts & Pools",
  },
  { reason: "unknown", outcome: "failed", phrase: "failed", remedy: "pick another model" },
  // Compile-time and admission reasons (the model never dispatched).
  {
    reason: "provider_disabled",
    outcome: "skipped",
    phrase: "provider switched off by you",
    remedy: "re-enable the provider under Admin → Accounts & Pools",
  },
  {
    reason: "provider_switched_off",
    outcome: "skipped",
    phrase: "provider switched off by you",
    remedy: "re-enable the provider under Admin → Accounts & Pools",
  },
  {
    reason: "operator_ignored",
    outcome: "skipped",
    phrase: "ignored by you",
    remedy: "unignore the model from its info panel",
  },
  {
    reason: "model_ignored",
    outcome: "skipped",
    phrase: "ignored by you",
    remedy: "unignore the model from its info panel",
  },
  {
    reason: "flagged_unavailable",
    outcome: "skipped",
    phrase: "model not found",
    remedy: "fix or replace the routing entry",
  },
  {
    reason: "not_in_catalog",
    outcome: "skipped",
    phrase: "not in the model catalogue",
    remedy: "fix or replace the routing entry",
  },
  {
    reason: "unparseable",
    outcome: "skipped",
    phrase: "invalid model reference",
    remedy: "fix or replace the routing entry",
  },
  {
    reason: "provider_not_connected",
    outcome: "skipped",
    phrase: "provider not connected",
    remedy: "connect the provider under Admin → Accounts & Pools",
  },
  {
    reason: "not_allowed",
    outcome: "skipped",
    phrase: "not allowed for this agent",
    remedy: "pick a model this agent is allowed to use",
  },
];

describe("every displacement reason: Fallen back to <served>, WHY names the failed model first, TO is the chain, remedy from the real failure", () => {
  it.each(ROWS.map((row) => [row.reason, row] as const))("%s", (_label, row) => {
    const chosen: TraceStep = {
      ref: CHOSEN,
      outcome: row.outcome,
      reason: row.reason,
      ...(row.note ? { note: row.note } : {}),
      ...(row.until ? { until: row.until } : {}),
    };
    // Walk order puts the incidental skip FIRST, the way a compile drop of a
    // fallback entry precedes the runtime failure of the requested model.
    const steps: TraceStep[] = [INCIDENTAL, chosen, { ref: SERVED, outcome: "served" }];
    const explained = explainDisplacement({
      selection: "runtime",
      chosenRef: CHOSEN,
      steps,
      now: NOW,
    });

    // The visible line is just the served model.
    expect(explained.headline).toBe("Fallen back to anthropic/claude-opus-5.");
    // WHY: the model that actually failed leads, with its reason in plain words;
    // the incidental skip follows, marked as not a cause.
    expect(explained.errors[0]).toMatchObject({
      ref: CHOSEN,
      reason: row.reason,
      text: `${CHOSEN}: ${row.phrase}`,
      cause: true,
    });
    expect(explained.errors[1]).toMatchObject({ ref: "kimi/k3", cause: false });
    expect(explained.why).toContain(`Why: ${CHOSEN}: ${row.phrase}; kimi/k3: not in the model catalogue.`);
    // TO WHAT: the chain in walk order, ending in the served model.
    expect(explained.chain).toBe(`kimi/k3 → ${CHOSEN} → ${SERVED} (serving)`);
    expect(explained.why).toContain(`To: kimi/k3 → ${CHOSEN} → ${SERVED} (serving).`);
    // The remedy follows the REAL failure, never the incidental catalogue skip --
    // and it is its own complete sentence (its own wire field), never something
    // a renderer has to split out of the prose.
    expect(explained.remedy).toContain(row.remedy);
    expect(explained.remedy).toMatch(/^What you can do: .*\.$/);
    expect(explained.why.endsWith(explained.remedy)).toBe(true);
    if (
      row.reason !== "not_in_catalog" &&
      row.reason !== "flagged_unavailable" &&
      row.reason !== "model_not_found" &&
      row.reason !== "unparseable"
    ) {
      expect(explained.remedy).not.toContain("fix or replace the routing entry");
    }
    // The generic sentence the bug produced must never be the whole answer.
    expect(explained.why).not.toBe(`To: ${SERVED} (serving). What you can do: pick another model.`);
  });

  it("the bug shape: the failed model left NO trace row -- it is still named, and the incidental skip never becomes the cause", () => {
    const explained = explainDisplacement({
      selection: "runtime",
      chosenRef: CHOSEN,
      steps: [INCIDENTAL, { ref: SERVED, outcome: "served" }],
      now: NOW,
    });
    expect(explained.errors[0]).toEqual({
      ref: CHOSEN,
      text: `${CHOSEN}: could not serve (no reason recorded)`,
      cause: true,
    });
    expect(explained.errors[1]).toMatchObject({ ref: "kimi/k3", cause: false });
    expect(explained.why).toContain(
      `Why: ${CHOSEN}: could not serve (no reason recorded); kimi/k3: not in the model catalogue.`,
    );
    // No real failure reason known -> no reason-specific remedy, only the universal one.
    expect(explained.remedy).toBe("What you can do: pick another model.");
  });

  it("several real failures combine, in walk order, before the incidentals", () => {
    const explained = explainDisplacement({
      selection: "runtime",
      chosenRef: CHOSEN,
      steps: [
        INCIDENTAL,
        { ref: CHOSEN, outcome: "failed", reason: "overloaded" },
        { ref: "xai/grok-4.6", outcome: "failed", reason: "auth" },
        { ref: SERVED, outcome: "served" },
      ],
      now: NOW,
    });
    expect(explained.errors.map((error) => error.ref)).toEqual([CHOSEN, "xai/grok-4.6", "kimi/k3"]);
    expect(explained.why).toContain(
      `Why: ${CHOSEN}: provider overloaded; xai/grok-4.6: signed out on every usable account, needs reconnecting; kimi/k3: not in the model catalogue.`,
    );
    expect(explained.remedy).toBe(
      "What you can do: wait for it to recover, or reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
  });

  it("the pinned cases keep their lead and their stays/cleared sentence around the same WHY / TO", () => {
    const kept = explainDisplacement({
      selection: "pinned",
      chosenRef: "openai/gpt-4.1-mini",
      steps: [
        { ref: "openai/gpt-4.1-mini", outcome: "skipped", reason: "provider_switched_off" },
        { ref: "anthropic/claude-opus-4-5", outcome: "served" },
      ],
    });
    expect(kept.why).toBe(
      "You pinned openai/gpt-4.1-mini. Why: openai/gpt-4.1-mini: provider switched off by you. To: openai/gpt-4.1-mini → anthropic/claude-opus-4-5 (serving). The chat stays pinned to openai/gpt-4.1-mini; it serves again as soon as that changes. What you can do: re-enable the provider under Admin → Accounts & Pools, or pick another model.",
    );
    const cleared = explainDisplacement({
      selection: "pinned",
      chosenRef: "anthropic/claude-retired",
      pinKept: false,
      steps: [
        { ref: "anthropic/claude-retired", outcome: "skipped", reason: "not_in_catalog" },
        { ref: "openai/gpt-4.1-mini", outcome: "served" },
      ],
    });
    expect(cleared.why).toContain(
      "The pin to anthropic/claude-retired has been cleared; the chat now follows the default.",
    );
  });

  it("the terminal walk: same WHY / TO with a '(none served)' chain, the no-fallback remedy first when none is configured", () => {
    const explained = explainTerminalWalk({
      chosenRef: "openai-codex/gpt-5.6-terra",
      fallbackConfigured: false,
      steps: [
        { ref: "openai-codex/gpt-5.6-terra", outcome: "failed", reason: "auth" },
        { ref: "openai-codex/gpt-5.5", outcome: "skipped", reason: "auth" },
      ],
    });
    expect(explained.headline).toBe("No model could serve this turn.");
    expect(explained.chain).toBe("openai-codex/gpt-5.6-terra → openai-codex/gpt-5.5 (none served)");
    expect(explained.why).toBe(
      "No model could serve this turn. Why: openai-codex/gpt-5.6-terra: signed out on every usable account, needs reconnecting; openai-codex/gpt-5.5: signed out on every usable account, needs reconnecting. To: openai-codex/gpt-5.6-terra → openai-codex/gpt-5.5 (none served). No fallback is configured under Routes, so the chat stopped there. What you can do: add a fallback under Routes so the chat can continue on another model, or reconnect the account under Admin → Accounts & Pools, or pick another model.",
    );
  });

  it("covers the whole vocabulary", () => {
    const covered = new Set<DisplacementReason | TraceReason>(ROWS.map((row) => row.reason));
    for (const reason of [
      "operator_ignored",
      "model_ignored",
      "provider_disabled",
      "provider_switched_off",
      "flagged_unavailable",
      "not_in_catalog",
      "unparseable",
      "provider_not_connected",
      "not_allowed",
      "auth",
      "auth_permanent",
      "format",
      "rate_limit",
      "overloaded",
      "billing",
      "timeout",
      "model_not_found",
      "session_expired",
      "context_too_small",
      "unknown",
    ] as const) {
      expect(covered.has(reason), reason).toBe(true);
    }
  });
});
