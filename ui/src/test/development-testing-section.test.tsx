import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  refresh: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  resources: {
    current: null as unknown,
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request }),
  useGatewayStatus: () => ({ status: "connected", error: null }),
  useFeatures: () => ({
    methods: [
      "system.resources.diskTestOverride.set",
      "system.resources.diskTestOverride.clear",
    ],
    events: [],
  }),
}));

vi.mock("@/monitors/hooks", () => ({
  useSystemResources: () => mocks.resources.current,
  refreshSystemResources: mocks.refresh,
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    error: mocks.toastError,
  },
}));

import { DevelopmentTestingSection } from "@/components/settings/DevelopmentTestingSection";

const safeguard = {
  active: true,
  episodeId: "disk-episode-1",
  enteredAtMs: 1_000,
  updatedAtMs: 2_000,
  recoverySamples: 0,
  triggerMounts: [],
};

const diskTestOverride = {
  active: true,
  freePercent: 0.5,
  updatedAtMs: 1_500,
  clearing: false,
};

const snapshot = {
  v: 1 as const,
  atMs: 2_000,
  state: "critical" as const,
  sampleIntervalMs: 2_000,
  cgroupMode: "v2" as const,
  memory: {
    currentBytes: 1,
    workingSetBytes: 1,
    limitBytes: 10,
    fraction: 0.1,
  },
  cpu: { percent: 1, throttledPercent: 0, cpuLimit: 1 },
  activity: { activeTasks: 0, queuedTasks: 0 },
  topProcesses: [],
  projectedMsToLimit: null,
  disk: {
    state: "critical" as const,
    atMs: 2_000,
    fraction: 0.995,
    mounts: [
      {
        path: "/data/state",
        label: "state",
        totalBytes: 100,
        freeBytes: 20,
        fraction: 0.8,
      },
      {
        path: "development-testing://disk-space-override",
        label: "development test override",
        totalBytes: 100,
        freeBytes: 0.5,
        fraction: 0.995,
      },
    ],
  },
  diskSafeguard: safeguard,
  diskTestOverride,
};

beforeEach(() => {
  mocks.request.mockReset();
  mocks.refresh.mockReset().mockResolvedValue(undefined);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  mocks.resources.current = {
    data: {
      available: true,
      stale: false,
      snapshot,
      agentsRunning: 0,
      diskSafeguard: safeguard,
      diskTestOverride,
      recent: [],
      lastReceivedAtMs: 2_000,
    },
    loading: false,
    error: null,
  };
});

describe("DevelopmentTestingSection", () => {
  it("separates real and effective disk state and explains the stop threshold", () => {
    render(<DevelopmentTestingSection />);

    expect(screen.getByText("20%")).toBeInTheDocument();
    expect(screen.getAllByText("0.5%").length).toBeGreaterThan(0);
    expect(screen.getByText("Active")).toBeInTheDocument();
    expect(screen.getByText(/Values at or below 1% exercise the real stop behaviour/i)).toBeInTheDocument();
    expect(screen.getByLabelText("Simulated free space")).toHaveValue(0.5);
    expect(screen.getByRole("button", { name: "Apply simulated free space" })).toHaveClass(
      "bg-destructive",
    );
  });

  it("requires explicit confirmation before applying a stop-level simulation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    render(<DevelopmentTestingSection />);

    fireEvent.click(screen.getByRole("button", { name: "Apply simulated free space" }));

    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("real low-disk stop behaviour"));
    expect(mocks.request).not.toHaveBeenCalled();
  });

  it("uses the gateway set and clear contracts and refreshes the shared monitor", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    mocks.request.mockImplementation(async (method: string) => ({
      ok: true,
      payload: {
        diskTestOverride:
          method === "system.resources.diskTestOverride.clear"
            ? { active: false, freePercent: null, updatedAtMs: null, clearing: false }
            : diskTestOverride,
        diskSafeguard:
          method === "system.resources.diskTestOverride.clear"
            ? { ...safeguard, active: false, episodeId: null }
            : safeguard,
        snapshot,
      },
    }));
    render(<DevelopmentTestingSection />);

    await waitFor(() => {
      expect(mocks.refresh).toHaveBeenCalledWith({ disk: true });
    });

    fireEvent.click(screen.getByRole("button", { name: "Apply simulated free space" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("system.resources.diskTestOverride.set", {
        freePercent: 0.5,
      });
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear disk simulation" }));
    await waitFor(() => {
      expect(mocks.request).toHaveBeenCalledWith("system.resources.diskTestOverride.clear", {});
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(3);
  });
});
