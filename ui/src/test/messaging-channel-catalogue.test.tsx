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
});
