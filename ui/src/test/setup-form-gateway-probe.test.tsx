/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Signing in when the instance is mid-restart.
 *
 * The old behaviour: one attempt, then a red "temporarily unavailable" alarm
 * telling you to contact support, and nothing waiting behind it -- the promise
 * that it "should connect automatically" was kept by nobody, and the instance
 * coming back did nothing until you clicked again. Pressing the button also
 * cleared the box first, so it blinked out and back on every try.
 *
 * Now: the button keeps spinning, the sign-in retries on a timer, and a calm
 * explanation fades in once the wait is long enough to look stuck.
 */

const state = vi.hoisted(() => ({
  login: vi.fn(),
  gatewayStatus: vi.fn(),
  connect: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ connect: state.connect }),
  useGatewayStatus: () => ({ status: "disconnected", error: null }),
}));

vi.mock("@/gateway/settings", () => ({
  saveConfig: vi.fn(),
  loadConfig: () => ({}),
  defaultConfig: { url: "", token: "", sessionKey: "", language: "" },
  normaliseUrl: (u: string) => u,
  resolveGatewayUrl: (u: string) => u,
  getPlayerOneAuthUrl: () => "https://auth.example.test",
  isDirectMode: () => false,
  sessionFrom: (response: { token: string }) => ({ sidecarToken: response.token }), // secret-scan-ok: test mock
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/playerOneAuthApi")>();
  return {
    ...actual,
    createPlayerOneAuthApi: () => ({ login: state.login, gatewayStatus: state.gatewayStatus }),
  };
});

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "device-1" }),
}));

import { PlayerOneAuthNetworkError } from "@/gateway/playerOneAuthApi";
import { SetupForm, resetSignInMemoryForTests } from "@/components/setup/SetupForm";

const RECONNECTING = /may be updating, or restarting/;
// The instance-away notice (setupErrors INSTANCE_UNAVAILABLE), matched by its title.
const ALARM = /briefly away/;

function unavailable() {
  return new PlayerOneAuthNetworkError("https://auth.example.test", "Failed to fetch");
}

// The form reads the router's location (it is `/login` that finishes a
// platform sign-in), so it needs one above it, as the app's BrowserRouter is.
function renderForm() {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <SetupForm />
    </MemoryRouter>,
  );
}

/** Fill the form and press Sign in. The form is drawn once the probe has answered. */
async function signIn() {
  fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "admin" } });
  fireEvent.change(screen.getByLabelText("Password"), { target: { value: "hunter2" } });
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));
  });
}

function submitButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: /Sign in|Connecting/ }) as HTMLButtonElement;
}

function spinning(): boolean {
  return submitButton().querySelector(".animate-spin") !== null;
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  resetSignInMemoryForTests();
  state.login.mockReset();
  state.connect.mockReset();
  state.gatewayStatus.mockReset();
  state.gatewayStatus.mockResolvedValue({ gatewayReachable: true });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("signing in while the installation is unavailable", () => {
  it("keeps the button spinning and retries on a timer", async () => {
    state.login.mockRejectedValue(unavailable());

    renderForm();
    await signIn();

    expect(state.login).toHaveBeenCalledTimes(1);
    // The button does not fall idle between attempts: from where the operator
    // sits this is one continuous act of connecting.
    expect(spinning()).toBe(true);
    expect(submitButton()).toBeDisabled();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(state.login).toHaveBeenCalledTimes(2);
    expect(spinning()).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(state.login).toHaveBeenCalledTimes(3);
  });

  it("stops retrying and connects once the installation answers", async () => {
    state.login
      .mockRejectedValueOnce(unavailable())
      .mockResolvedValue({ gatewayUrl: "wss://gw.example.test", token: "t" });

    renderForm();
    await signIn();
    expect(state.connect).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    expect(state.connect).toHaveBeenCalledTimes(1);

    // No further attempts once it is through.
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(state.login).toHaveBeenCalledTimes(2);
  });

  it("holds the explanation back, then fades in the calm one rather than the alarm", async () => {
    state.login.mockRejectedValue(unavailable());

    renderForm();
    await signIn();

    // A couple of seconds of spinning is ordinary and explains itself.
    expect(screen.queryByText(RECONNECTING)).not.toBeInTheDocument();
    expect(screen.queryByText(ALARM)).not.toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });

    expect(screen.getByText(RECONNECTING)).toBeInTheDocument();
    // Never the destructive "contact support" box: nothing is broken, and the
    // instance is coming back on its own.
    expect(screen.queryByText(ALARM)).not.toBeInTheDocument();
  });

  it("still reports a wrong password at once, and does not retry it", async () => {
    const { PlayerOneAuthHttpError } = await import("@/gateway/playerOneAuthApi");
    state.login.mockRejectedValue(new PlayerOneAuthHttpError(401, "Unauthorized", null, "Unauthorized"));

    renderForm();
    await signIn();

    expect(screen.getByText(/Invalid username or password/)).toBeInTheDocument();
    expect(spinning()).toBe(false);

    // Time cannot fix a bad password, so nothing hammers it.
    await act(async () => {
      vi.advanceTimersByTime(30_000);
    });
    expect(state.login).toHaveBeenCalledTimes(1);
  });
});
