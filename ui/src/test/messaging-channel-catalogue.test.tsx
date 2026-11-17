/** @vitest-environment jsdom */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  openWithPrompt: vi.fn(),
  pendingPrompt: null as { text: string; mode: string; seq: number } | null,
  toastError: vi.fn(),
  toastMessage: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request, on: () => () => {} }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt, pendingPrompt: state.pendingPrompt }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: vi.fn(),
    error: (...args: unknown[]) => state.toastError(...args),
    message: (...args: unknown[]) => state.toastMessage(...args),
  },
}));

import { MessagingChannels as Messaging } from "@/components/connections/MessagingChannels";

beforeEach(() => {
  vi.clearAllMocks();
  state.pendingPrompt = null;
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

/**
 * #760: Telegram kept out by plugin settings read as "Not set up", and Set up
 * handed a prompt to the assistant with nothing on the card to show it had.
 * `channels.status` now says which setting keeps a channel off; the card says
 * whether setup can switch it on, and Set up is visibly busy until the
 * assistant has the request.
 */
describe("Messaging channel plugin gates and Set up feedback (#760)", () => {
  const gated = (channels: Record<string, Record<string, unknown>>) => ({
    ok: true,
    payload: {
      channelOrder: Object.keys(channels),
      channelLabels: { telegram: "Telegram", signal: "Signal" },
      channels,
      channelAccounts: Object.fromEntries(Object.keys(channels).map((id) => [id, []])),
      channelDefaultAccountId: Object.fromEntries(Object.keys(channels).map((id) => [id, "default"])),
    },
  });
  const liftableTelegram = {
    configured: false,
    available: false,
    disabledReason: "not_in_allowlist",
    enablePatch: { channels: { telegram: { enabled: true } } },
  };

  it("switches a channel the allowlist keeps off on through the config path, then hands setup to the assistant", async () => {
    let resolvePatch: (value: unknown) => void = () => {};
    state.request.mockImplementation((method: string) => {
      if (method === "config.get") return Promise.resolve({ ok: true, payload: { hash: "h1" } });
      if (method === "config.patch") return new Promise((resolve) => { resolvePatch = resolve; });
      return Promise.resolve(gated({ telegram: liftableTelegram }));
    });

    render(<Messaging />);

    const setupButton = await screen.findByRole("button", { name: "Set up Telegram" });
    expect(screen.getByText("Switched off on this installation. Setting it up switches it on.")).toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();

    fireEvent.click(setupButton);

    // The flag is written first, against the live hash, and the card is busy meanwhile.
    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({ channels: { telegram: { enabled: true } } }),
        baseHash: "h1",
        acknowledged_skills_loaded: true,
      }),
    );
    const busy = screen.getByRole("button", { name: /Switching on/ });
    expect(busy).toHaveAttribute("aria-busy", "true");
    expect(state.openWithPrompt).not.toHaveBeenCalled();

    resolvePatch({ ok: true, payload: {} });

    await waitFor(() =>
      expect(state.openWithPrompt).toHaveBeenCalledWith(
        expect.stringContaining("Help me set up Telegram"),
        { mode: "send" },
      ),
    );
  });

  it("does not hand setup over when switching the channel on fails", async () => {
    state.request.mockImplementation((method: string) => {
      if (method === "config.get") return Promise.resolve({ ok: true, payload: { hash: "h1" } });
      if (method === "config.patch") return Promise.resolve({ ok: false, payload: { message: "config changed since last load" } });
      return Promise.resolve(gated({ telegram: liftableTelegram }));
    });

    render(<Messaging />);
    fireEvent.click(await screen.findByRole("button", { name: "Set up Telegram" }));

    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(expect.stringContaining("config changed since last load")));
    expect(state.openWithPrompt).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: "Set up Telegram" })).not.toHaveAttribute("aria-busy", "true");
  });

  it("says a hard-gated channel is off on this installation and offers no setup", async () => {
    state.request.mockResolvedValue(
      gated({ signal: { configured: false, available: false, disabledReason: "denylist" } }),
    );

    render(<Messaging />);

    expect(await screen.findByText("Off")).toBeInTheDocument();
    expect(screen.getByText(/^Off on this installation\./)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set up Signal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Repair Signal" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Test/ })).not.toBeInTheDocument();
    expect(screen.queryByText("Error")).not.toBeInTheDocument();
  });

  it("shows Set up as busy until the assistant panel takes the request", async () => {
    state.openWithPrompt.mockImplementation((text: string) => {
      state.pendingPrompt = { text, mode: "send", seq: 1 };
      return "queued";
    });

    const { rerender } = render(<Messaging />);
    fireEvent.click(await screen.findByRole("button", { name: "Set up Telegram" }));

    const busy = await screen.findByRole("button", { name: /Opening the assistant/ });
    expect(busy).toHaveAttribute("aria-busy", "true");

    // The panel sends it: the pending prompt is consumed.
    state.pendingPrompt = null;
    rerender(<Messaging />);

    const idle = await screen.findByRole("button", { name: "Set up Telegram" });
    expect(idle).not.toHaveAttribute("aria-busy", "true");
  });

  it("says so when the same setup request is already with the assistant", async () => {
    state.openWithPrompt.mockReturnValue("already-sent");

    render(<Messaging />);
    fireEvent.click(await screen.findByRole("button", { name: "Set up Telegram" }));

    expect(state.toastMessage).toHaveBeenCalledWith(
      expect.stringContaining("already with the assistant"),
      expect.objectContaining({ description: expect.any(String) }),
    );
    expect(screen.getByRole("button", { name: "Set up Telegram" })).not.toHaveAttribute("aria-busy", "true");
  });
});
