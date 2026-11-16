/** @vitest-environment jsdom */

/**
 * The card has to answer the question an operator actually arrives with: does
 * mail to this account still reach my agent, and what is filtering it? Both
 * answers come from `channels.inbound.get`, and the one the operator can change
 * from here is written with the same read-hash-then-patch recipe the Settings
 * sections use, so a concurrent edit is refused rather than lost.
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
  useGateway: () => ({ request: state.request, on: () => () => {} }),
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

function connectedStatus() {
  return {
    ok: true,
    payload: {
      channelOrder: ["email"],
      channelLabels: { email: "Email" },
      channels: { email: { configured: true } },
      channelAccounts: {
        email: [{ accountId: "support", name: "support", configured: true, connected: true }],
      },
      channelDefaultAccountId: { email: "support" },
    },
  };
}

function respond(options: { inbound?: unknown; patch?: unknown } = {}) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "channels.inbound.get") {
      return (
        options.inbound ?? {
          ok: true,
          payload: {
            channel: "email",
            accountId: "support",
            unclaimed: "agent",
            source: "default",
            filters: { requireDmarc: "off", allowFrom: [], requireSpf: "strict", rejectNoReply: true, maxBodyKb: 0 },
          },
        }
      );
    }
    if (method === "config.get") return { ok: true, payload: { hash: "hash-1" } };
    if (method === "config.patch") return options.patch ?? { ok: true, payload: {} };
    return connectedStatus();
  });
}

async function openTheAccountsPanel() {
  render(<Messaging />);
  const toggle = await screen.findByRole("button", { name: /email/i });
  fireEvent.click(toggle);
}

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockResolvedValue(connectedStatus());
});

describe("Communications inbound routing", () => {
  it("reads the account's inbound routing when its accounts are first shown", async () => {
    respond();
    await openTheAccountsPanel();

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("channels.inbound.get", { channel: "email", accountId: "support" }),
    );
  });

  it("shows the resolved policy and the filters that are switched on", async () => {
    respond();
    await openTheAccountsPanel();

    const select = (await screen.findByLabelText(/Messages no flow handles/i)) as HTMLSelectElement;
    expect(select.value).toBe("agent");
    // Only the filters actually set: an "off" tier, an empty list and a zero
    // are defaults and say nothing useful on a card.
    const summary = await screen.findByText(/filters:/i);
    expect(summary.textContent).toContain("rejectNoReply");
    expect(summary.textContent).toContain("requireSpf");
    expect(summary.textContent).not.toContain("requireDmarc");
    expect(summary.textContent).not.toContain("allowFrom");
    expect(summary.textContent).not.toContain("maxBodyKb");
  });

  it("writes the change as a config.patch pinned to the hash it just read", async () => {
    respond();
    await openTheAccountsPanel();

    const select = await screen.findByLabelText(/Messages no flow handles/i);
    fireEvent.change(select, { target: { value: "none" } });

    await waitFor(() =>
      expect(state.request).toHaveBeenCalledWith("config.patch", {
        raw: JSON.stringify({
          channels: { email: { accounts: { support: { inbound: { unclaimed: "none" } } } } },
        }),
        acknowledged_skills_loaded: true,
        baseHash: "hash-1",
      }),
    );
    await waitFor(() => expect(state.toastSuccess).toHaveBeenCalled());
  });

  it("surfaces a refused patch instead of pretending it saved", async () => {
    respond({ patch: { ok: false, payload: { message: "config changed under you" } } });
    await openTheAccountsPanel();

    const select = await screen.findByLabelText(/Messages no flow handles/i);
    fireEvent.change(select, { target: { value: "none" } });

    await waitFor(() => expect(state.toastError).toHaveBeenCalledWith(expect.stringContaining("config changed")));
    expect(state.toastSuccess).not.toHaveBeenCalled();
    expect((select as HTMLSelectElement).value).toBe("agent");
  });

  it("leaves the control disabled when the account's routing could not be read", async () => {
    respond({ inbound: { ok: false, payload: { message: "nope" } } });
    await openTheAccountsPanel();

    const select = (await screen.findByLabelText(/Messages no flow handles/i)) as HTMLSelectElement;
    expect(select.disabled).toBe(true);
  });
});
