import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

const toastMock = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));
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
 * One computer can hold several Antigravity sign-ins, one per agent home. The runtime answers one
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

/** `harnesses.pool.get` on a computer with its own home and one sign-in home: one row per sign-in. */
const POOL_VIEW = {
  harness: "antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: NODE,
  machines: [
    {
      nodeId: NODE,
      displayName: "wsl-box",
      online: true,
      signedIn: true,
      quotaState: "ready",
      activeSessions: 1,
      staleSessions: 0,
    },
    {
      nodeId: NODE,
      home: "agy2-home",
      displayName: "wsl-box (~/agy2-home)",
      online: true,
      signedIn: true,
      quotaState: "ready",
      activeSessions: 2,
      staleSessions: 0,
    },
  ],
};

function makeGateway(quota: HarnessesQuotaResponse, options: { machinesList?: boolean; signIns?: HarnessesSignInsListResponse } = {}) {
  const answers: Record<string, unknown> = {
    ...(options.machinesList === false ? {} : { "machines.list": MACHINES }),
    "harnesses.signIns.list": options.signIns ?? SIGN_INS,
    "harnesses.quota.get": quota,
    "harnesses.overview.get": { now: NOW, coders: [], projects: [], availableMachines: [] },
    "harnesses.pool.get": POOL_VIEW,
    "agents.list": { agents: [] },
  };
  return {
    status: "connected",
    error: null,
    request: vi.fn(async (method: string, params?: { storeId?: string }) => {
      if (method === "harnesses.signIns.reauth") {
        // The runtime's own answer (`machine-sign-in-reauth.ts`): it names the computer and the store id only.
        const storeId = params?.storeId ?? "default";
        return {
          ok: true,
          payload: {
            ok: true,
            status: "started",
            machine: "wsl-box",
            nodeId: NODE,
            storeId,
            message: `Opened browser sign-in for Antigravity CLI (${storeId}) on wsl-box. Complete sign-in there to refresh status.`,
          },
        };
      }
      return method in answers
        ? { ok: true, payload: answers[method] }
        : { ok: false, error: { message: `unknown method ${method}` } };
    }),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  } as never;
}

function MachinesFromWire() {
  const { data, loading, error, reload } = useMachinesOverview();
  return <MachinesTab data={data} loading={loading} error={error} reload={reload} />;
}

function renderMachines(quota: HarnessesQuotaResponse = QUOTA, options: { machinesList?: boolean; signIns?: HarnessesSignInsListResponse } = {}) {
  return render(
    <MemoryRouter>
      <GatewayContext.Provider value={makeGateway(quota, options)}>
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

describe("Machines tab with two Antigravity sign-in homes on one computer", () => {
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
    expect(within(own).getByText("81% left this week")).toBeTruthy();
    expect(own.textContent).not.toContain("limit hit");

    expect(within(home).getByText("second@example.com")).toBeTruthy();
    expect(within(home).getByText("Home ~/agy2-home")).toBeTruthy();
    expect(within(home).getByText("37% left this week")).toBeTruthy();
    expect(home.textContent).toContain("2 limit hits today");
    expect(home.textContent).not.toContain("81% left this week");
  });

  it("names a plan that comes as a code", async () => {
    const [own, ...others] = SIGN_INS.signIns;
    renderMachines(QUOTA, { signIns: { ...SIGN_INS, signIns: [{ ...own!, plan: "ultra-lite" }, ...others] } });
    expect((await signInRow("wsl-box:default")).textContent).toContain("Ultra Lite");
  });

  it("re-signs in only the home its row names", async () => {
    renderMachines();
    const home = await signInRow("wsl-box:home:agy2-home");
    const button = home.querySelector('[data-signin-reauth="wsl-box:home:agy2-home"]');
    expect(button).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /Sign in again/u })).toHaveLength(2);
  });

  it("names the home in the toast when a sign-in home's row signs in again", async () => {
    toastMock.success.mockClear();
    renderMachines();
    const home = await signInRow("wsl-box:home:agy2-home");
    fireEvent.click(home.querySelector('[data-signin-reauth="wsl-box:home:agy2-home"]') as HTMLElement);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1));
    expect(toastMock.success).toHaveBeenCalledWith(
      "Sign-in started on wsl-box (~/agy2-home). Complete it in the browser there.",
    );
  });

  it("keeps the runtime's toast for the account's own home", async () => {
    toastMock.success.mockClear();
    renderMachines();
    const own = await signInRow("wsl-box:default");
    fireEvent.click(own.querySelector('[data-signin-reauth="wsl-box:default"]') as HTMLElement);
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledTimes(1));
    expect(toastMock.success).toHaveBeenCalledWith(
      "Opened browser sign-in for Antigravity CLI (default) on wsl-box. Complete sign-in there to refresh status.",
    );
  });
});

describe("Machines tab fallback (no machines.list) with two sign-in homes on one computer", () => {
  it("draws a row per home, renders no default-machine tag or picker, and counts the machine once", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      renderMachines(QUOTA, { machinesList: false });
      const rows = await waitFor(() => {
        const found = document.querySelectorAll(`[data-harness-machine="${NODE}"]`);
        expect(found).toHaveLength(2);
        return [...found] as HTMLElement[];
      });
      const own = rows.find((row) => !row.hasAttribute("data-harness-machine-home"));
      const home = rows.find((row) => row.getAttribute("data-harness-machine-home") === "agy2-home");
      expect(own?.textContent).not.toContain("Default");
      expect(home?.textContent).not.toContain("Default");
      expect(document.querySelector("[data-harness-default-machine-row]")).toBeNull();
      expect(home?.textContent).toContain("Sign-in home ~/agy2-home");
      expect(home?.textContent).toContain("2 running");
      // The home is drawn under its computer, as part of that computer's row.
      expect(own?.contains(home ?? null)).toBe(true);

      const header = screen.getByTestId("harness-machines-header");
      expect(header.textContent).toContain("1 online");

      // React warns on duplicate keys; one row per home must not reuse the machine's key.
      const duplicateKeys = errors.mock.calls.filter((call) => String(call[0]).includes("same key"));
      expect(duplicateKeys).toHaveLength(0);
    } finally {
      errors.mockRestore();
    }
  });

  it("shows custom sign-in names on Machines tab and saves inline renames through providers.setAccountName", async () => {
    const signInsState: HarnessesSignInsListResponse = {
      now: NOW,
      harness: "antigravity",
      signIns: [
        {
          ...SIGN_INS.signIns[0],
          profileId: "google-antigravity:node-wsl",
          customName: "Antigravity d1",
        },
        {
          ...SIGN_INS.signIns[1],
          home: "agy2-home",
          profileId: "google-antigravity:node-wsl~agy2-home",
        },
      ],
    };
    const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
      if (method === "machines.list") return { ok: true, payload: MACHINES };
      if (method === "harnesses.signIns.list") return { ok: true, payload: signInsState };
      if (method === "harnesses.quota.get") return { ok: true, payload: QUOTA };
      if (method === "harnesses.overview.get") return { ok: true, payload: { now: NOW, coders: [], projects: [], availableMachines: [] } };
      if (method === "harnesses.pool.get") return { ok: true, payload: POOL_VIEW };
      if (method === "agents.list") return { ok: true, payload: { agents: [] } };
      if (method === "providers.setAccountName") {
        const target = signInsState.signIns.find((s) => s.profileId === params?.profileId);
        if (target) target.customName = typeof params?.name === "string" ? params.name : undefined;
        return { ok: true, payload: { ok: true, profileId: params?.profileId, name: params?.name ?? null } };
      }
      return { ok: false, error: { message: `unknown method ${method}` } };
    });
    const gw = {
      status: "connected",
      error: null,
      request,
      on: vi.fn(() => () => {}),
      onStatus: vi.fn(() => () => {}),
    } as never;

    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gw}>
          <MachinesFromWire />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );

    const own = await signInRow("wsl-box:default");
    expect(own).toHaveTextContent("Antigravity d1");
    expect(own).toHaveTextContent("first@example.com");

    const home = await signInRow("wsl-box:home:agy2-home");
    fireEvent.click(within(home).getByRole("button", { name: "Rename second@example.com" }));
    const input = within(home).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Antigravity d2" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() =>
      expect(request).toHaveBeenCalledWith("providers.setAccountName", {
        profileId: "google-antigravity:node-wsl~agy2-home",
        name: "Antigravity d2",
      }),
    );
    await waitFor(() => expect(home).toHaveTextContent("Antigravity d2"));
  });
});
