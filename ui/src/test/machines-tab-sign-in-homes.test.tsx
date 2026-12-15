import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  type HarnessesQuotaResponse,
  type HarnessesSignInsListResponse,
  type MachineQuotaSnapshot,
  type MachinesListResponse,
  useMachinesOverview,
} from "@/gateway/harnessManager";
import { GatewayContext } from "@/gateway/store";
import { MachinesTab } from "@/pages/admin/harnesses/MachinesTab";

/**
 * T-1215: one computer can hold several Antigravity sign-ins, one per agent home. The runtime answers one
 * `harnesses.signIns.list` entry per home (the account's own `default` store and `home:<name>` for a home of an
 * agent's own) and one `harnesses.quota.get` row per home with the same store id. The Machines tab draws each as its
 * own row, with its own email, quota and agents, from those wire shapes alone.
 */

const NOW = 1_800_000_000_000;
const NODE = "node-wsl";

function quotaAt(remainingPercent: number): MachineQuotaSnapshot {
  return {
    status: "ok",
    readAt: NOW - 60_000,
    observedAt: NOW - 60_000,
    groups: [
      {
        id: "gemini",
        name: "Gemini Models",
        buckets: [
          {
            id: "gemini-weekly",
            name: "Weekly",
            window: "weekly",
            remainingPercent,
            usedPercent: 100 - remainingPercent,
            remainingFraction: remainingPercent / 100,
          },
        ],
        minRemainingPercent: remainingPercent,
        holdingStarts: false,
      },
    ],
  };
}

const MACHINES: MachinesListResponse = {
  now: NOW,
  machines: [
    {
      name: "wsl-box",
      kind: "sidekick",
      nodeId: NODE,
      online: true,
      platform: "linux",
      setup: [],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    },
  ],
};

const SIGN_INS: HarnessesSignInsListResponse = {
  now: NOW,
  harness: "antigravity",
  signIns: [
    {
      id: "wsl-box:default",
      storeId: "default",
      harness: "antigravity",
      machine: "wsl-box",
      nodeId: NODE,
      storeKind: "default-posix",
      isolated: true,
      label: "Isolated store",
      signedIn: true,
      email: "first@example.com",
      probeStatus: "ok",
      agentIds: ["agy-own"],
      limitHitsToday: 0,
    },
    {
      id: "wsl-box:home:agy2-home",
      storeId: "home:agy2-home",
      harness: "antigravity",
      machine: "wsl-box",
      nodeId: NODE,
      storeKind: "default-posix",
      isolated: true,
      label: "Home ~/agy2-home",
      signedIn: true,
      email: "second@example.com",
      probeStatus: "ok",
      agentIds: ["agy-home"],
      limitHitsToday: 2,
    },
  ],
};

const QUOTA: HarnessesQuotaResponse = {
  harness: "antigravity",
  now: NOW,
  hold: { thresholdPercent: 10 },
  machines: [
    { nodeId: NODE, storeId: "default", displayName: "wsl-box", online: true, quota: quotaAt(81) },
    {
      nodeId: NODE,
      storeId: "home:agy2-home",
      displayName: "wsl-box (~/agy2-home)",
      online: true,
      quota: quotaAt(37),
    },
  ],
};

function makeGateway(quota: HarnessesQuotaResponse) {
  const answers: Record<string, unknown> = {
    "machines.list": MACHINES,
    "harnesses.signIns.list": SIGN_INS,
    "harnesses.quota.get": quota,
    "harnesses.overview.get": { now: NOW, coders: [], projects: [], availableMachines: [] },
    "agents.list": { agents: [] },
  };
  return {
    status: "connected",
    error: null,
    request: vi.fn(async (method: string) =>
      method in answers ? { ok: true, payload: answers[method] } : { ok: false, error: { message: `unknown method ${method}` } },
    ),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  } as never;
}

function MachinesFromWire() {
  const { data, loading, error, reload } = useMachinesOverview();
  return <MachinesTab data={data} loading={loading} error={error} reload={reload} />;
}

function renderMachines(quota: HarnessesQuotaResponse = QUOTA) {
  return render(
    <MemoryRouter>
      <GatewayContext.Provider value={makeGateway(quota)}>
        <MachinesFromWire />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

async function signInRow(id: string): Promise<HTMLElement> {
  return await waitFor(() => {
    const row = document.querySelector(`[data-machine-signin="${id}"]`) as HTMLElement | null;
    expect(row).toBeTruthy();
    return row as HTMLElement;
  });
}

describe("Machines tab with two Antigravity sign-in homes on one computer (T-1215)", () => {
  it("draws one row per home under the one computer, each with its own email, store label, quota and limit hits", async () => {
    renderMachines();
    const own = await signInRow("wsl-box:default");
    const home = await signInRow("wsl-box:home:agy2-home");

    const machineRows = document.querySelectorAll("[data-machine-row]");
    expect(machineRows).toHaveLength(1);
    expect(machineRows[0]?.contains(own)).toBe(true);
    expect(machineRows[0]?.contains(home)).toBe(true);

    expect(within(own).getByText("first@example.com")).toBeTruthy();
    expect(within(own).getByText("Isolated store")).toBeTruthy();
    expect(within(own).getByText("81% wk")).toBeTruthy();
    expect(own.textContent).toContain("0 limit hits today");

    expect(within(home).getByText("second@example.com")).toBeTruthy();
    expect(within(home).getByText("Home ~/agy2-home")).toBeTruthy();
    expect(within(home).getByText("37% wk")).toBeTruthy();
    expect(home.textContent).toContain("2 limit hits today");
    expect(home.textContent).not.toContain("81% wk");
  });

  it("re-signs in only the home its row names", async () => {
    renderMachines();
    const home = await signInRow("wsl-box:home:agy2-home");
    const button = home.querySelector('[data-signin-reauth="wsl-box:home:agy2-home"]');
    expect(button).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Sign in again/u })).toHaveLength(2);
  });
});
