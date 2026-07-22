import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { SystemNoticeCard } from "@/components/assistant-ui/thread/cards";

vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [] }),
}));

vi.mock("@/contexts/ChatModelContext", () => ({
  useChatModelOptional: () => ({}),
  useChatModelSendRef: () => ({ current: vi.fn() }),
}));

describe("SystemNoticeCard provider failures", () => {
  it("shows one Easy status card with every failed model attempt", () => {
    const rawError =
      "All models failed (4): " +
      "openai-codex/gpt-5.6-terra: API Error: server is overloaded (overloaded) | " +
      "anthropic/claude-opus-4-8: OAuth token refresh failed (auth) | " +
      "anthropic/claude-opus-4-7: Account is on cooldown (auth) | " +
      "anthropic/claude-opus-4-6: No working account (auth)";

    render(
      <SystemNoticeCard
        system={{ type: "auth", severity: "error", data: { rawError } }}
        text={rawError}
      />,
    );

    expect(screen.getByText("Easy is working")).toBeInTheDocument();
    expect(screen.getByText("Your model providers have issues. See below.")).toBeInTheDocument();
    expect(screen.getByText("All 4 model attempts failed")).toBeInTheDocument();
    expect(screen.queryByText(/Anthropic is busy right now/i)).not.toBeInTheDocument();

    const attempts = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(attempts).toHaveLength(4);
    expect(attempts[0]).toHaveTextContent("openai-codex/gpt-5.6-terra");
    expect(attempts[0]).toHaveTextContent("server is overloaded");
    expect(attempts[1]).toHaveTextContent("anthropic/claude-opus-4-8");
    expect(attempts[1]).toHaveTextContent("OAuth token refresh failed");
    expect(attempts[2]).toHaveTextContent("Account is on cooldown");
    expect(attempts[3]).toHaveTextContent("No working account");
    expect(screen.queryByRole("button", { name: "Details" })).not.toBeInTheDocument();
  });
});
