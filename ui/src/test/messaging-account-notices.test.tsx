/** @vitest-environment jsdom */

/**
 * A channel account can work with less than it should: Slack without the
 * chat:write.customize permission posts every message as the app, never the
 * agent (#904, mai, 2026-10-02). The account carries that as a notice, which
 * the card shows beside the account as advice, never as its error.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: state.request, on: () => () => {} }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn() }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() },
}));

import { MessagingChannels as Messaging } from "@/components/connections/MessagingChannels";

const NOTICE =
  "Slack shows every message as the app, not the agent that wrote it: add the chat:write.customize permission to the Slack app, then reinstall the app.";

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockImplementation(async (method: string) => {
    if (method === "channels.inbound.get") {
      return { ok: true, payload: { channel: "slack", accountId: "default", unclaimed: "agent", source: "default" } };
    }
    return {
      ok: true,
      payload: {
        channelOrder: ["slack"],
        channelLabels: { slack: "Slack" },
        channels: { slack: { configured: true } },
        channelAccounts: {
          slack: [{ accountId: "default", configured: true, running: true, connected: true, notices: [NOTICE] }],
        },
        channelDefaultAccountId: { slack: "default" },
      },
    };
  });
});

describe("Messaging account notices", () => {
  it("shows a notice beside the account, and the account stays connected", async () => {
    render(<Messaging />);
    fireEvent.click((await screen.findAllByRole("button", { name: /slack/i }))[0]!);

    expect(await screen.findByText(NOTICE)).toBeTruthy();
    expect(screen.queryByText(/error/i)).toBeNull();
  });
});
