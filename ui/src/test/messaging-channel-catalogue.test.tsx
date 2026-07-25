/** @vitest-environment jsdom */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  openWithPrompt: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
}));

import Messaging from "@/pages/Messaging";

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockResolvedValue({
    ok: true,
    payload: {
      channelOrder: ["telegram"],
      channelLabels: { telegram: "Telegram" },
      channels: { telegram: { configured: false } },
      channelAccounts: { telegram: [] },
      channelDefaultAccountId: { telegram: "default" },
    },
  });
});

describe("Messaging channel catalogue", () => {
  it("offers secure Telegram setup before an account exists", async () => {
    render(<Messaging />);

    const setupButton = await screen.findByRole("button", { name: "Set up Telegram" });
    expect(screen.getByText("Not set up")).toBeInTheDocument();

    fireEvent.click(setupButton);

    expect(state.openWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Help me set up Telegram"),
      { mode: "send" },
    );
    expect(state.openWithPrompt.mock.calls[0]?.[0]).toContain("SecretRef");
  });

  it("shows email as a first-class communications channel", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        channelOrder: ["email"],
        channelLabels: { email: "Email" },
        channels: { email: { configured: false } },
        channelAccounts: { email: [] },
        channelDefaultAccountId: { email: "default" },
      },
    });

    render(<Messaging />);

    expect(await screen.findByRole("button", { name: "Set up Email" })).toBeInTheDocument();
  });

  it("surfaces a failed channel plugin instead of offering setup", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        channelOrder: ["email"],
        channelLabels: { email: "Email" },
        channels: {
          email: {
            configured: false,
            available: false,
            lastError: "Channel plugin failed to load: missing module",
          },
        },
        channelAccounts: { email: [] },
        channelDefaultAccountId: { email: "default" },
      },
    });

    render(<Messaging />);

    expect(await screen.findByText("Error")).toBeInTheDocument();
    expect(screen.getByText("Channel plugin failed to load: missing module")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set up Email" })).not.toBeInTheDocument();
  });
});
