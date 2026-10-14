import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

vi.mock("@/monitors/hooks", () => ({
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
      message: "Reconnect Anthropic under Settings → Providers.",
      action: { label: "Reconnect provider", path: "/admin/providers" },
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
          text="⚠️ Anthropic connection expired. Reconnect Anthropic under Settings → Providers."
        />
      </MemoryRouter>,
    );

    expect(screen.getByText("Player One is working")).toBeInTheDocument();
    expect(screen.getByText("Your model providers need attention. See below.")).toBeInTheDocument();
    expect(screen.getByText("Anthropic connection expired")).toBeInTheDocument();
    expect(screen.getByText("Reconnect Anthropic under Settings → Providers.")).toBeInTheDocument();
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
});
