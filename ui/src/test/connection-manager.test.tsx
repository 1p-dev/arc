/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConnectionManager } from "@/components/setup/ConnectionManager";
import { useOfflineReadingMode } from "@/contexts/OfflineReadingModeContext";

const mocks = vi.hoisted(() => ({
  status: "connected",
  error: null as string | null,
  configured: true,
  loading: false,
  hasModels: true as boolean | null,
  gateway: {
    connect: vi.fn(),
    disconnect: vi.fn(),
  },
  toast: {
    warning: vi.fn(),
    dismiss: vi.fn(),
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => ({ status: mocks.status, error: mocks.error }),
}));

vi.mock("@/gateway/settings", () => ({
  isConfigured: () => mocks.configured,
  loadConfig: () => ({ url: "ws://example.test" }),
}));

vi.mock("@/components/setup/OnboardingGate", () => ({
  useReadiness: () => ({
    loading: mocks.loading,
    hasModels: mocks.hasModels,
  }),
}));

vi.mock("sonner", () => ({ Toaster: () => null, toast: mocks.toast }));

function settleConnectionCard(): void {
  act(() => {
    vi.advanceTimersByTime(500);
  });
}

function OfflineReadingModeProbe() {
  const active = useOfflineReadingMode();
  return <div data-testid="offline-reading-mode">{active ? "active" : "inactive"}</div>;
}

function connectionManagerElement() {
  return (
    <ConnectionManager>
      <OfflineReadingModeProbe />
    </ConnectionManager>
  );
}

function renderConnectionManager() {
  return render(connectionManagerElement());
}

describe("ConnectionManager", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.status = "connected";
    mocks.error = null;
    mocks.configured = true;
    mocks.loading = false;
    mocks.hasModels = true;
    mocks.gateway.connect.mockReset();
    mocks.gateway.disconnect.mockReset();
    mocks.toast.warning.mockReset();
    mocks.toast.dismiss.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("lets a user hide a post-connect outage card while keeping a persistent warning", () => {
    const view = renderConnectionManager();

    mocks.status = "reconnecting";
    view.rerender(connectionManagerElement());
    settleConnectionCard();

    expect(screen.getByRole("heading", { name: "Reconnecting" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Continue reading" }));

    expect(screen.queryByRole("heading", { name: "Reconnecting" })).not.toBeInTheDocument();
    expect(screen.getByTestId("offline-reading-mode")).toHaveTextContent("active");
    expect(screen.getByTestId("offline-viewport-frame")).toHaveClass(
      "pointer-events-none",
      "fixed",
      "inset-0",
      "z-[10000]",
      "border-[12px]",
      "border-destructive",
    );
    expect(mocks.toast.warning).toHaveBeenCalledWith(
      "Arc is currently offline",
      expect.objectContaining({
        id: "gateway-downtime",
        duration: Number.POSITIVE_INFINITY,
        dismissible: false,
        closeButton: false,
        description:
          "You can read this page, but links and actions will not work until Arc is back online.",
      }),
    );

    mocks.toast.dismiss.mockClear();
    mocks.status = "connected";
    view.rerender(connectionManagerElement());
    expect(mocks.toast.dismiss).toHaveBeenCalledWith("gateway-downtime");
    expect(screen.getByTestId("offline-reading-mode")).toHaveTextContent("inactive");
    expect(screen.queryByTestId("offline-viewport-frame")).not.toBeInTheDocument();

    mocks.status = "reconnecting";
    view.rerender(connectionManagerElement());
    settleConnectionCard();
    expect(screen.getByRole("button", { name: "Continue reading" })).toBeInTheDocument();
    expect(screen.getByTestId("offline-reading-mode")).toHaveTextContent("inactive");
    expect(screen.queryByTestId("offline-viewport-frame")).not.toBeInTheDocument();
  });

  it("keeps the card blocking when no usable page has been reached yet", () => {
    mocks.status = "connecting";
    mocks.loading = true;
    mocks.hasModels = null;

    renderConnectionManager();
    settleConnectionCard();

    expect(screen.getByRole("heading", { name: "Connecting" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue reading" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("dismisses an active connecting card immediately when a parallel auth refresh signs out", () => {
    mocks.status = "connecting";
    mocks.loading = true;
    mocks.hasModels = null;

    const view = renderConnectionManager();
    settleConnectionCard();
    expect(screen.getByRole("heading", { name: "Connecting" })).toBeInTheDocument();

    // Parallel POST /api/auth/refresh returned 401: config cleared and socket disconnected.
    mocks.configured = false;
    mocks.status = "disconnected";
    view.rerender(connectionManagerElement());

    expect(screen.queryByRole("heading", { name: "Connecting" })).not.toBeInTheDocument();
  });
});
