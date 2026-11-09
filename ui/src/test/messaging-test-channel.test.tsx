/** @vitest-environment jsdom */

/**
 * Communications is where an operator connects a channel, so it is where they
 * want to find out whether it works. The test itself is the Alerts page's:
 * the same `operator.testChannel` call, and the same reading of the result --
 * the request has to come back ok AND the payload has to say ok, because a
 * per-target send can fail inside a successful request.
 *
 * Only the channels that call can reach get a button. Email has no operator
 * alert sender, so offering a test there would only ever fail.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  request: vi.fn(),
  openWithPrompt: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
}));

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => state.toastSuccess(...args),
    error: (...args: unknown[]) => state.toastError(...args),
    message: vi.fn(),
  },
}));

import { MessagingChannels as Messaging } from "@/components/connections/MessagingChannels";

/** One connected Telegram account and one connected Email account. */
function connectedStatus() {
  return {
    ok: true,
    payload: {
      channelOrder: ["telegram", "email"],
      channelLabels: { telegram: "Telegram", email: "Email" },
      channels: { telegram: { configured: true }, email: { configured: true } },
      channelAccounts: {
        telegram: [{ accountId: "default", configured: true, connected: true }],
        email: [{ accountId: "default", configured: true, connected: true }],
      },
      channelDefaultAccountId: { telegram: "default", email: "default" },
    },
  };
}

function respondWith(testResult: unknown) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "operator.testChannel") return testResult;
    return connectedStatus();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockResolvedValue(connectedStatus());
});

describe("Communications channel test", () => {
  it("tests a connected channel through the operator channel call", async () => {
    respondWith({ ok: true, payload: { ok: true } });

    render(<Messaging />);

    fireEvent.click(await screen.findByRole("button", { name: "Test Telegram" }));

    await waitFor(() => expect(state.request).toHaveBeenCalledWith(
      "operator.testChannel",
      { channel: "telegram" },
    ));
    await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledWith("Telegram: test message sent"));
    expect(state.toastError).not.toHaveBeenCalled();
  });

  it("reports a per-target failure that arrived inside an ok request", async () => {
    respondWith({
      ok: true,
      payload: { ok: false, failed: [{ channel: "telegram[#0]", error: "chat not found" }] },
    });

    render(<Messaging />);

    fireEvent.click(await screen.findByRole("button", { name: "Test Telegram" }));

    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith("Telegram: chat not found"));
    expect(state.toastSuccess).not.toHaveBeenCalled();
  });

  it("offers no test on a channel the operator alert path cannot reach", async () => {
    render(<Messaging />);

    await screen.findByRole("button", { name: "Test Telegram" });
    expect(screen.queryByRole("button", { name: "Test Email" })).toBeNull();
  });

  it("offers no test until the channel is connected", async () => {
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

    render(<Messaging />);

    await screen.findByRole("button", { name: "Set up Telegram" });
    expect(screen.queryByRole("button", { name: "Test Telegram" })).toBeNull();
  });
});
