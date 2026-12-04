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
  toastMessage: vi.fn(),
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
    message: (...args: unknown[]) => state.toastMessage(...args),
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

function channelDeclarations() {
  return {
    ok: true,
    payload: {
      channels: [
        {
          id: "telegram",
          label: "Telegram",
          addressing: { kind: "configured", fields: [{ key: "chat_id", label: "Chat ID" }], multiple: true },
          payload: { content: "full", markdown: true },
          answering: { modes: ["buttons", "native-reply"] },
          canUpdate: true,
          navigation: { openItem: false, openChat: false, openFreshChat: false },
          testable: true,
          availability: { ok: true },
        },
        {
          id: "email",
          label: "Email",
          addressing: { kind: "configured", fields: [{ key: "address", label: "Email" }], multiple: true },
          payload: { content: "full", markdown: false },
          answering: { modes: ["native-reply"] },
          canUpdate: false,
          navigation: { openItem: false, openChat: false, openFreshChat: false },
          testable: false,
          availability: { ok: true },
        },
      ],
    },
  };
}

function respondWith(testResult: unknown) {
  state.request.mockImplementation(async (method: string) => {
    if (method === "notifications.channels.list") return channelDeclarations();
    if (method === "operator.testChannel") return testResult;
    return connectedStatus();
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  state.request.mockImplementation(async (method: string) => {
    if (method === "notifications.channels.list") return channelDeclarations();
    return connectedStatus();
  });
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

  describe("when nobody gets the channel's alerts yet", () => {
    type Offer = { description: string; action: { label: string; onClick: () => void } };
    const offer = () => state.toastMessage.mock.calls.at(-1) as [string, Offer];

    function noTargetThen(allowEntries: Array<{ id: string; label?: string }>) {
      let targetSaved = false;
      state.request.mockImplementation(async (method: string, params?: unknown) => {
        if (method === "notifications.channels.list") return channelDeclarations();
        if (method === "operator.testChannel") {
          return targetSaved
            ? { ok: true, payload: { ok: true } }
            : { ok: true, payload: { ok: false, error: "no_target_configured" } };
        }
        if (method === "channel.allow.list") return { ok: true, payload: { channel: "telegram", entries: allowEntries } };
        if (method === "operator.setConfig") {
          targetSaved = true;
          return { ok: true, payload: params };
        }
        return connectedStatus();
      });
    }

    it("offers the one approved sender as the target, and tests again once chosen", async () => {
      noTargetThen([{ id: "123456789", label: "@someone" }]);
      render(<Messaging />);

      fireEvent.click(await screen.findByRole("button", { name: "Test Telegram" }));
      await waitFor(() => expect(state.toastMessage).toHaveBeenCalled());
      const [title, opts] = offer();
      expect(title).toBe("Telegram: nobody gets alerts here yet");
      expect(opts.action.label).toBe("Send to @someone");
      expect(state.toastError).not.toHaveBeenCalled();

      opts.action.onClick();
      await waitFor(() => expect(state.request).toHaveBeenCalledWith("operator.setConfig", {
        channels: { telegram: [{ chat_id: "123456789", label: "@someone" }] },
      }));
      await waitFor(() => expect(state.toastSuccess).toHaveBeenCalledWith("Telegram: test message sent"));
    });

    it("points at the Alerts page when it cannot tell who the operator is", async () => {
      noTargetThen([{ id: "1" }, { id: "2" }]);
      render(<Messaging />);

      fireEvent.click(await screen.findByRole("button", { name: "Test Telegram" }));
      await waitFor(() => expect(state.toastMessage).toHaveBeenCalled());
      expect(offer()[1].action.label).toBe("Open Alerts");
      expect(state.request).not.toHaveBeenCalledWith("operator.setConfig", expect.anything());
    });
  });

  it("offers no test on a channel the operator alert path cannot reach", async () => {
    render(<Messaging />);

    await screen.findByRole("button", { name: "Test Telegram" });
    expect(screen.queryByRole("button", { name: "Test Email" })).toBeNull();
  });

  it("offers no test until the channel is connected", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "notifications.channels.list") return channelDeclarations();
      return {
        ok: true,
        payload: {
          channelOrder: ["telegram"],
          channelLabels: { telegram: "Telegram" },
          channels: { telegram: { configured: false } },
          channelAccounts: { telegram: [] },
          channelDefaultAccountId: { telegram: "default" },
        },
      };
    });

    render(<Messaging />);

    await screen.findByRole("button", { name: "Set up Telegram" });
    expect(screen.queryByRole("button", { name: "Test Telegram" })).toBeNull();
  });

  it("reads testable from notifications.channels.list for any newly registered plugin channel (D11)", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "notifications.channels.list") {
        return {
          ok: true,
          payload: {
            channels: [
              {
                id: "carrier-pigeon",
                label: "Carrier Pigeon",
                addressing: { kind: "configured", fields: [{ key: "coop_id", label: "Coop ID" }], multiple: true },
                payload: { content: "full", markdown: false },
                answering: { modes: ["text-reply"] },
                canUpdate: false,
                navigation: { openItem: false, openChat: false, openFreshChat: false },
                testable: true,
                availability: { ok: true },
              },
            ],
          },
        };
      }
      return {
        ok: true,
        payload: {
          channelOrder: ["carrier-pigeon"],
          channelLabels: { "carrier-pigeon": "Carrier Pigeon" },
          channels: { "carrier-pigeon": { configured: true } },
          channelAccounts: {
            "carrier-pigeon": [{ accountId: "default", configured: true, connected: true }],
          },
          channelDefaultAccountId: { "carrier-pigeon": "default" },
        },
      };
    });

    render(<Messaging />);

    expect(await screen.findByRole("button", { name: "Test Carrier Pigeon" })).toBeInTheDocument();
  });
});
