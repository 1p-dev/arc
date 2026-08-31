/** @vitest-environment jsdom */

/**
 * The routing-notice card's two lines must name the SAME cause.
 *
 * Operator, 2026-08-31, verbatim: "I always see 'model context too small' as
 * the error, but it's really just a failover." The card's headline read
 * "Fallen back to Grok 4.6 — Selected model context too small" while its own
 * Why-detail said "openai-codex/gpt-5.6-terra: rate-limited, about 23 days to
 * go" and the chain showed terra skipped and grok serving.
 *
 * The wrong string was composed gateway-side (model-fallback.ts hard-coded a
 * context-size reason for every never-dispatched displacement); the UI renders
 * `data.reason` verbatim and composes nothing. That is exactly why this file
 * exists: the fix has to be visible on the surface the operator was looking at,
 * and the render must stay a pass-through rather than growing a second opinion.
 *
 * PAYLOAD is the live one, read off mai (agent main, session 073803f1, runId
 * 297f57f3), with only `reason` carrying the fixed value.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ models: [] as unknown[] }));

vi.mock("@/monitors/hooks", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/monitors/hooks")>()),
  useConnectedModels: () => ({ models: mocks.models, providers: [] }),
  useAgentList: () => [],
}));

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

const CATALOGUE = [
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", provider: "openai-codex", contextWindow: 200000 },
  { id: "grok-4.6", name: "Grok 4.6", provider: "xai", contextWindow: 128000 },
];

/** mai, 2026-08-31, verbatim -- `reason` as the fixed gateway now writes it. */
const RATE_LIMIT_PAYLOAD = {
  fromProvider: "openai-codex",
  fromModel: "gpt-5.6-terra",
  toProvider: "xai",
  toModel: "grok-4.6",
  reason: "Selected model rate-limited, about 23 days to go",
  trace: [
    {
      ref: "openai-codex/gpt-5.6-terra",
      outcome: "skipped",
      reason: "rate_limit",
      until: 1790226009000,
    },
    { ref: "xai/grok-4.6", outcome: "served" },
  ],
  errors: [
    {
      ref: "openai-codex/gpt-5.6-terra",
      reason: "rate_limit",
      text: "openai-codex/gpt-5.6-terra: rate-limited, about 23 days to go",
      cause: true,
    },
  ],
  why: "Why: openai-codex/gpt-5.6-terra: rate-limited, about 23 days to go. To: openai-codex/gpt-5.6-terra → xai/grok-4.6 (serving). What you can do: wait for it to recover, or pick another model.",
  remedy: "What you can do: wait for it to recover, or pick another model.",
  runId: "297f57f3-aab3-419b-9da6-d253b22891ea",
  attempt: 1,
};

function card(data: Record<string, unknown>) {
  return (
    <SystemNoticeCard
      system={{ type: "model-fallback", severity: "warn", data }}
      text={`Fallen back to ${data.toProvider}/${data.toModel}.`}
    />
  );
}

beforeEach(() => {
  mocks.models = CATALOGUE;
});
afterEach(cleanup);

describe("the routing notice's headline and its Why-detail name one cause", () => {
  it("a rate-limit failover reads as a rate limit on the face, not as a context-size problem", () => {
    render(card(RATE_LIMIT_PAYLOAD));

    expect(screen.getByText("Fallen back to Grok 4.6")).toBeInTheDocument();
    expect(
      screen.getByText("Selected model rate-limited, about 23 days to go"),
    ).toBeInTheDocument();
    // The sentence the operator kept reading, on a turn that had no size problem.
    expect(screen.queryByText(/context too small/i)).not.toBeInTheDocument();
  });

  it("the Why-detail behind the disclosure agrees with the face", () => {
    render(card(RATE_LIMIT_PAYLOAD));
    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));

    expect(
      screen.getByText(/openai-codex\/gpt-5\.6-terra: rate-limited, about 23 days to go/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/context window/i)).not.toBeInTheDocument();
  });

  it("CONTROL: a genuine context-overflow displacement still says so on both lines", () => {
    render(
      card({
        ...RATE_LIMIT_PAYLOAD,
        reason:
          "Selected model context too small (context window 200k can't hold this thread (~611k tokens))",
        trace: [
          {
            ref: "openai-codex/gpt-5.6-terra",
            outcome: "skipped",
            reason: "context_too_small",
            note: "context window 200k can't hold this thread (~611k tokens)",
          },
          { ref: "xai/grok-4.6", outcome: "served" },
        ],
        errors: [
          {
            ref: "openai-codex/gpt-5.6-terra",
            reason: "context_too_small",
            text: "openai-codex/gpt-5.6-terra: too large for its context window (compaction) — context window 200k can't hold this thread (~611k tokens)",
            cause: true,
          },
        ],
        why: "Why: openai-codex/gpt-5.6-terra: too large for its context window (compaction) — context window 200k can't hold this thread (~611k tokens). To: openai-codex/gpt-5.6-terra → xai/grok-4.6 (serving). What you can do: compact the conversation or start a new chat, or pick another model.",
      }),
    );

    expect(screen.getByText(/Selected model context too small/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));
    expect(screen.getByText(/too large for its context window/)).toBeInTheDocument();
  });

  it("the UI composes no reason of its own: whatever canon writes is what is shown", () => {
    // The pass-through IS the contract. If the render ever starts deriving a
    // sentence from `trace`/`errors`, this fails and the second opinion that
    // produced the original mismatch is back.
    render(card({ ...RATE_LIMIT_PAYLOAD, reason: "Selected model has no usable account" }));

    expect(screen.getByText("Selected model has no usable account")).toBeInTheDocument();
    expect(screen.queryByText(/rate-limited/)).not.toBeInTheDocument();
  });
});
