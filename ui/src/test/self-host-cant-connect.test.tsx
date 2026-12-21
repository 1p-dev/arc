/** @vitest-environment jsdom */

import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { GatewayModal } from "@/components/setup/GatewayModal";
import { SetupForm, resetSignInMemoryForTests } from "@/components/setup/SetupForm";
import { PlayerOneAuthNetworkError } from "@/gateway/playerOneAuthApi";
import { recordSelfHosted, resetSelfHostedForTests } from "@/lib/self-hosted";

function setDeployMeta(value: string | null) {
  document.querySelectorAll('meta[name="player-one-deploy"]').forEach((el) => el.remove());
  if (value !== null) {
    const meta = document.createElement("meta");
    meta.name = "player-one-deploy";
    meta.content = value;
    document.head.appendChild(meta);
  }
}

beforeEach(() => {
  setDeployMeta(null);
  resetSelfHostedForTests();
  resetSignInMemoryForTests();
  state.login.mockReset();
  state.connect.mockReset();
  state.gatewayStatus.mockReset();
  state.gatewayStatus.mockResolvedValue({ gatewayReachable: true });
});

afterEach(() => {
  setDeployMeta(null);
  resetSelfHostedForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("GatewayModal self-hosted vs hosted offline copy", () => {
  it("uses sentence case Establishing connection and keeps hosted update copy when not self-hosted", () => {
    render(<GatewayModal phase="error" error={new Error("connection closed unexpectedly")} />);

    expect(screen.getByRole("heading", { name: "Establishing connection" })).toBeInTheDocument();
    expect(screen.getByText("This is done automatically.")).toBeInTheDocument();
    expect(screen.getByText("Your installation is briefly away")).toBeInTheDocument();
    expect(screen.getByText(/an update is installing/i)).toBeInTheDocument();
    expect(screen.queryByText(/smoke-check\.sh/)).not.toBeInTheDocument();
  });

  it("shows plain offline copy with ./smoke-check.sh and drops the subtitle on a self-hosted install via meta tag", () => {
    setDeployMeta("compose");
    render(<GatewayModal phase="error" error={new Error("connection closed unexpectedly")} />);

    expect(screen.getByRole("heading", { name: "Establishing connection" })).toBeInTheDocument();
    expect(screen.queryByText("This is done automatically.")).not.toBeInTheDocument();
    expect(screen.getByText("Can't reach Arc's server")).toBeInTheDocument();
    expect(screen.getByText("./smoke-check.sh")).toBeInTheDocument();
    expect(screen.queryByText(/update is installing/i)).not.toBeInTheDocument();
  });

  it("detects self-hosted from remembered gateway-status even without the meta tag", () => {
    recordSelfHosted(true);
    render(<GatewayModal phase="error" error={new Error("Failed to fetch")} />);

    expect(screen.queryByText("This is done automatically.")).not.toBeInTheDocument();
    expect(screen.getByText("Can't reach Arc's server")).toBeInTheDocument();
    expect(screen.getByText("./smoke-check.sh")).toBeInTheDocument();
  });
});

describe("SetupForm slow-retry box on self-hosted vs hosted installs", () => {
  async function submitUnavailable() {
    state.login.mockRejectedValue(
      new PlayerOneAuthNetworkError("https://auth.example.test", "Failed to fetch"),
    );
    render(
      <MemoryRouter initialEntries={["/"]}>
        <SetupForm />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByLabelText("Username"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("Password"), { target: { value: "hunter2" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Sign in/ }));
    });
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
  }

  it("shows the smoke-check hint instead of updating copy when self-hosted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    state.gatewayStatus.mockResolvedValue({
      gatewayReachable: true,
      signIn: { methods: ["password"] },
      selfHosted: true,
    });

    await submitUnavailable();

    expect(screen.getByText("Can't reach Arc's server")).toBeInTheDocument();
    expect(screen.getByText("./smoke-check.sh")).toBeInTheDocument();
    expect(screen.queryByText(/may be updating, or restarting/i)).not.toBeInTheDocument();
  });

  it("keeps the updating/restarting slow-retry copy on hosted installs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    state.gatewayStatus.mockResolvedValue({
      gatewayReachable: true,
      signIn: { methods: ["password"] },
    });

    await submitUnavailable();

    expect(screen.getByText(/may be updating, or restarting/i)).toBeInTheDocument();
    expect(screen.queryByText(/smoke-check\.sh/)).not.toBeInTheDocument();
  });
});
