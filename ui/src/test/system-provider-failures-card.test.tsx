import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { formatResetPhrase } from "@/lib/modelAvailability";
import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";
import { CardActionSessionContext } from "@/components/assistant-ui/thread/contexts";

vi.mock("@/monitors/hooks", () => ({
  useAgentList: () => [],
  useConnectedModels: () => ({ models: [] }),
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({}),
  useChatModelSendRef: () => ({ current: vi.fn() }),
  useChatModelSessionKeyRef: () => ({ current: null }),
}));

describe("SystemNoticeCard provider failures", () => {
  it("shows safe auth guidance and keeps every raw attempt behind Details", () => {
    const rawError =
      "All models failed (4): " +
      "openai-codex/gpt-5.6-terra: API Error: server is overloaded (overloaded) | " +
      "anthropic/claude-opus-4-8: OAuth token refresh failed (auth) | " +
      "anthropic/claude-opus-4-7: Account is on cooldown (auth) | " +
      "anthropic/claude-opus-4-6: No working account (auth)";

    const modelFailure = {
      reason: "auth",
      provider: "anthropic",
      title: "Anthropic connection expired",
      message: "Reconnect Anthropic under Admin → Accounts.",
      action: { label: "Reconnect provider", path: "/admin/accounts" },
      attempts: [
        {
          provider: "openai-codex",
          model: "gpt-5.6-terra",
          error: "API Error: server is overloaded",
          reason: "overloaded",
        },
        {
          provider: "anthropic",
          model: "claude-opus-4-8",
          error: "OAuth token refresh failed",
          reason: "auth",
        },
      ],
      availableProviders: [],
    };
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "auth",
            severity: "error",
            data: { rawError, modelFailure },
          }}
          text="⚠️ Anthropic connection expired. Reconnect Anthropic under Admin → Accounts."
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText("Arc is working")).not.toBeInTheDocument();
    expect(screen.getByText("gpt-5.6-terra can't answer right now")).toBeInTheDocument();
    expect(screen.getByText("Anthropic connection expired.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Accounts & Pools" })).toHaveAttribute("href", "/admin/accounts");
    expect(screen.getByRole("button", { name: "Details" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByRole("link", { name: "Reconnect provider" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const attempts = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toHaveTextContent("openai-codex/gpt-5.6-terra");
    expect(attempts[0]).toHaveTextContent("server is overloaded");
    expect(attempts[1]).toHaveTextContent("anthropic/claude-opus-4-8");
    expect(attempts[1]).toHaveTextContent("OAuth token refresh failed");
  });
  // A run refused at once (a limit with nothing routable behind it, or no model
  // selected) leaves ONE typed entry, and this card is how the chat shows it:
  // the same entry a harness reads as text through `chat_read`. The data is the
  // shape mai wrote on 2026-11-14.
  it("draws a run refused at its limit with the reason on the card and the old advice in Details", () => {
    const now = Date.now();
    const resetAt = 1794650408000;
    const { prefix, timeText } = formatResetPhrase(resetAt, now);
    const message =
      "Wait for ChatGPT to reset at 10:00 UTC, or switch to another connected provider. " +
      "OpenAI (G1) is connected and could answer now, but it bills per token and is kept out of automatic use. " +
      "To use it for this chat, pick it with /model openai/gpt-6-sol@openai:default. " +
      "To let Player One use it whenever a subscription is at its limit, make it routable under Admin → Accounts.";
    const modelFailure = {
      reason: "rate_limit",
      provider: "openai-codex",
      title: "ChatGPT usage limit reached",
      message,
      action: { label: "Review providers", path: "/admin/accounts" },
      attempts: [
        {
          provider: "openai-codex",
          model: "gpt-6-sol",
          error: "Provider openai-codex is in cooldown: usable again at 10:00 UTC.",
          reason: "rate_limit",
          until: resetAt,
        },
      ],
      availableProviders: [],
    };
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "rate-limit",
            severity: "warn",
            data: { rawError: "All models failed (1)", modelFailure },
          }}
          text={`⚠️ ChatGPT usage limit reached. ${message}`}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("gpt-6-sol can't answer right now")).toBeInTheDocument();
    expect(screen.getByText("ChatGPT usage limit reached.")).toBeInTheDocument();
    expect(screen.getByText(/could answer now/).closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText(new RegExp(`to reset ${prefix}${timeText}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
    expect(screen.getByText(/OpenAI \(G1\) is connected and could answer now/)).toBeInTheDocument();
    expect(screen.getByText(/make it routable under Admin → Accounts/)).toBeInTheDocument();
  });

  it("draws a turn with no model to run on as a chat without a model, and offers the picker", () => {
    const modelFailure = {
      reason: "no_usable_account",
      title: "No model is selected",
      message:
        "Every connected account, or every model it serves, is kept out of automatic use, so there is no model to run on by itself. Select a model for this chat, or make an account routable under Admin → Accounts or a model routable under Admin → Agent Models.",
      action: { label: "Review accounts", path: "/admin/accounts" },
      attempts: [],
      availableProviders: [],
    };
    render(
      <MemoryRouter>
        <CardActionSessionContext.Provider value="agent:main:chat">
          <SystemNoticeCard
            system={{ type: "auth", severity: "error", data: { rawError: modelFailure.message, modelFailure } }}
            text={`⚠️ ${modelFailure.title}. ${modelFailure.message}`}
          />
        </CardActionSessionContext.Provider>
      </MemoryRouter>,
    );

    expect(screen.getByText("No model is picked for this chat")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose a model" })).toBeInTheDocument();
    expect(screen.getByText(/Select a model for this chat/).closest("[aria-hidden]")).toHaveAttribute("aria-hidden", "true");
  });

  it("localizes UTC cooldown times inside the collapsed Details block to match the summary", () => {
    const now = Date.now();
    const resetAt = now + 25 * 60 * 1000;
    const { prefix, timeText } = formatResetPhrase(resetAt, now);
    const modelFailure = {
      reason: "rate_limit",
      provider: "openai",
      title: "OpenAI usage limit reached",
      message: "Wait for OpenAI to reset at 07:08 UTC, or switch to another connected provider.",
      resetAt,
      action: { label: "Review providers", path: "/admin/accounts" },
      attempts: [
        {
          provider: "openai",
          model: "gpt-6-luna",
          error:
            "Your OpenAI account (Fake Cooled OpenAI) is cooling down after failed requests until 07:08 UTC.",
          reason: "rate_limit",
          until: resetAt,
        },
        {
          provider: "openai",
          model: "gpt-6-sol",
          error:
            "Your OpenAI account (Backup) hit its usage limit; it is usable again in about 25 minutes (07:08 UTC).",
          reason: "rate_limit",
          until: resetAt,
        },
      ],
      availableProviders: [],
    };
    render(
      <MemoryRouter>
        <SystemNoticeCard
          system={{
            type: "rate-limit",
            severity: "warn",
            data: { rawError: "All models failed (2)", modelFailure },
          }}
          text="⚠️ OpenAI usage limit reached. Wait for OpenAI to reset at 07:08 UTC."
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(new RegExp(`to reset ${prefix}${timeText}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Details" }));
    const attempts = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(attempts[0]).toHaveTextContent(`until ${timeText}.`);
    expect(attempts[0]).not.toHaveTextContent("07:08 UTC");
    expect(attempts[1]).toHaveTextContent(`(${timeText}).`);
    expect(attempts[1]).not.toHaveTextContent("07:08 UTC");
  });
});
