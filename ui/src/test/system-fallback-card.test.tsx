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
            reason: "ignored by you",
            cause: "operator_intent",
          },
        }}
        text="Serving from xai/grok-4.6 — you've ignored openai-codex/gpt-5.6-terra."
      />,
    );

    expect(screen.getByText("Serving from xai/grok-4.6")).toBeInTheDocument();
    expect(screen.getByText("you've ignored openai-codex/gpt-5.6-terra")).toHaveClass(
      "text-muted-foreground",
    );
    expect(container).not.toHaveTextContent(/Attempting model fallback/);
    expect(container).not.toHaveTextContent(/fell back/);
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
