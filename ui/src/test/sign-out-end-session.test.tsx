/** @vitest-environment jsdom */

/**
 * Signing out of a platform-backed session (planning/platform-sign-in/PLAN.md,
 * "Logout"): after the local clear, the browser is sent to the auth server's
 * end-session URL the runtime answered with, so the platform session ends too
 * and the next sign-in asks for the password again. A password-backed session
 * answers no such URL, and nothing navigates.
 */

import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLATFORM_SIGNED_OUT_KEY } from "@/lib/platform-sign-in";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const disconnect = vi.fn();
  return {
    logout: vi.fn(),
    leave: vi.fn(),
    saveConfig: vi.fn(),
    clearAllDeviceTokens: vi.fn(),
    request,
    disconnect,
    gateway: { request, disconnect },
  };
});

vi.mock("@/gateway/hooks", () => ({ useGateway: () => state.gateway }));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
  loadConfig: () => ({ sidecarToken: "session-1" }), // secret-scan-ok: test fixture
  saveConfig: state.saveConfig,
  isDirectMode: () => false,
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({ logout: state.logout, revokeDevice: vi.fn() }),
}));

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "this-browser" }),
  clearAllDeviceTokens: state.clearAllDeviceTokens, // secret-scan-ok: a mocked function, not a token
}));

vi.mock("@/lib/platform-sign-in", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform-sign-in")>()),
  navigateTopLevel: state.leave,
}));

// The account menu is a Radix dropdown that jsdom cannot open; the card's
// own wiring is what this exercises, so the menu is one button.
vi.mock("@/components/sidebar/AccountMenuContent", () => ({
  AccountMenuContent: ({ onLogout }: { onLogout: () => void | Promise<void> }) => (
    <button type="button" onClick={() => void onLogout()}>
      Log out
    </button>
  ),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/RowActionsMenu", () => ({
  RowActionsContextMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  RowActionsDropdown: () => null,
}));

import { SidebarUserCard } from "@/components/sidebar/SidebarUserCard";
import Devices from "@/pages/Devices";

const END_SESSION = "https://auth.example.test/connect/logout?id_token_hint=x&post_logout_redirect_uri=https%3A%2F%2Finstance.example.test%2Flogin&state=s"; // secret-scan-ok: test fixture URL

function renderCard() {
  return render(
    <MemoryRouter>
      <SidebarUserCard
        drawer={false}
        userAvatar={<span>AE</span>}
        operatorName="Ada Example"
        trashCount={0}
        gateway={state.gateway as never}
        setEmptyTrashOpen={() => undefined}
        navigateAfterSidebarReveal={() => undefined}
      />
    </MemoryRouter>,
  );
}

async function renderDevices() {
  render(<Devices />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  window.sessionStorage.clear();
  state.logout.mockReset();
  state.leave.mockReset();
  state.saveConfig.mockReset();
  state.clearAllDeviceTokens.mockReset();
  state.disconnect.mockReset();
  state.request.mockReset();
  state.request.mockImplementation(async (method: string) => {
    if (method === "device.pair.list") {
      return {
        ok: true,
        payload: {
          paired: [
            {
              deviceId: "this-browser",
              displayName: "This browser",
              platform: "browser",
              roles: ["operator"],
              createdAtMs: Date.now() - 60_000,
              connected: true,
              tokens: { operator: { role: "operator", lastUsedAtMs: Date.now() } },
            },
          ],
          pending: [],
        },
      };
    }
    return { ok: true, payload: {} };
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Log out from the account menu", () => {
  it("clears locally first, then leaves for the auth server's end-session page", async () => {
    state.logout.mockResolvedValue({ message: "Logged out", endSessionUrl: END_SESSION });
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(state.leave).toHaveBeenCalledWith(END_SESSION));
    // The login page the auth server sends the tab back to must not leave again at once.
    expect(window.sessionStorage.getItem(PLATFORM_SIGNED_OUT_KEY)).toBe("1");
    expect(state.logout).toHaveBeenCalledTimes(1);
    expect(state.saveConfig).toHaveBeenCalledTimes(1);
    expect(state.clearAllDeviceTokens).toHaveBeenCalledTimes(1);
    expect(state.disconnect).toHaveBeenCalledTimes(1);
    // The leave is the last thing: the session here is gone before the tab goes.
    const order = [state.saveConfig, state.clearAllDeviceTokens, state.disconnect].map(
      (fn) => fn.mock.invocationCallOrder[0],
    );
    expect(Math.max(...order)).toBeLessThan(state.leave.mock.invocationCallOrder[0]);
  });

  it("stays put after a password-backed sign-out, which names no end-session page", async () => {
    state.logout.mockResolvedValue({ message: "Logged out" });
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(state.disconnect).toHaveBeenCalledTimes(1));
    expect(state.leave).not.toHaveBeenCalled();
  });

  it("stays put, and still clears, when the logout call fails or answers something odd", async () => {
    state.logout.mockRejectedValueOnce(new Error("offline"));
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(state.disconnect).toHaveBeenCalledTimes(1));
    expect(state.leave).not.toHaveBeenCalled();

    cleanup();
    state.disconnect.mockReset();
    state.logout.mockResolvedValueOnce({ endSessionUrl: "javascript:alert(1)" });
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    await waitFor(() => expect(state.disconnect).toHaveBeenCalledTimes(1));
    expect(state.leave).not.toHaveBeenCalled();
  });
});

describe("Sign out this browser on the Devices page", () => {
  it("forgets the pairing, clears locally, then leaves for the end-session page", async () => {
    state.logout.mockResolvedValue({ message: "Logged out", endSessionUrl: END_SESSION });
    await renderDevices();
    fireEvent.click(await screen.findByTitle("Sign out this browser"));

    await waitFor(() => expect(state.leave).toHaveBeenCalledWith(END_SESSION));
    expect(window.sessionStorage.getItem(PLATFORM_SIGNED_OUT_KEY)).toBe("1");
    expect(state.request).toHaveBeenCalledWith("device.pair.forget", { deviceId: "this-browser" });
    expect(state.clearAllDeviceTokens).toHaveBeenCalled();
    expect(state.saveConfig).toHaveBeenCalled();
    expect(state.disconnect).toHaveBeenCalled();
    expect(Math.max(state.saveConfig.mock.invocationCallOrder[0], state.disconnect.mock.invocationCallOrder[0])).toBeLessThan(
      state.leave.mock.invocationCallOrder[0],
    );
  });

  it("stays on the login screen after a password-backed sign-out", async () => {
    state.logout.mockResolvedValue({ message: "Logged out" });
    await renderDevices();
    fireEvent.click(await screen.findByTitle("Sign out this browser"));

    await waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(state.leave).not.toHaveBeenCalled();
  });
});
