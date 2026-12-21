/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler, startTransition, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  direct: false,
  gatewayStatus: vi.fn(),
  connect: vi.fn(),
  login: vi.fn(),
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
  isDirectMode: () => state.direct,
  sessionFrom: (response: { token: string }) => ({ sidecarToken: response.token }), // secret-scan-ok: test mock
}));

vi.mock("@/gateway/playerOneAuthApi", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/gateway/playerOneAuthApi")>();
  return {
    ...actual,
    createPlayerOneAuthApi: () => ({
      login: state.login,
      gatewayStatus: state.gatewayStatus,
    }),
  };
});

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "device-1" }),
}));

import { SetupForm, resetSignInMemoryForTests } from "@/components/setup/SetupForm";

beforeEach(() => {
  resetSignInMemoryForTests();
  state.direct = false;
  state.connect.mockReset();
  state.login.mockReset();
  state.gatewayStatus.mockReset();
  state.gatewayStatus.mockResolvedValue({
    gatewayReachable: true,
    signIn: { methods: ["password"] },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("SetupForm secret reveal state", () => {
  it("resets token reveal when switching from direct mode to password mode, with no text frame", async () => {
    const observedPasswordTypes: string[] = [];
    const recordPasswordCommit = () => {
      const input = document.querySelector<HTMLInputElement>("#login-password");
      if (input) {
        observedPasswordTypes.push(input.type);
      }
    };

    // Start in direct mode (no prior sign-in probe).
    state.direct = true;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-direct-to-password" onRender={recordPasswordCommit}>
          <SetupForm />
        </Profiler>
      </MemoryRouter>,
    );

    const tokenInput = screen.getByLabelText("Token") as HTMLInputElement;
    expect(tokenInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show token" }));
    expect(tokenInput.type).toBe("text");
    expect(screen.getByRole("button", { name: "Hide token" })).toBeInTheDocument();

    // Switch to Player One auth mode (password form).
    observedPasswordTypes.length = 0;
    state.direct = false;
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-direct-to-password" onRender={recordPasswordCommit}>
          <SetupForm />
        </Profiler>
      </MemoryRouter>,
    );

    const passwordInput = (await screen.findByLabelText("Password")) as HTMLInputElement;
    expect(passwordInput.type).toBe("password");
    expect(screen.getByRole("button", { name: "Show password" })).toBeInTheDocument();
    expect(observedPasswordTypes.length).toBeGreaterThan(0);
    expect(observedPasswordTypes).not.toContain("text");
  });

  it("never renders type=text for even one frame on an immediate mode switch in either direction or round-trip", async () => {
    const observedTokenTypes: string[] = [];
    const observedPasswordTypes: string[] = [];
    const recordCommit = () => {
      const tokenEl = document.querySelector<HTMLInputElement>("#gateway-token");
      if (tokenEl) {
        observedTokenTypes.push(tokenEl.type);
      }
      const passwordEl = document.querySelector<HTMLInputElement>("#login-password");
      if (passwordEl) {
        observedPasswordTypes.push(passwordEl.type);
      }
    };

    // Start in auth mode so signIn is already resolved (mode switches draw immediately without waiting).
    state.direct = false;
    const { rerender } = render(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-immediate-switch" onRender={recordCommit}>
          <SetupForm />
        </Profiler>
      </MemoryRouter>,
    );

    const passwordInput = (await screen.findByLabelText("Password")) as HTMLInputElement;
    expect(passwordInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show password" }));
    expect(passwordInput.type).toBe("text");

    // 1. Auth password -> direct token: token must start masked on frame 0.
    observedTokenTypes.length = 0;
    state.direct = true;
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-immediate-switch" onRender={recordCommit}>
          <SetupForm />
        </Profiler>
      </MemoryRouter>,
    );

    const tokenInput = screen.getByLabelText("Token") as HTMLInputElement;
    expect(tokenInput.type).toBe("password");
    expect(screen.getByRole("button", { name: "Show token" })).toBeInTheDocument();
    expect(observedTokenTypes.length).toBeGreaterThan(0);
    expect(observedTokenTypes).not.toContain("text");

    // 2. Direct token -> auth password (after revealing token): password must start masked on frame 0.
    fireEvent.click(screen.getByRole("button", { name: "Show token" }));
    expect(tokenInput.type).toBe("text");

    observedPasswordTypes.length = 0;
    state.direct = false;
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-immediate-switch" onRender={recordCommit}>
          <SetupForm />
        </Profiler>
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect((screen.getByLabelText("Password") as HTMLInputElement).type).toBe("password"),
    );
    expect(screen.getByRole("button", { name: "Show password" })).toBeInTheDocument();
    expect(observedPasswordTypes.length).toBeGreaterThan(0);
    expect(observedPasswordTypes).not.toContain("text");

    // 3. Returning to direct mode again must still start masked (prior token reveal was cleared).
    observedTokenTypes.length = 0;
    state.direct = true;
    rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-immediate-switch" onRender={recordCommit}>
          <SetupForm />
        </Profiler>
      </MemoryRouter>,
    );

    const reopenedInput = screen.getByLabelText("Token") as HTMLInputElement;
    expect(reopenedInput.type).toBe("password");
    expect(screen.getByRole("button", { name: "Show token" })).toBeInTheDocument();
    expect(observedTokenTypes.length).toBeGreaterThan(0);
    expect(observedTokenTypes).not.toContain("text");
  });

  it("keeps secret revealed when Show is clicked immediately after a mode switch before passive effects flush", async () => {
    let switchDirect!: (next: boolean) => void;
    let holdFrameOnce = false;
    function ModeHarness() {
      const [direct, setDirect] = useState(false);
      switchDirect = setDirect;
      state.direct = direct;
      return <SetupForm />;
    }
    const onRender = () => {
      // Simulate a >5 ms commit under load so React's scheduler yields before flushing
      // any passive effect scheduled by the mode switch.
      if (holdFrameOnce && document.querySelector("#gateway-token")) {
        holdFrameOnce = false;
        const end = performance.now() + 8;
        while (performance.now() < end) {
          // exceed React Scheduler's 5 ms frame yield threshold
        }
      }
    };

    render(
      <MemoryRouter initialEntries={["/"]}>
        <Profiler id="setup-passive-race" onRender={onRender}>
          <ModeHarness />
        </Profiler>
      </MemoryRouter>,
    );

    await screen.findByLabelText("Password");
    // Enter Node's Check phase so asyncWrapper's setTimeout(0) runs in Timers before
    // React's deferred setImmediate passive-effect flush (the phase inversion seen under load).
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });

    holdFrameOnce = true;
    const findPromise = screen.findByLabelText("Token");
    const mo = new MutationObserver(() => {
      if (document.querySelector("#gateway-token")) {
        mo.disconnect();
        void Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => {
            const end = performance.now() + 3;
            while (performance.now() < end) {
              // hold past the 1 ms timer threshold
            }
          });
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });

    try {
      startTransition(() => {
        switchDirect(true);
      });
      const tokenInput = (await findPromise) as HTMLInputElement;
      expect(tokenInput.type).toBe("password");
      fireEvent.click(screen.getByRole("button", { name: "Show token" }));
      expect(tokenInput.type).toBe("text");
      expect(screen.getByRole("button", { name: "Hide token" })).toBeInTheDocument();
    } finally {
      mo.disconnect();
    }
  });
});
