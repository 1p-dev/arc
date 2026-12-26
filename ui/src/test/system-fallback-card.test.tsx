import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";

import { formatAvailabilityUntil, formatResetPhrase } from "@/lib/modelAvailability";
import {
  ROUTING_CARD_TITLE,
  SystemNoticeCard,
} from "@/components/assistant-ui/thread/cards";

const renderInRouter = (card: ReactElement) => render(card, { wrapper: MemoryRouter });

describe("SystemNoticeCard model fallback", () => {
  it("keeps the provider's own words out of the card body, behind the disclosure", () => {
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "warn",
          data: {
            fromProvider: "openai",
            fromModel: "gpt-5.6-luna",
            toProvider: "openai-codex",
            toModel: "gpt-5.6-terra",
            reason: "⚠️ API rate limit reached. Please try again later",
          },
        }}
        text="Attempting model fallback from openai/gpt-5.6-luna to openai-codex/gpt-5.6-terra (⚠️ API rate limit reached. Please try again later)."
      />,
    );

    // The operator's words: "it should simply say 'fallen back to the model'"
    // and "it shuold say want went wrong". Both, in that order -- the served
    // model names the card, the reason says why it happened.
    const transition = screen.getByText("Fallen back to gpt-5.6-terra");
    expect(transition).toHaveClass("notice-text");
    expect(
      screen.getByText("API rate limit reached. Please try again later"),
    ).toBeInTheDocument();

    // Already on the face, so the disclosure has nothing left to add and does
    // not offer itself. An affordance that reveals the line above it is a
    // promise of more that delivers the same.
    expect(screen.queryByRole("button", { name: /Technical details/ })).not.toBeInTheDocument();

    expect(container).not.toHaveTextContent("⚠️");
    expect(container.querySelectorAll("svg")).toHaveLength(1);
  });

  // The title names the FAMILY, so no provider string can ever occupy it.
  it("titles the card Arc Routing", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "warn",
          data: {
            fromProvider: "openai",
            fromModel: "gpt-5.6-luna",
            toProvider: "openai-codex",
            toModel: "gpt-5.6-terra",
            reason: "injected fault fault-7: overloaded on account:openai-codex:5eed0005 (operator fallover drill)",
          },
        }}
        text="Attempting model fallback from openai/gpt-5.6-luna to openai-codex/gpt-5.6-terra."
      />,
    );

    // The TITLE is a constant, so no provider string can ever occupy it --
    // which is what the operator was actually looking at when they said the
    // fault code was "in the top". The reason itself belongs on the card and
    // stays there; making it presentable is the runtime's job at emission, not
    // something the UI fixes by hiding data it distrusts.
    expect(screen.getByText(ROUTING_CARD_TITLE)).toBeInTheDocument();
    // The first line of the notice: nothing but its icon comes before it
    const title = screen.getByText(ROUTING_CARD_TITLE);
    expect([...(title.parentElement?.children ?? [])].find((child) => child.tagName.toLowerCase() !== "svg")).toBe(title);
  });

  it("uses authoritative metadata while retaining older completed-transition wording", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "warn",
          data: {
            fromProvider: "anthropic",
            fromModel: "claude-a",
            toProvider: "openai",
            toModel: "gpt-b",
            reason: "⚠ Provider unavailable (HTTP 503)",
          },
        }}
        text="Model fell back from stale/old-model to stale/other-model (Stale prose reason)."
      />,
    );

    expect(screen.getByText("Fallen back to gpt-b")).toBeInTheDocument();
    expect(screen.getByText("Provider unavailable (HTTP 503)")).toBeInTheDocument();
    expect(screen.queryByText(/stale/i)).not.toBeInTheDocument();
  });

  it("parses canonical prose for legacy entries without structured fallback data", () => {
    render(
      <SystemNoticeCard
        system={{ type: "model-fallback", severity: "warn" }}
        text="Attempting model fallback from anthropic/claude-a to openai/gpt-b (Provider unavailable (HTTP 503))."
      />,
    );

    // No structured data, so there is no `to` to name and the face cannot be
    // recomposed as "Fallen back to X" without inventing a model. The
    // runtime's own sentence stands, with the reason beside it.
    expect(
      screen.getByText("Attempting model fallback from anthropic/claude-a to openai/gpt-b"),
    ).toBeInTheDocument();
    expect(screen.getByText("Provider unavailable (HTTP 503)")).toBeInTheDocument();
  });

  it("frames an operator-intent substitution calmly, with no recovery language", () => {
    // #496: the operator ignored the model themselves; "Attempting model
    // fallback" framing presented that working substitution as an outage. The
    // framing keys on data.cause, not prose, so the card cannot re-alarm a
    // calm runtime sentence by reconstructing the default prefix.
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "info",
          data: {
            fromProvider: "openai-codex",
            fromModel: "gpt-5.6-terra",
            toProvider: "xai",
            toModel: "grok-4.6",
            reason: "Ignored by you",
            cause: "operator_intent",
            detail: "You've ignored openai-codex/gpt-5.6-terra",
          },
        }}
        text="Serving from xai/grok-4.6. You've ignored openai-codex/gpt-5.6-terra."
      />,
    );

    expect(screen.getByText("Serving from grok-4.6")).toBeInTheDocument();
    // A line under the title: the stylesheet mutes a notice's text after its title
    const ignored = screen.getByText("You've ignored openai-codex/gpt-5.6-terra");
    expect(ignored).toHaveClass("notice-text");
    expect(ignored.parentElement?.querySelector(".notice-title")).not.toBeNull();
    expect(container).not.toHaveTextContent(/Attempting model fallback/);
    expect(container).not.toHaveTextContent(/fell back/);
  });

  it("says the provider was switched off, not that it was ignored", () => {
    // The defect: the card hard-coded "you've ignored ${from}" behind
    // `cause === "operator_intent"`, so a PROVIDER-OFF displacement -- also
    // operator intent -- told the operator they had ignored a model they had
    // not. The sentence now comes from the runtime, which knows which act it
    // was. Fixture is {9a2}'s emitted shape, not an invented one.
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "info",
          data: {
            fromProvider: "openai-codex",
            fromModel: "gpt-5.6-terra",
            toProvider: "anthropic",
            toModel: "claude-opus-5",
            reason: "Switched off by you",
            cause: "operator_intent",
            detail: "You've switched off the provider of openai-codex/gpt-5.6-terra",
          },
        }}
        text="Serving from anthropic/claude-opus-5. You've switched off the provider of openai-codex/gpt-5.6-terra."
      />,
    );

    expect(screen.getByText("Serving from claude-opus-5")).toBeInTheDocument();
    expect(
      screen.getByText("You've switched off the provider of openai-codex/gpt-5.6-terra"),
    ).toBeInTheDocument();
    // The whole point: the ignore wording must not appear for this cause.
    expect(container).not.toHaveTextContent(/ignored/i);
  });

  it("falls back honestly on a row written before the detail field existed", () => {
    // Guards the bug CLASS rather than the instance. An old transcript has no
    // `detail`; the card must report the structured reason rather than assume
    // an ignore, because assuming was the original defect. If someone later
    // "simplifies" this into a default sentence, this test is what stops it.
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "info",
          data: {
            fromProvider: "openai-codex",
            fromModel: "gpt-5.6-terra",
            toProvider: "anthropic",
            toModel: "claude-opus-5",
            reason: "Switched off by you",
            cause: "operator_intent",
          },
        }}
        text="Serving from anthropic/claude-opus-5."
      />,
    );

    expect(screen.getByText("Serving from claude-opus-5")).toBeInTheDocument();
    expect(
      screen.getByText("Switched off by you: openai-codex/gpt-5.6-terra"),
    ).toBeInTheDocument();
    expect(container).not.toHaveTextContent(/ignored/i);
  });

  it("keeps non-canonical fallback notices visible but hides model-only system entries", () => {
    const { container, rerender } = render(
      <SystemNoticeCard
        system={{ type: "model-fallback", severity: "warn" }}
        text="Fallback model selected: openai/gpt-b"
      />,
    );

    expect(screen.getByText("Fallback model selected: openai/gpt-b")).toHaveClass("notice-text");

    rerender(
      <SystemNoticeCard
        system={{
          type: "system-notice",
          severity: "info",
          data: { source: "memory-reminder" },
        }}
        text="[system-message] Reminder to remember"
      />,
    );

    expect(container).toBeEmptyDOMElement();
  });
});

describe("the explainer (ruling: give the cards an explainer)", () => {
  // Fixtures are {9a2}'s, copied from the runtime tests rather than invented --
  // the testModel red earlier tonight came from a fixture describing a payload
  // the runtime had stopped producing.
  const PINNED_PROVIDER_OFF = {
    fromProvider: "openai",
    fromModel: "gpt-4.1-mini",
    toProvider: "anthropic",
    toModel: "claude-opus-4-5",
    reason: "Its provider is switched off",
    cause: "operator_intent",
    detail: "You've switched off the provider of openai/gpt-4.1-mini",
    why: "You pinned openai/gpt-4.1-mini. Tried openai/gpt-4.1-mini — provider switched off by you. Serving from anthropic/claude-opus-4-5. The chat stays pinned to openai/gpt-4.1-mini; it serves again as soon as that changes. What you can do: re-enable the provider under Admin → Accounts & Pools, or pick another model.",
    trace: [
      { ref: "openai/gpt-4.1-mini", outcome: "skipped", reason: "provider_switched_off" },
      { ref: "anthropic/claude-opus-4-5", outcome: "served" },
    ],
  };

  it("stays collapsed until asked", () => {
    render(<SystemNoticeCard system={{ type: "model-fallback", severity: "info", data: PINNED_PROVIDER_OFF }} text="Serving from anthropic/claude-opus-4-5." />);

    // Nobody who does not care sees more than they did before.
    expect(screen.getByRole("button", { name: /Why am I seeing this/ })).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(/You pinned openai\/gpt-4.1-mini/)).not.toBeInTheDocument();
  });

  it("shows the runtime's sentence and the walk, in the order given", () => {
    render(<SystemNoticeCard system={{ type: "model-fallback", severity: "info", data: PINNED_PROVIDER_OFF }} text="Serving from anthropic/claude-opus-4-5." />);
    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));

    expect(screen.getByText(/You pinned openai\/gpt-4.1-mini/)).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    // Order is the information: what was tried, in the sequence tried. Never sorted.
    expect(rows[0]).toContain("openai/gpt-4.1-mini");
    expect(rows[0]).toContain("skipped");
    expect(rows[1]).toContain("anthropic/claude-opus-4-5");
    expect(rows[1]).toContain("served");
  });

  it("renders a clocked skip's recovery time", () => {
    const until = Date.now() + 10 * 60_000;
    render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "info",
          data: {
            ...PINNED_PROVIDER_OFF,
            trace: [
              { ref: "moonshot/kimi-k3", outcome: "skipped", reason: "rate_limit", until },
              { ref: "openai/gpt-5.2", outcome: "served" },
            ],
          },
        }}
        text="Serving from openai/gpt-5.2."
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));

    expect(screen.getByText(new RegExp(formatAvailabilityUntil(until)))).toBeInTheDocument();
  });

  it("offers nothing on a row written before the field existed", () => {
    // An old transcript must not offer a "Why?" that opens onto a thinner
    // reconstruction. No `why`, no affordance.
    render(
      <SystemNoticeCard
        system={{
          type: "model-fallback",
          severity: "info",
          data: { ...PINNED_PROVIDER_OFF, why: undefined, trace: undefined },
        }}
        text="Serving from anthropic/claude-opus-4-5."
      />,
    );

    expect(screen.queryByRole("button", { name: /Why am I seeing this/ })).not.toBeInTheDocument();
  });

  it("explains a refusal, which has a why but no walk", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "model-refused",
          severity: "warn",
          data: {
            why: "Can't switch to `openai/gpt-small`: this thread is ~180k tokens; that model's window is 128k. Pick a model with a larger context window or compact the conversation first. The chat stays on its current model.",
          },
        }}
        text="Refused: openai/gpt-small."
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));

    expect(screen.getByText(/window is 128k/)).toBeInTheDocument();
    // Nothing was tried, so there is no walk to show.
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("shows the operator's own sentence of a refusal when the entry carries one", () => {
    render(
      <SystemNoticeCard
        system={{
          type: "model-refused",
          severity: "warn",
          data: { operatorText: "Claude (Pat Work) is not used in Arc." },
        }}
        text="This account is not used in Arc."
      />,
    );

    expect(screen.getByText(/Claude \(Pat Work\) is not used in Arc/)).toBeInTheDocument();
    expect(screen.queryByText(/This account is not used/)).not.toBeInTheDocument();
  });

  it("titles a refusal with the same family name", () => {
    render(
      <SystemNoticeCard
        system={{ type: "model-refused", severity: "warn", data: { why: "Window too small." } }}
        text="Refused: openai/gpt-small."
      />,
    );

    expect(screen.getByText(ROUTING_CARD_TITLE)).toBeInTheDocument();
  });
});

/**
 * #546: a turn cut short by the instance used to return `finish_reason: "stop"`,
 * so it read as though the model chose to stop. The server now records who
 * actually ended it; the card's job is to not undo that by promising something
 * equally untrue about what happens next.
 */
describe("a turn the installation took away", () => {
  function interruption(data?: Record<string, unknown>) {
    render(
      <SystemNoticeCard
        system={{ type: "gateway-restart", severity: "warn", ...(data ? { data } : {}) }}
        text="The model stopped."
      />,
    );
  }

  // A restart returns on its own, so inviting a retry is honest.
  it("invites a retry after a restart", () => {
    interruption({ interruptedBy: "restart" });

    expect(screen.getByText(/you can send again in a moment/)).toBeInTheDocument();
  });

  // A stop may not return until a human acts. This is the assertion that
  // matters: the failure it catches is someone collapsing the branch back to
  // one string, which would look like a tidy-up and would reintroduce a promise
  // we cannot keep.
  it("promises nothing about timing after a stop", () => {
    interruption({ interruptedBy: "stop", deliveredChars: 42 });

    expect(screen.getByText(/It will answer when the installation is running again/)).toBeInTheDocument();
    expect(screen.queryByText(/send again in a moment/)).not.toBeInTheDocument();
    expect(screen.queryByText(/shortly/)).not.toBeInTheDocument();
  });

  // Entries already in transcripts, and the boot-recovery path, carry no
  // `interruptedBy`. They keep the original wording rather than being
  // retro-labelled with a cause nobody recorded.
  it("keeps the original wording when nothing recorded the cause", () => {
    interruption();

    expect(screen.getByText(/the agent is aware of the situation/)).toBeInTheDocument();
  });

  // The coding harness heartbeat sends a session on again with the restart's
  // entry. The card must not say the runtime restarted when it did not.
  it("says a coding session nothing had resumed was resumed, and not that the runtime restarted", () => {
    interruption({ interruptedAt: 1, resumedBy: "orphan" });

    expect(screen.getByText(/cut off and nothing had resumed it/)).toBeInTheDocument();
    expect(screen.queryByText(/The runtime restarted/)).not.toBeInTheDocument();
  });

  it("says a coding session that waited for an account limit was resumed at the reset", () => {
    interruption({ interruptedAt: 1, resumedBy: "reset" });

    expect(screen.getByText(/waited for an account limit to reset/)).toBeInTheDocument();
    expect(screen.queryByText(/The runtime restarted/)).not.toBeInTheDocument();
  });

  // #776: when recovery stopped resuming, nothing is running and the agent has
  // not seen the notice yet, so "the agent is aware" would be untrue.
  it("says automatic resumption stopped and that a message continues", () => {
    interruption({ restartCount: 4, recoveryStopped: true });

    expect(screen.getByText(/stopped resuming it automatically/)).toBeInTheDocument();
    expect(screen.getByText(/Send a message to continue/)).toBeInTheDocument();
    // A-1125-32: the session's lead can release it too, so the person need not type in its chat.
    expect(screen.getByText(/or its lead can release it/)).toBeInTheDocument();
    expect(screen.queryByText(/the agent is aware/)).not.toBeInTheDocument();
  });

  // A-1125-32: a session that looped again after a release is the operator's alone to release, so the card must not
  // offer a lead's release that the runtime would refuse.
  it("does not offer a lead's release when the session looped again after one", () => {
    interruption({ restartCount: 4, recoveryStopped: true, loopedAfterRelease: true });

    expect(screen.getByText(/stopped resuming it automatically/)).toBeInTheDocument();
    expect(screen.getByText(/Send a message to continue\./)).toBeInTheDocument();
    expect(screen.queryByText(/lead can release it/)).not.toBeInTheDocument();
  });

  // A-1125-32: a session above it lifted the pause, so the person sees why the session carries on.
  it("says a session above released it from the restart-loop pause", () => {
    render(
      <SystemNoticeCard
        system={{ type: "gateway-restart-released", severity: "info", data: { releasedBy: "agent:main:main" } }}
        text="Model-facing text that must not show."
      />,
    );

    expect(screen.getByText(/released it from the restart-loop pause, so it is resuming/)).toBeInTheDocument();
    expect(screen.queryByText(/Model-facing text/)).not.toBeInTheDocument();
  });

  // #813: the installation came back more than a day later, so recovery
  // started no turn and the agent has not seen the notice either.
  it("says a response cut short more than a day ago was not resumed", () => {
    interruption({ restartCount: 1, resumeExpired: true });

    expect(screen.getByText(/was not resumed automatically/)).toBeInTheDocument();
    expect(screen.getByText(/Send a message to continue/)).toBeInTheDocument();
    expect(screen.queryByText(/the agent is aware/)).not.toBeInTheDocument();
  });

  // Roll 55 on mai: the boot's resume of a coding harness failed and the chat
  // drew it as a model error with Switch model buttons. It is the restart's
  // card, with why it failed and a retry.
  it("says the resume failed, why, and offers a retry rather than a model switch", () => {
    interruption({
      restartCount: 1,
      resumeFailed: true,
      rawError: "ACP runtime backend is not configured.",
    });

    expect(screen.getByText(/resuming this response failed/)).toBeInTheDocument();
    expect(screen.getByText(/ACP runtime backend is not configured/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(screen.queryByText(/Switch model/)).not.toBeInTheDocument();
  });

  // The server's model-facing text is replaced either way -- that is
  // pre-existing behaviour and the branch must not have leaked it back.
  it("never shows the model-facing text", () => {
    interruption({ interruptedBy: "stop" });

    expect(screen.queryByText("The model stopped.")).not.toBeInTheDocument();
  });
});

// A turn no account could answer has a card of its own (no-answer-notice.test.tsx). A chat too long for its models keeps this one.
describe("the terminal all-models-failed card explains itself too", () => {
  // {9a2}'s fixture verbatim. Terminal, so no row ever reads "served".
  const MODEL_FAILURE = {
    reason: "context_too_small",
    title: "No model could serve this turn",
    message: "Every model in the chain failed.",
    action: { label: "Choose a larger model", path: "/admin/models" as const },
    attempts: [
      { provider: "openai-codex", model: "gpt-5.6-terra", error: "signed out" },
      { provider: "openai-codex", model: "gpt-5.5", error: "signed out" },
    ],
    availableProviders: [],
    why: "No model could serve this turn. Tried openai-codex/gpt-5.6-terra — signed out, needs reconnecting. Tried openai-codex/gpt-5.5 — signed out, needs reconnecting. No fallback is configured under Routes, so the chat stopped there. What you can do: add a fallback under Routes so the chat can continue on another model, or reconnect the account under Admin → Accounts & Pools, or pick another model.",
    trace: [
      { ref: "openai-codex/gpt-5.6-terra", outcome: "failed", reason: "auth" },
      { ref: "openai-codex/gpt-5.5", outcome: "skipped", reason: "auth" },
    ],
  };

  it("offers the panel and names the missing fallback as the thing to fix", () => {
    // Through SystemNoticeCard so the test exercises the PARSER too: it must
    // pass `why`/`trace` through, having always dropped unknown keys.
    renderInRouter(
      <SystemNoticeCard
        system={{ type: "auth", severity: "error", data: { modelFailure: MODEL_FAILURE } }}
        text="Every model in the chain failed."
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));
    expect(screen.getByText(/No fallback is configured under Routes/)).toBeInTheDocument();

    const rows = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
    // Nothing served, so no row says so -- the walk ends without a winner.
    expect(rows.join(" ")).not.toContain("served");
  });

  it("carries the family name above its own headline", () => {
    renderInRouter(
      <SystemNoticeCard
        system={{ type: "auth", severity: "error", data: { modelFailure: MODEL_FAILURE } }}
        text="Every model in the chain failed."
      />,
    );

    expect(screen.getByText(ROUTING_CARD_TITLE)).toBeInTheDocument();
    // The family name sits ABOVE the headline, not instead of it: the headline
    // is what varies per turn and is still the sentence being read.
    expect(screen.getByText("No model could serve this turn")).toBeInTheDocument();
  });

  // Same panel, same rules as the fallback card: the terminal card is the end
  // of the same walk, so someone who learns to read one can read the other.
  it("renders the ranked clauses and the remedy, like the fallback card does", () => {
    renderInRouter(
      <SystemNoticeCard
        system={{
          type: "auth",
          severity: "error",
          data: {
            modelFailure: {
              ...MODEL_FAILURE,
              errors: [
                {
                  ref: "openai-codex/gpt-5.6-terra",
                  reason: "auth",
                  text: "openai-codex/gpt-5.6-terra: signed out, needs reconnecting",
                  cause: true,
                },
              ],
              remedy: "Reconnect the account under Admin → Accounts & Pools.",
            },
          },
        }}
        text="Every model in the chain failed."
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Why am I seeing this/ }));
    expect(screen.getByText(/signed out, needs reconnecting/)).toBeInTheDocument();
    expect(screen.getByText(/Reconnect the account under Admin → Accounts & Pools/)).toBeInTheDocument();
    // Rows replace the prose; the paragraph must not render beside them.
    expect(screen.queryByText(/^No model could serve this turn\. Tried/)).not.toBeInTheDocument();
  });

  it("offers nothing when the row predates the field", () => {
    const { why, trace, ...older } = MODEL_FAILURE;
    void why;
    void trace;
    renderInRouter(
      <SystemNoticeCard
        system={{ type: "auth", severity: "error", data: { modelFailure: older } }}
        text="Every model in the chain failed."
      />,
    );

    expect(screen.queryByRole("button", { name: /Why am I seeing this/ })).not.toBeInTheDocument();
  });

  it("renders an account-failover plain-fact line directly as a strip", () => {
    const line =
      "Anthropic (a2) hit its limit (resets 18:19 UTC); moved this turn to Anthropic (D1) in the same pool. Your pin stays on Anthropic (a2).";
    render(
      <SystemNoticeCard
        system={{
          type: "account-failover",
          severity: "info",
          data: {
            fromProfileId: "anthropic:via:cliproxy:a2",
            toProfileId: "anthropic:default",
            inPool: true,
          },
        }}
        text={line}
      />,
    );

    expect(screen.getByText(line)).toBeInTheDocument();
  });

  it("shows the operator's own sentence of a sandboxed session's account failover, else its text", () => {
    const agentLine = "Your pinned Claude account (anthropic:acct-1a2b3c4d5e) is cooling down.";
    const operatorLine = "Jane's account is cooling down; moved this turn to Work.";
    const { unmount } = render(
      <SystemNoticeCard
        system={{ type: "account-failover", severity: "info", data: { operatorText: operatorLine } }}
        text={agentLine}
      />,
    );
    expect(screen.getByText(operatorLine)).toBeInTheDocument();
    expect(screen.queryByText(agentLine)).not.toBeInTheDocument();
    unmount();
    render(<SystemNoticeCard system={{ type: "account-failover", severity: "info", data: {} }} text={agentLine} />);
    expect(screen.getByText(agentLine)).toBeInTheDocument();
  });

  it("formats a rate-limit routing card reset time in local time matching the waiting line instead of UTC", () => {
    const now = Date.now();
    const resetAt = now + 25 * 60 * 1000;
    const { prefix, timeText } = formatResetPhrase(resetAt, now);
    const { container } = render(
      <SystemNoticeCard
        system={{
          type: "auth",
          severity: "error",
          data: {
            modelFailure: {
              reason: "rate_limit",
              provider: "openai",
              title: "OpenAI usage limit reached",
              message: "Wait for OpenAI to reset at 21:46 UTC, or switch to another connected provider.",
              resetAt,
              action: { label: "Review providers", path: "/admin/accounts" },
              attempts: [
                {
                  provider: "openai",
                  model: "gpt-6-luna",
                  reason: "rate_limit",
                  error: "rate limited",
                  until: resetAt,
                },
              ],
              availableProviders: [],
            },
          },
        }}
        text="⚠️ OpenAI usage limit reached. Wait for OpenAI to reset at 21:46 UTC, or switch to another connected provider."
      />,
    );

    expect(container.textContent).toContain(`to reset ${prefix}${timeText}`);
    expect(container.textContent).not.toContain("21:46 UTC");
  });
});
