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

  it("does not show a running email retry or terminal failure as connected", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        channelOrder: ["email"],
        channelLabels: { email: "Email" },
        channels: { email: { configured: true } },
        channelAccounts: {
          email: [
            {
              accountId: "cooling-down",
              configured: true,
              running: true,
              connected: false,
              healthState: "cooldown",
              lastError: "IMAP connection failed",
            },
            {
              accountId: "terminal",
              configured: true,
              running: true,
              connected: false,
              healthState: "plugin-error",
            },
          ],
        },
        channelDefaultAccountId: { email: "cooling-down" },
      },
    });

    render(<Messaging />);

    expect(await screen.findAllByText("Error")).toHaveLength(3);
    expect(screen.queryByText("Connected")).not.toBeInTheDocument();
    expect(screen.getByText("0 connected")).toBeInTheDocument();
    expect(screen.getByText("IMAP connection failed")).toBeInTheDocument();
  });

  it("keeps explicit connections green and setup-state errors unconfigured", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        channelOrder: ["email", "whatsapp"],
        channelLabels: { email: "Email", whatsapp: "WhatsApp" },
        channels: {
          email: { configured: true },
          whatsapp: { configured: true },
        },
        channelAccounts: {
          email: [
            {
              accountId: "default",
              configured: true,
              running: true,
              connected: true,
              healthState: "cooldown",
              lastError: "Previous connection failed",
            },
          ],
          whatsapp: [
            {
              accountId: "default",
              configured: true,
              running: true,
              connected: false,
              lastError: "not linked",
            },
          ],
        },
        channelDefaultAccountId: { email: "default", whatsapp: "default" },
      },
    });

    render(<Messaging />);

    expect(await screen.findByText("Connected")).toBeInTheDocument();
    expect(screen.getByText("Not set up")).toBeInTheDocument();
    expect(screen.getByText("1 connected")).toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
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
    expect(screen.queryByRole("button", { name: "Repair Email" })).not.toBeInTheDocument();
  });

  it("offers assistant repair for an available channel error", async () => {
    state.request.mockResolvedValue({
      ok: true,
      payload: {
        channelOrder: ["slack"],
        channelLabels: { slack: "Slack" },
        channels: {
          slack: {
            configured: true,
            available: true,
            lastError: "missing_scope: channels:read",
          },
        },
        channelAccounts: { slack: [] },
        channelDefaultAccountId: { slack: "default" },
      },
    });

    render(<Messaging />);

    const repairButton = await screen.findByRole("button", { name: "Repair Slack" });
    expect(screen.getByText("missing_scope: channels:read")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set up Slack" })).not.toBeInTheDocument();

    fireEvent.click(repairButton);

    expect(state.openWithPrompt).toHaveBeenCalledWith(
      expect.stringContaining("Help me repair Slack"),
      { mode: "send" },
    );
    expect(state.openWithPrompt.mock.calls[0]?.[0]).toContain("missing_scope: channels:read");
    expect(state.openWithPrompt.mock.calls[0]?.[0]).toContain("SecretRefs");
  });
});
