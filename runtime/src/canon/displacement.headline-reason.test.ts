import { describe, expect, it } from "vitest";
import {
  describeTraceReason,
  explainDisplacement,
  formatSelectedModelDisplacementReason,
  type TraceReason,
  type TraceStep,
} from "./displacement.js";

/**
 * The card's HEADLINE reason, over the whole reason vocabulary.
 *
 * Operator, 2026-08-31: a rate-limit failover announced "Selected model context
 * too small" while its own Why-detail said "rate-limited, about 23 days to go".
 * The card's two lines are now read off the SAME trace row, so this table pins
 * both of them per reason and asserts they name the same cause -- and that the
 * headline is context-too-small only when the row is.
 *
 * The last case is the guard that keeps the two surfaces from drifting apart:
 * every member of the union must have a headline of its own, so a reason added
 * to `describeTraceReason` cannot reach a card as the unknown fallback.
 */

const CHOSEN = "openai-codex/gpt-5.6-terra";
const SERVED = "xai/grok-4.6";
const NOW = 1_787_260_000_000;

type Row = { reason: TraceReason; headline: string };

const ROWS: Row[] = [
  { reason: "provider_disabled", headline: "Selected model's provider switched off by you" },
  { reason: "provider_switched_off", headline: "Selected model's provider switched off by you" },
  { reason: "operator_ignored", headline: "Selected model ignored by you" },
  { reason: "model_ignored", headline: "Selected model ignored by you" },
  { reason: "flagged_unavailable", headline: "Selected model not found" },
  { reason: "model_not_found", headline: "Selected model not found" },
  { reason: "not_in_catalog", headline: "Selected model not in the model catalogue" },
  { reason: "unparseable", headline: "Selected model reference invalid" },
  { reason: "provider_not_connected", headline: "Selected model's provider not connected" },
  { reason: "router_name", headline: "Selected model names the router, not one of its accounts" },
  { reason: "not_allowed", headline: "Selected model not allowed for this agent" },
  { reason: "auth", headline: "Selected model signed out on every usable account" },
  { reason: "auth_permanent", headline: "Selected model rejected on every usable account" },
  {
    reason: "session_expired",
    headline: "Selected model's session expired on every usable account",
  },
  { reason: "no_usable_account", headline: "Selected model has no usable account" },
  {
    reason: "model_unavailable_on_account",
    headline: "Selected model is not included in any connected account's plan",
  },
  { reason: "gateway_restarting", headline: "This instance is restarting" },
  { reason: "own_fault", headline: "Arc couldn't finish this message" },
  { reason: "billing", headline: "Selected model has a billing problem on the account" },
  { reason: "rate_limit", headline: "Selected model rate-limited" },
  { reason: "overloaded", headline: "Selected model's provider overloaded" },
  { reason: "timeout", headline: "Selected model timed out" },
  { reason: "format", headline: "Selected model rejected the request" },
  // The one string that was previously printed for ALL of the above.
  { reason: "context_too_small", headline: "Selected model context too small" },
  { reason: "unknown", headline: "Selected model unavailable" },
];

describe("the headline reason: one row, two surfaces, never a stray context-size claim", () => {
  it.each(ROWS.map((row) => [row.reason, row] as const))("%s", (_label, row) => {
    const steps: TraceStep[] = [
      { ref: CHOSEN, outcome: "skipped", reason: row.reason },
      { ref: SERVED, outcome: "served" },
    ];

    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN, now: NOW })).toBe(row.headline);

    // The Why-detail leads with the same row, so the card cannot contradict
    // itself whichever line the reader believes.
    const explained = explainDisplacement({
      selection: "runtime",
      chosenRef: CHOSEN,
      steps,
      now: NOW,
    });
    expect(explained.errors[0]).toMatchObject({ ref: CHOSEN, reason: row.reason, cause: true });

    // Context-too-small is the headline for exactly one reason.
    expect(
      formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN, now: NOW }).startsWith(
        "Selected model context too small",
      ),
    ).toBe(row.reason === "context_too_small");
  });

  it("a clocked reason carries the same countdown into the headline as into the Why", () => {
    const until = NOW + 23 * 24 * 60 * 60 * 1000;
    const steps: TraceStep[] = [
      { ref: CHOSEN, outcome: "skipped", reason: "rate_limit", until },
      { ref: SERVED, outcome: "served" },
    ];
    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN, now: NOW })).toBe(
      "Selected model rate-limited, about 23 days to go",
    );
    expect(explainDisplacement({ selection: "runtime", chosenRef: CHOSEN, steps, now: NOW }).why).toContain(
      `${CHOSEN}: rate-limited, about 23 days to go`,
    );
  });

  it("a measured note rides along, which is how the context-fit card keeps its measurement", () => {
    const note = "context window 400k can't hold this thread (~611k tokens)";
    const steps: TraceStep[] = [
      { ref: CHOSEN, outcome: "skipped", reason: "context_too_small", note },
      { ref: SERVED, outcome: "served" },
    ];
    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN, now: NOW })).toBe(
      `Selected model context too small (${note})`,
    );
  });

  it("no row for the selected model: the honest 'unavailable', never a size claim", () => {
    const steps: TraceStep[] = [
      { ref: "kimi/k3", outcome: "skipped", reason: "not_in_catalog" },
      { ref: SERVED, outcome: "served" },
    ];
    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN, now: NOW })).toBe(
      "Selected model unavailable",
    );
    // CONTROL that the finder works at all: the row it could not find for the
    // chosen model IS found for the model that has one.
    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: "kimi/k3", now: NOW })).toBe(
      "Selected model not in the model catalogue",
    );
  });

  it("the served row is never the headline's source", () => {
    const steps: TraceStep[] = [{ ref: CHOSEN, outcome: "served" }];
    expect(formatSelectedModelDisplacementReason({ steps, chosenRef: CHOSEN, now: NOW })).toBe(
      "Selected model unavailable",
    );
  });

  it("covers the whole vocabulary: every reason the walk can describe has its own headline", () => {
    const covered = new Set<TraceReason>(ROWS.map((row) => row.reason));
    for (const { reason, headline } of ROWS) {
      // Every member is worded on BOTH surfaces. `unknown` is the one reason
      // whose wording IS the fallback on each side, and it is the control that
      // these assertions can fail at all.
      if (reason === "unknown") {
        expect(describeTraceReason(reason)).toBe("failed");
        expect(headline).toBe("Selected model unavailable");
        continue;
      }
      expect(describeTraceReason(reason), reason).not.toBe("failed");
      expect(headline, reason).not.toBe("Selected model unavailable");
    }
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
      "session_expired",
      "no_usable_account",
      "gateway_restarting",
      "billing",
      "rate_limit",
      "overloaded",
      "timeout",
      "format",
      "model_not_found",
      "context_too_small",
      "unknown",
    ] as const) {
      expect(covered.has(reason), reason).toBe(true);
    }
  });
});
