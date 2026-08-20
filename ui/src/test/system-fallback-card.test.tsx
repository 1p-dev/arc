import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

describe("SystemNoticeCard model fallback", () => {
  it("puts the fallback reason on a lighter second line without repeating the warning icon", () => {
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

    const transition = screen.getByText(
      "Attempting model fallback from openai/gpt-5.6-luna to openai-codex/gpt-5.6-terra",
    );
    const reason = screen.getByText("API rate limit reached. Please try again later");

    expect(transition).toHaveClass("text-foreground/80");
    expect(reason).toHaveClass("text-muted-foreground");
    expect(reason.previousElementSibling).toBe(transition);
    expect(container).not.toHaveTextContent("⚠️");
    expect(container.querySelectorAll("svg")).toHaveLength(1);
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

    expect(
      screen.getByText("Model fell back from anthropic/claude-a to openai/gpt-b"),
    ).toBeInTheDocument();
    expect(screen.getByText("Provider unavailable (HTTP 503)")).toHaveClass("text-muted-foreground");
    expect(screen.queryByText(/stale/i)).not.toBeInTheDocument();
  });

  it("parses canonical prose for legacy entries without structured fallback data", () => {
    render(
      <SystemNoticeCard
        system={{ type: "model-fallback", severity: "warn" }}
        text="Attempting model fallback from anthropic/claude-a to openai/gpt-b (Provider unavailable (HTTP 503))."
      />,
    );

    expect(
      screen.getByText("Attempting model fallback from anthropic/claude-a to openai/gpt-b"),
    ).toBeInTheDocument();
    expect(screen.getByText("Provider unavailable (HTTP 503)")).toHaveClass("text-muted-foreground");
  });

  it("frames an operator-intent substitution calmly, with no recovery language", () => {
    // #496: the operator ignored the model themselves; "Attempting model
    // fallback" framing presented that working substitution as an outage. The
    // framing keys on data.cause, not prose, so the card cannot re-alarm a
    // calm gateway sentence by reconstructing the default prefix.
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

    expect(screen.getByText("Serving from xai/grok-4.6")).toBeInTheDocument();
    expect(screen.getByText("You've ignored openai-codex/gpt-5.6-terra")).toHaveClass(
      "text-muted-foreground",
    );
    expect(container).not.toHaveTextContent(/Attempting model fallback/);
    expect(container).not.toHaveTextContent(/fell back/);
  });

  it("says the provider was switched off, not that it was ignored", () => {
    // The defect: the card hard-coded "you've ignored ${from}" behind
    // `cause === "operator_intent"`, so a PROVIDER-OFF displacement -- also
    // operator intent -- told the operator they had ignored a model they had
    // not. The sentence now comes from the gateway, which knows which act it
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

    expect(screen.getByText("Serving from anthropic/claude-opus-5")).toBeInTheDocument();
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

    expect(screen.getByText("Serving from anthropic/claude-opus-5")).toBeInTheDocument();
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

    expect(screen.getByText("Fallback model selected: openai/gpt-b")).toHaveClass("text-foreground/80");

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
