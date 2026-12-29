/** @vitest-environment jsdom */

/**
 * Signing out of a platform-backed session (private-repo/1p/plans/platform-sign-in/PLAN.md,
 * "Logout"): the browser is sent to the auth server's end-session URL the
 * runtime answered with, so the platform session ends too and the next
 * sign-in asks for the password again. A password-backed session answers no
 * such URL, and nothing navigates.
 *
 * The end-session leave must be the last top-level navigation of the logout
 * (#68). The local clear brings up the login page, and a platform-backed login
 * page leaves for the auth server's sign-in on its own; that later navigation
 * cancelled the end-session one, so the auth server's session survived and the
 * person was signed straight back in. Navigations are watched at
 * `location.assign` itself, so every leave the page makes is counted.
 */

import { useEffect, useState, type ReactNode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { watchTopLevelNavigation } from "./helpers/top-level-navigation";

const state = vi.hoisted(() => {
  const request = vi.fn();
  const disconnect = vi.fn();
  return {
    logout: vi.fn(),
    gatewayStatus: vi.fn(),
    leave: null as unknown as Mock<(url: string | URL) => void>,
    saveConfig: vi.fn(),
    clearAllDeviceTokens: vi.fn(),
    request,
    disconnect,
    gateway: { request, disconnect, connect: vi.fn() },
    /** Set by the stand-in gate: the local clear signs the app out. */
    onClear: null as null | (() => void),
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "disconnected", error: null }),
}));

vi.mock("@/gateway/settings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/settings")>()),
  getPlayerOneAuthUrl: () => "https://instance.example.test",
  loadConfig: () => ({ sidecarToken: "session-1" }), // secret-scan-ok: test fixture
  saveConfig: (...args: unknown[]) => {
    state.saveConfig(...args);
    state.onClear?.();
  },
  isDirectMode: () => false,
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/playerOneAuthApi")>()),
  createPlayerOneAuthApi: () => ({ logout: state.logout, revokeDevice: vi.fn(), gatewayStatus: state.gatewayStatus }),
}));

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "this-browser" }),
  clearAllDeviceTokens: state.clearAllDeviceTokens, // secret-scan-ok: a mocked function, not a token
}));

// The card's own wiring is what this exercises, so the account panel is one
// button that runs its Log out (account-panel.test.tsx has the real panel).
vi.mock("@/components/sidebar/account-panel/AccountPanel", () => ({
  AccountPanel: ({ onLogout }: { onLogout: () => void | Promise<void> }) => (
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

import { SidebarAccountSheet } from "@/components/sidebar/SidebarAccountSheet";
import { SetupForm, resetSignInMemoryForTests } from "@/components/setup/SetupForm";
import { defaultConfig } from "@/gateway/settings";
import { forgetEndSessionLeave } from "@/lib/platform-sign-in";
import Devices from "@/pages/Devices";

const END_SESSION = "https://auth.example.test/connect/logout?id_token_hint=x&post_logout_redirect_uri=https%3A%2F%2Finstance.example.test%2Flogin&state=s"; // secret-scan-ok: test fixture URL
const PLATFORM = { gatewayReachable: true, signIn: { methods: ["platform"], platform: { ready: true } } };
const PASSWORD = { gatewayReachable: true, signIn: { methods: ["password"] } };
const SIGN_IN_BUTTON = "Sign in with Player One";

function Card() {
  return (
    <SidebarAccountSheet
      drawer={false}
      userAvatar={<span>AE</span>}
      operatorName="Ada Example"
      operatorCardPath="/manage/contacts"
      gateway={state.gateway as never}
      onOpen={() => undefined}
    >
      <button type="button">Ada Example</button>
    </SidebarAccountSheet>
  );
}

function renderCard() {
  return render(
    <MemoryRouter>
      <Card />
    </MemoryRouter>,
  );
}

async function renderDevices() {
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

/**
 * Stands in for SetupGate around the signed-in app: once the local clear has
 * wiped the session, the app gives way to the login form, as the real gate
 * does. That login form is what left for the auth server's sign-in over the
 * end-session leave (#68).
 */
function SignedIn({ children }: { children: ReactNode }) {
  const [cleared, setCleared] = useState(false);
  useEffect(() => {
    state.onClear = () => setCleared(true);
    return () => {
      state.onClear = null;
    };
  }, []);
  return <MemoryRouter>{cleared ? <SetupForm /> : children}</MemoryRouter>;
}

async function renderSignedIn(app: ReactNode) {
  render(<SignedIn>{app}</SignedIn>);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

/** Give the login page time to hear how the instance signs in and, if it would, to leave for a sign-in. */
async function settleLoginPage() {
  await waitFor(() => expect(state.gatewayStatus).toHaveBeenCalled());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
}

beforeEach(() => {
  resetSignInMemoryForTests();
  forgetEndSessionLeave();
  state.leave = watchTopLevelNavigation();
  state.logout.mockReset();
  state.gatewayStatus.mockReset();
  state.gatewayStatus.mockResolvedValue(PLATFORM);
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
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  state.onClear = null;
});

describe("Log out from the account panel", () => {
  it("leaves for the auth server's end-session page, then clears locally while the page is still here", async () => {
    state.logout.mockResolvedValue({ message: "Logged out", endSessionUrl: END_SESSION });
    renderCard();
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(state.disconnect).toHaveBeenCalledTimes(1));
    expect(state.leave.mock.calls).toEqual([[END_SESSION]]);
    expect(state.logout).toHaveBeenCalledTimes(1);
    expect(state.saveConfig).toHaveBeenCalledTimes(1);
    expect(state.saveConfig).toHaveBeenCalledWith(defaultConfig);
    expect(state.clearAllDeviceTokens).toHaveBeenCalledTimes(1);
    // The leave goes first, so nothing the clear sets off can start after it.
    // The clear still runs: the page stays until the auth server answers.
    const clear = [state.saveConfig, state.clearAllDeviceTokens, state.disconnect].map(
      (fn) => fn.mock.invocationCallOrder[0],
    );
    expect(state.leave.mock.invocationCallOrder[0]).toBeLessThan(Math.min(...clear));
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
  it("forgets the pairing, leaves for the end-session page, then clears locally", async () => {
    state.logout.mockResolvedValue({ message: "Logged out", endSessionUrl: END_SESSION });
    await renderDevices();
    fireEvent.click(await screen.findByTitle("Sign out this browser"));

    await waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(state.leave.mock.calls).toEqual([[END_SESSION]]);
    expect(state.request).toHaveBeenCalledWith("device.pair.forget", { deviceId: "this-browser" });
    expect(state.clearAllDeviceTokens).toHaveBeenCalled();
    expect(state.saveConfig).toHaveBeenCalledWith(defaultConfig);
    expect(state.leave.mock.invocationCallOrder[0]).toBeLessThan(
      Math.min(state.saveConfig.mock.invocationCallOrder[0], state.disconnect.mock.invocationCallOrder[0]),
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

describe("the end-session page is the logout's last navigation (#68)", () => {
  it("from the account panel: the login page the clear brings up waits, and never leaves for a sign-in", async () => {
    state.logout.mockResolvedValue({ message: "Logged out", endSessionUrl: END_SESSION });
    await renderSignedIn(<Card />);
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await waitFor(() => expect(state.leave).toHaveBeenCalledWith(END_SESSION));
    // The instance answers that it is platform-backed, which on a plain visit
    // sends the page to the auth server's sign-in. Not this time.
    await settleLoginPage();
    expect(state.leave.mock.calls).toEqual([[END_SESSION]]);
    // Only the waiting icon while the page goes: no form, no button to press.
    expect(screen.getByRole("status", { name: "Signing you out" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: SIGN_IN_BUTTON })).toBeNull();
    expect(document.querySelector('[data-sign-in="required"]')).toBeNull();
    // No sign-in was even prepared: no verifier kept for a round trip.
    expect(window.sessionStorage.length).toBe(0);
    // And the session here was still wiped before the page goes.
    expect(state.saveConfig).toHaveBeenCalledWith(defaultConfig);
    expect(state.clearAllDeviceTokens).toHaveBeenCalledTimes(1);
  });

  it("from the Devices page: the same", async () => {
    state.logout.mockResolvedValue({ message: "Logged out", endSessionUrl: END_SESSION });
    await renderSignedIn(<Devices />);
    fireEvent.click(await screen.findByTitle("Sign out this browser"));

    await waitFor(() => expect(state.leave).toHaveBeenCalledWith(END_SESSION));
    await settleLoginPage();
    expect(state.leave.mock.calls).toEqual([[END_SESSION]]);
    expect(screen.getByRole("status", { name: "Signing you out" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: SIGN_IN_BUTTON })).toBeNull();
    expect(state.saveConfig).toHaveBeenCalledWith(defaultConfig);
  });

  it("a password-backed sign-out, with no end-session page, comes to the password form as before", async () => {
    state.gatewayStatus.mockResolvedValue(PASSWORD);
    state.logout.mockResolvedValue({ message: "Logged out" });
    await renderSignedIn(<Card />);
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    expect(await screen.findByLabelText("Username")).toBeInTheDocument();
    expect(state.leave).not.toHaveBeenCalled();
  });
});
