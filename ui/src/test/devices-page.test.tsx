/** @vitest-environment jsdom */

/**
 * The Devices page after the 2026-09-12 ruling: pairing requests are approved
 * from the page (replacing the old pairing when the same machine comes back),
 * housekeeping forgets a device while revoking is the explicit ban, stale rows
 * say so and can be tidied in one go, and namesakes can be told apart and
 * renamed.
 */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const DAY_MS = 24 * 60 * 60 * 1000;

interface ListPayload {
  paired?: unknown[];
  pending?: unknown[];
  phoneControl?: {
    armed: true;
    group?: "camera" | "screen" | "writes" | "all";
    armedAtMs: number;
    expiresAtMs: number | null;
    armedCommands: string[];
  };
}

const state = vi.hoisted(() => {
  const request = vi.fn();
  const disconnect = vi.fn();
  // One stable object, as the real gateway context is: a fresh one per render
  // would re-arm the page's load effect on every commit.
  return { list: { paired: [], pending: [] } as ListPayload, request, disconnect, gateway: { request, disconnect } };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "this-browser" }),
  clearAllDeviceTokens: vi.fn(),
}));

vi.mock("@/gateway/settings", () => ({
  loadConfig: () => ({ sidecarToken: "" }),
  saveConfig: vi.fn(),
  defaultConfig: {},
  getPlayerOneAuthUrl: () => "https://auth.example",
  isDirectMode: () => true,
}));

vi.mock("@/gateway/playerOneAuthApi", () => ({
  createPlayerOneAuthApi: () => ({ revokeDevice: vi.fn(), logout: vi.fn() }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The real menus are Radix portals driven by pointer events; jsdom cannot open
// them. Render each action as a plain button so the page's own wiring is what
// the test exercises.
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  RowActionsDropdown: ({ items }: { items: { key: string; label: string; onSelect?: () => void }[] }) => (
    <>
      {items.map((item) => (
        <button key={item.key} data-testid={`row-action-${item.key}`} onClick={() => item.onSelect?.()}>
          {item.label}
        </button>
      ))}
    </>
  ),
}));

import { toast } from "sonner";
import Devices from "@/pages/Devices";
import { useAssistDefinition } from "@/site-assist/SiteAssistContext";

function pairedDevice(overrides: Record<string, unknown> = {}) {
  return {
    deviceId: "laptop-1234567890",
    displayName: "Work laptop",
    platform: "macOS",
    roles: ["operator"],
    createdAtMs: Date.now() - DAY_MS,
    connected: true,
    tokens: { operator: { role: "operator", lastUsedAtMs: Date.now() } },
    ...overrides,
  };
}

function pendingRequest(overrides: Record<string, unknown> = {}) {
  return {
    requestId: "req-1",
    deviceId: "new-device-abcdefgh",
    displayName: "Studio Mac",
    platform: "macOS",
    hardware: "Mac mini M2",
    ts: Date.now() - 60_000,
    ...overrides,
  };
}

async function renderPage() {
  render(
    <MemoryRouter>
      <Devices />
    </MemoryRouter>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** The gateway params the page sent for a method, or undefined if it never did. */
function callParams(method: string): unknown {
  return state.request.mock.calls.find((call) => call[0] === method)?.[1];
}

describe("Devices page: what the assistant is told", () => {
  it("covers the page as partial: an agent lists, renames and forgets Sidekick devices with the nodes tool", async () => {
    state.list = { paired: [], pending: [] };
    state.request.mockReset();
    state.request.mockResolvedValue({ ok: true, payload: state.list });
    await renderPage();
    const definition = vi.mocked(useAssistDefinition).mock.calls[0]?.[0];
    expect(definition?.coverage.level).toBe("partial");
    expect(definition?.coverage.notes).toContain("`oc_nodes`");
    expect(definition?.coverage.notes).toContain("rename");
    expect(definition?.coverage.notes).not.toContain("no agent action");
    cleanup();
  });
});

describe("Devices page", () => {
  beforeEach(() => {
    state.list = { paired: [], pending: [] };
    state.request.mockReset();
    state.request.mockImplementation(async (method: string) => {
      if (method === "device.pair.list") return { ok: true, payload: state.list };
      if (method === "device.pair.forgetStale") {
        return { ok: true, payload: { forgotten: ["laptop-1234567890"] } };
      }
      if (method === "device.pair.approve") return { ok: true, payload: { replaced: [] } };
      return { ok: true, payload: {} };
    });
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  describe("pending requests", () => {
    it("stays out of the way when nothing is waiting", async () => {
      state.list = { paired: [pairedDevice()], pending: [] };
      await renderPage();
      expect(screen.queryByText(/Pending requests/)).toBeNull();
    });

    it("shows a plain request with its hardware, and approves it", async () => {
      state.list = { paired: [], pending: [pendingRequest()] };
      await renderPage();

      expect(screen.getByText("Pending requests (1)")).toBeInTheDocument();
      expect(screen.getByText("Studio Mac")).toBeInTheDocument();
      expect(screen.getByText("macOS · Mac mini M2")).toBeInTheDocument();
      expect(screen.getByText(/asked 1m ago/)).toBeInTheDocument();
      expect(screen.queryByText(/new install/)).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Approve" }));
      await waitFor(() => expect(callParams("device.pair.approve")).toEqual({ requestId: "req-1" }));
    });

    it("offers to replace the old pairing when the machine is already known", async () => {
      state.list = {
        paired: [],
        pending: [
          pendingRequest({
            sameMachineAs: ["laptop-1234567890"],
            sameMachineAsNames: ["Work laptop"],
          }),
        ],
      };
      await renderPage();

      expect(screen.getByText("Same machine as Work laptop, new install")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Approve and replace Work laptop" }));
      await waitFor(() =>
        expect(callParams("device.pair.approve")).toEqual({ requestId: "req-1", replace: true }),
      );
    });

    it("can approve a known machine as a separate device instead", async () => {
      state.list = {
        paired: [],
        pending: [
          pendingRequest({
            sameMachineAs: ["laptop-1234567890"],
            sameMachineAsNames: ["Work laptop"],
          }),
        ],
      };
      await renderPage();

      fireEvent.click(screen.getByRole("button", { name: "Approve as a new device" }));
      await waitFor(() =>
        expect(callParams("device.pair.approve")).toEqual({ requestId: "req-1", replace: false }),
      );
    });

    it("rejects a request by its request id", async () => {
      state.list = { paired: [], pending: [pendingRequest()] };
      await renderPage();

      fireEvent.click(screen.getByRole("button", { name: "Reject" }));
      await waitFor(() => expect(callParams("device.pair.reject")).toEqual({ requestId: "req-1" }));
    });

    it("picks up a request that arrives while the page is open", async () => {
      vi.useFakeTimers();
      state.list = { paired: [], pending: [] };
      render(
        <MemoryRouter>
          <Devices />
        </MemoryRouter>,
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.queryByText(/Pending requests/)).toBeNull();

      state.list = { paired: [], pending: [pendingRequest()] };
      await act(async () => {
        vi.advanceTimersByTime(15_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(screen.getByText("Pending requests (1)")).toBeInTheDocument();
    });
  });

  describe("forget and revoke", () => {
    it("forgets by default, explaining that the computer can pair again", async () => {
      state.list = { paired: [pairedDevice()], pending: [] };
      await renderPage();

      fireEvent.click(screen.getByRole("button", { name: "Forget Work laptop" }));
      await waitFor(() =>
        expect(callParams("device.pair.forget")).toEqual({ deviceId: "laptop-1234567890" }),
      );
      expect(window.confirm).toHaveBeenCalledWith(
        expect.stringContaining("This computer can pair again with the same identity"),
      );
      expect(state.request.mock.calls.some((call) => call[0] === "device.pair.remove")).toBe(false);
    });

    it("revokes only when asked for it, and says it is a permanent ban", async () => {
      state.list = { paired: [pairedDevice()], pending: [] };
      await renderPage();

      fireEvent.click(screen.getByTestId("row-action-revoke"));
      await waitFor(() =>
        expect(callParams("device.pair.remove")).toEqual({ deviceId: "laptop-1234567890" }),
      );
      expect(callParams("device.token.revoke")).toEqual({
        deviceId: "laptop-1234567890",
        role: "operator",
      });
      expect(window.confirm).toHaveBeenCalledWith(
        expect.stringContaining("Bans this device identity for good"),
      );
      expect(state.request.mock.calls.some((call) => call[0] === "device.pair.forget")).toBe(false);
    });
  });

  describe("stale devices", () => {
    it("notes how long a row has been unseen and forgets the stale ones together", async () => {
      state.list = {
        paired: [
          pairedDevice({
            connected: false,
            stale: true,
            lastConnectedAtMs: Date.now() - 30 * DAY_MS,
            tokens: {},
          }),
        ],
        pending: [],
      };
      await renderPage();

      expect(screen.getByText("not seen for 30 days")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /Forget stale devices \(1\)/ }));
      await waitFor(() => expect(callParams("device.pair.forgetStale")).toEqual({}));
      expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining("Forget 1 stale device?"));
    });

    it("says so when a device has never connected, and never marks a connected one stale", async () => {
      state.list = {
        paired: [
          pairedDevice({ deviceId: "never-connected-1", displayName: "Spare", connected: false, stale: true, tokens: {}, createdAtMs: undefined }),
          pairedDevice(),
        ],
        pending: [],
      };
      await renderPage();

      expect(screen.getByText("never connected")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Forget stale devices \(1\)/ })).toBeEnabled();
    });
  });

  describe("names", () => {
    it("shows the device's label in place of the machine name", async () => {
      state.list = { paired: [pairedDevice({ label: "Kitchen iMac" })], pending: [] };
      await renderPage();

      expect(screen.getByText("Kitchen iMac")).toBeInTheDocument();
      expect(screen.queryByText("Work laptop")).toBeNull();
    });

    it("renames a device, and clears the name back to the machine's own", async () => {
      state.list = { paired: [pairedDevice()], pending: [] };
      await renderPage();

      fireEvent.click(screen.getByTestId("row-action-rename"));
      const input = screen.getByLabelText("Name for Work laptop");
      fireEvent.change(input, { target: { value: "Kitchen iMac" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() =>
        expect(callParams("device.pair.rename")).toEqual({
          deviceId: "laptop-1234567890",
          label: "Kitchen iMac",
        }),
      );

      cleanup();
      state.request.mockClear();
      state.list = { paired: [pairedDevice({ label: "Kitchen iMac" })], pending: [] };
      await renderPage();
      fireEvent.click(screen.getByTestId("row-action-rename"));
      const second = screen.getByLabelText("Name for Kitchen iMac");
      fireEvent.change(second, { target: { value: "  " } });
      fireEvent.keyDown(second, { key: "Enter" });

      await waitFor(() =>
        expect(callParams("device.pair.rename")).toEqual({
          deviceId: "laptop-1234567890",
          label: "",
        }),
      );
    });

    // Another device may show the machine's own name, and then the runtime
    // numbers it: the toast says the name the device ended up with.
    it("says the name a cleared device now has when the runtime numbered it", async () => {
      state.list = { paired: [pairedDevice({ label: "Kitchen iMac" })], pending: [] };
      const listing = state.request.getMockImplementation();
      state.request.mockImplementation(async (method: string, params?: unknown) =>
        method === "device.pair.rename"
          ? { ok: true, payload: { deviceId: "laptop-1234567890", label: "Work laptop (2)" } }
          : listing?.(method, params),
      );
      await renderPage();

      fireEvent.click(screen.getByTestId("row-action-rename"));
      const input = screen.getByLabelText("Name for Kitchen iMac");
      fireEvent.change(input, { target: { value: "" } });
      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() => expect(vi.mocked(toast.success)).toHaveBeenCalledWith("Renamed to Work laptop (2)"));
    });
  });

  it("marks a connected device", async () => {
    state.list = {
      paired: [pairedDevice(), pairedDevice({ deviceId: "other-9", displayName: "Old tower", connected: false, tokens: {} })],
      pending: [],
    };
    await renderPage();

    const connected = screen.getByText("Connected");
    expect(connected).toHaveAttribute("title", "Connected now");
  });

  it("shows push not set up on this installation when a device's push family is off", async () => {
    state.list = {
      paired: [
        pairedDevice({ deviceId: "phone-off", displayName: "iPhone", pushStatus: "not-configured" }),
        pairedDevice({ deviceId: "phone-ready", displayName: "Pixel", pushStatus: "ready" }),
        pairedDevice({ deviceId: "laptop-1", displayName: "Laptop" }),
      ],
      pending: [],
    };
    await renderPage();

    expect(screen.getAllByText("push not set up on this installation")).toHaveLength(1);
  });

  it("shows unlocked phone controls in plain words with a button to lock them", async () => {
    state.list = {
      paired: [pairedDevice()],
      pending: [],
      phoneControl: {
        armed: true,
        group: "writes",
        armedAtMs: Date.now() - 60_000,
        expiresAtMs: Date.now() + 9 * 60_000,
        armedCommands: ["calendar.add", "contacts.add", "reminders.add", "sms.send"],
      },
    };
    await renderPage();

    expect(screen.getByText("Phone controls are unlocked")).toBeInTheDocument();
    expect(
      screen.getByText(/add calendar entries, contacts and reminders, and send texts/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/sms\.send/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Lock phone controls" }));
    await waitFor(() => expect(callParams("device.phoneControl.lock")).toEqual({}));
  });

  it("lists linked chats and wider command permissions in plain words with undo actions", async () => {
    state.list = { paired: [pairedDevice()], pending: [] };
    const baseImpl = state.request.getMockImplementation();
    state.request.mockImplementation(async (method: string, params?: unknown) => {
      if (method === "sessions.bindings.list") {
        return {
          ok: true,
          payload: {
            bindings: [
              {
                channel: "telegram",
                accountId: "default",
                conversationId: "1001:topic:42",
                targetSessionKey: "agent:main:main",
                targetKind: "subagent",
                boundBy: "999999",
                boundAt: Date.now() - 3_600_000,
                isOwnerBound: false,
                isKnownNonOwner: true,
                targetsMain: true,
                indefinite: true,
              },
              {
                channel: "telegram",
                accountId: "default",
                conversationId: "1001:topic:43",
                targetSessionKey: "agent:main:main",
                targetKind: "subagent",
                boundAt: Date.now() - 3_600_000,
                isOwnerBound: false,
                isKnownNonOwner: false,
                targetsMain: true,
                indefinite: false,
              },
            ],
          },
        };
      }
      if (method === "sessions.execOverrides.list") {
        return {
          ok: true,
          payload: {
            overrides: [
              {
                agentId: "main",
                sessionKey: "agent:main:telegram:direct:999",
                execHost: "gateway",
                execSecurity: "full",
                execAsk: "off",
                loosened: true,
              },
            ],
          },
        };
      }
      if (method === "agents.list") {
        return {
          ok: true,
          payload: {
            agents: [{ id: "main", name: "Assistant" }],
          },
        };
      }
      if (method === "sessions.list") {
        return {
          ok: true,
          payload: {
            sessions: [
              { key: "agent:main:telegram:direct:999", title: "Telegram chat with Alex" },
            ],
          },
        };
      }
      return baseImpl?.(method, params);
    });
    await renderPage();

    expect(screen.getByText("Linked chats and command permissions")).toBeInTheDocument();
    expect(screen.getByText("Telegram topic #42")).toBeInTheDocument();
    expect(screen.getByText("Telegram topic #43")).toBeInTheDocument();
    // Only the tie with a named channel owner and a different recorded setter shows the badge.
    expect(screen.getAllByText("Set by another person")).toHaveLength(1);
    expect(screen.getAllByText(/Tied to Assistant main chat/)).toHaveLength(2);
    expect(screen.getByText("Telegram chat with Alex")).toBeInTheDocument();
    expect(screen.getByText("Can run commands without asking on this computer")).toBeInTheDocument();
    expect(screen.queryByText(/agent:main:/)).toBeNull();
    expect(screen.queryByText(/host=gateway/)).toBeNull();

    fireEvent.click(screen.getAllByRole("button", { name: "Unlink" })[0]!);
    await waitFor(() =>
      expect(callParams("sessions.bindings.unbind")).toEqual({
        channel: "telegram",
        accountId: "default",
        conversationId: "1001:topic:42",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Reset permissions" }));
    await waitFor(() =>
      expect(callParams("sessions.patch")).toEqual({
        key: "agent:main:telegram:direct:999",
        execHost: null,
        execSecurity: null,
        execAsk: null,
        execNode: null,
      }),
    );
  });
});
