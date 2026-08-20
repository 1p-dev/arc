/** @vitest-environment jsdom */

import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The login form's "your instance is still waking up" note.
 *
 * It promises that we keep trying to connect, but the reachability probe
 * behind it ran once, on mount: the note never cleared itself when the
 * instance came up, and never showed any sign of still working. Worse, the
 * form remounts on submit, and mount state started at the optimistic
 * "reachable", so the note blinked out and back in on every attempt -- moving
 * the button under it as it went.
 *
 * These cover the probe's schedule and the note's stability across a remount.
 */

const state = vi.hoisted(() => ({
  gatewayStatus: vi.fn(),
  status: "disconnected" as string,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ connect: vi.fn() }),
  useGatewayStatus: () => ({ status: state.status, error: null }),
}));

vi.mock("@/gateway/settings", () => ({
  saveConfig: vi.fn(),
  loadConfig: () => ({}),
  defaultConfig: { url: "", token: "", sessionKey: "", language: "" },
  normaliseUrl: (u: string) => u,
  resolveGatewayUrl: (u: string) => u,
  getEasyAuthUrl: () => "https://auth.example.test",
  isDirectMode: () => false,
}));

vi.mock("@/gateway/easyAuthApi", () => ({
  createEasyAuthApi: () => ({ gatewayStatus: state.gatewayStatus }),
}));

vi.mock("@/gateway/device-identity", () => ({
  loadOrCreateDeviceIdentity: async () => ({ deviceId: "device-1" }),
}));

import { SetupForm } from "@/components/setup/SetupForm";

const WAKING_NOTE = /Your instance is still waking up/;
const SLOW_NOTICE = /may be updating, or restarting/;

/** Let the in-flight probe promise settle. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  state.gatewayStatus.mockReset();
  state.status = "disconnected";
});

afterEach(() => {
  vi.useRealTimers();
});

describe("login form gateway probe", () => {
  it("keeps probing while the instance is waking, and clears the note when it comes up", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: false });

    render(<SetupForm />);
    await settle();

    expect(screen.getByText(WAKING_NOTE)).toBeInTheDocument();
    expect(state.gatewayStatus).toHaveBeenCalledTimes(1);

    // The note says we keep trying, so a probe must actually be scheduled.
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true });
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await settle();

    expect(state.gatewayStatus).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(WAKING_NOTE)).not.toBeInTheDocument();
  });

  it("stops probing once the instance is reachable", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true });

    render(<SetupForm />);
    await settle();

    expect(state.gatewayStatus).toHaveBeenCalledTimes(1);
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    await settle();

    // Reachable is the end state for a login page -- no idle polling.
    expect(state.gatewayStatus).toHaveBeenCalledTimes(1);
  });

  it("keeps checking after a probe that never answers, without claiming the instance is down", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: true });
    render(<SetupForm />).unmount();
    await settle();

    // Now the probe starts failing: a platform blip must not end the polling,
    // and must not invent a "waking up" diagnosis it did not learn.
    state.gatewayStatus.mockRejectedValue(new Error("network"));
    render(<SetupForm />);
    await settle();

    expect(screen.queryByText(WAKING_NOTE)).not.toBeInTheDocument();
    await act(async () => {
      vi.advanceTimersByTime(10_000);
    });
    await settle();
    expect(state.gatewayStatus).toHaveBeenCalledTimes(3);
  });

  it("holds the 'may be updating' line back for a few seconds, then fades it in", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: false });

    render(<SetupForm />);
    await settle();

    // A short wait is ordinary; leading with "may be updating, or restarting"
    // would worry someone whose instance was about to answer anyway.
    expect(screen.queryByText(SLOW_NOTICE)).not.toBeInTheDocument();
    // The spinner runs from the start, though -- that is the "still trying".
    expect(screen.getByText(/Checking your instance/)).toBeInTheDocument();

    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByText(SLOW_NOTICE)).toBeInTheDocument();
  });

  it("does not make you wait for the explanation again after a remount", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: false });

    const first = render(<SetupForm />);
    await settle();
    await act(async () => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.getByText(SLOW_NOTICE)).toBeInTheDocument();
    first.unmount();

    // Submitting remounts the form. The wait is measured from when it started,
    // not from this mount, so the explanation is there rather than earned
    // twice.
    render(<SetupForm />);
    await settle();
    expect(screen.getByText(SLOW_NOTICE)).toBeInTheDocument();
  });

  it("does not blink the note away when the form remounts", async () => {
    state.gatewayStatus.mockResolvedValue({ gatewayReachable: false });

    const first = render(<SetupForm />);
    await settle();
    expect(screen.getByText(WAKING_NOTE)).toBeInTheDocument();
    first.unmount();

    // Submitting remounts the form. The note has to be there on the very first
    // render -- before the fresh probe answers -- or it flashes out and back,
    // shoving the sign-in button down the page as it returns.
    render(<SetupForm />);
    expect(screen.getByText(WAKING_NOTE)).toBeInTheDocument();
    await settle();
    expect(screen.getByText(WAKING_NOTE)).toBeInTheDocument();
  });
});
