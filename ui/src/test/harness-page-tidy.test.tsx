import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
import { type MachinesListResponse, useMachinesOverview } from "@/gateway/harnessManager";
import type { HarnessPoolSession, HarnessPoolView, HarnessSignedInMachine } from "@/gateway/harnessPool";
import { GatewayContext } from "@/gateway/store";
import { HarnessMachinesSection } from "@/pages/admin/harnesses/HarnessMachinesSection";
import { HarnessSessionsSection } from "@/pages/admin/harnesses/HarnessSessionsSection";
import { MachinesTab } from "@/pages/admin/harnesses/MachinesTab";
import {
  computerName,
  quotaWords,
  signedInRowName,
  splitSignedInComputers,
} from "@/pages/admin/harnesses/signed-in-machines-model";

/**
 * The harness page tidy: the list of a machine-signed-in harness's computers folds away offline ones with nothing
 * running and draws each sign-in home under its computer, every computer goes by the machines list's name, the
 * sessions list shows the live sessions with the older ones a page at a time on request, and the Machines tab marks
 * the default computer with a tag instead of a second picker and folds the paired computers outside its list.
 */

const NOW = 1_800_000_000_000;
const WSL = "node-wsl";
const WIN = "node-win";
const MAC = "node-mac";

function machine(over: Partial<HarnessSignedInMachine> & Pick<HarnessSignedInMachine, "nodeId">): HarnessSignedInMachine {
  return {
    displayName: over.nodeId,
    online: true,
    signedIn: true,
    quotaState: "ready",
    activeSessions: 0,
    staleSessions: 0,
    ...over,
  };
}

function gateway(answer: (method: string, params?: Record<string, unknown>) => unknown) {
  return {
    status: "connected",
    error: null,
    request: vi.fn(async (method: string, params?: Record<string, unknown>) => {
      const payload = answer(method, params);
      return payload === undefined
        ? { ok: false, error: { message: `unknown method ${method}` } }
        : { ok: true, payload };
    }),
    on: vi.fn(() => () => {}),
    onStatus: vi.fn(() => () => {}),
  };
}

describe("signed-in computers model", () => {
  it("keeps online and running computers, folds offline idle ones, and draws homes under their computer", () => {
    const { shown, folded } = splitSignedInComputers([
      machine({ nodeId: WSL, name: "studio-wsl" }),
      machine({ nodeId: WSL, home: "agy2-home", signedIn: false }),
      machine({ nodeId: WIN, online: false, activeSessions: 1 }),
      machine({ nodeId: MAC, online: false }),
    ]);
    expect(shown.map((c) => c.machine.nodeId)).toEqual([WSL, WIN]);
    expect(shown[0]?.homes.map((h) => h.home)).toEqual(["agy2-home"]);
    expect(folded.map((c) => c.machine.nodeId)).toEqual([MAC]);
  });

  it("keeps a home whose computer has no row of its own, and counts a home's running sessions for its computer", () => {
    const orphan = splitSignedInComputers([machine({ nodeId: MAC, home: "h", online: false, activeSessions: 0 })]);
    expect(orphan.folded).toHaveLength(1);
    const busyHome = splitSignedInComputers([
      machine({ nodeId: MAC, online: false }),
      machine({ nodeId: MAC, home: "h", online: false, activeSessions: 2 }),
    ]);
    expect(busyHome.shown).toHaveLength(1);
    expect(busyHome.folded).toHaveLength(0);
  });

  it("names a computer by the machines list, and a home's row by its computer and home", () => {
    expect(computerName({ name: "studio-wsl", displayName: "studio (2)" })).toBe("studio-wsl");
    expect(computerName({ displayName: "studio (2)" })).toBe("studio (2)");
    expect(
      signedInRowName({ name: "studio-wsl", displayName: "studio (2) (~/agy2-home)", home: "agy2-home" }),
    ).toBe("studio-wsl (~/agy2-home)");
    // An older runtime's device name already carries the home, so it is not added twice.
    expect(signedInRowName({ displayName: "wsl-box (~/agy2-home)", home: "agy2-home" })).toBe("wsl-box (~/agy2-home)");
  });

  it("says a quota state in words with a tone", () => {
    expect(quotaWords("ready")).toEqual({ text: "Quota healthy", tone: "quiet" });
    expect(quotaWords("low")).toEqual({ text: "Quota low", tone: "automatic" });
    expect(quotaWords("exhausted")).toEqual({ text: "Quota exhausted", tone: "alert" });
  });
});

const AGY_VIEW: HarnessPoolView = {
  harness: "antigravity",
  scope: "harness:antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: WSL,
  machines: [
    machine({ nodeId: WSL, name: "studio-wsl", displayName: "studio (2)", activeSessions: 1 }),
    machine({ nodeId: WIN, name: "studio", displayName: "STUDIO", quotaState: "exhausted" }),
    machine({ nodeId: MAC, displayName: "Old MacBook", online: false, signedIn: false }),
  ],
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [],
  now: NOW,
};

describe("Antigravity computers on the harness page", () => {
  it("goes by the machines list's name in rows, says status in words, and renders no default-machine picker or tag", () => {
    render(
      <MemoryRouter>
        <GatewayContext.Provider value={gateway(() => ({})) as never}>
          <HarnessMachinesSection view={AGY_VIEW} reload={async () => true} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const wsl = document.querySelector(`[data-harness-machine="${WSL}"]`) as HTMLElement;
    expect(within(wsl).getByText("studio-wsl")).toHaveAttribute("title", "studio (2)");
    expect(wsl.textContent).not.toContain("studio (2)");
    expect(wsl.textContent).not.toContain("Default");
    expect(wsl.textContent).toContain("1 running");
    const win = document.querySelector(`[data-harness-machine="${WIN}"]`) as HTMLElement;
    expect(win.textContent).toContain("Nothing running");
    expect(within(win).getByText("Quota exhausted").className).toContain("text-destructive");
    expect(within(win).getByText("Quota exhausted").className).not.toMatch(/\bbg-/);
    expect(screen.queryByRole("combobox", { name: /Default machine/ })).toBeNull();
    expect(document.querySelector("[data-harness-default-machine-row]")).toBeNull();
    expect(screen.getByTestId("harness-machines-header").textContent).toContain("2 online, 1 running");
    // The offline computer is folded, so its name is out of view until opened.
    expect(document.querySelector(`[data-harness-machine="${MAC}"]`)).toBeNull();
    expect(screen.getByRole("button", { name: /1 offline computer/ })).toBeInTheDocument();
  });

  it("counts sessions running in a computer's sign-in homes on the computer's own line", () => {
    const view: HarnessPoolView = {
      ...AGY_VIEW,
      machines: [
        machine({ nodeId: WSL, name: "studio-wsl", activeSessions: 0, staleSessions: 1 }),
        machine({ nodeId: WSL, name: "studio-wsl", home: "agy-d2", activeSessions: 2 }),
        machine({ nodeId: WSL, name: "studio-wsl", home: "local-d2", activeSessions: 4 }),
      ],
    };
    const { container } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={gateway(() => ({})) as never}>
          <HarnessMachinesSection view={view} reload={async () => true} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const wslRow = container.querySelector(`li[data-harness-machine="${WSL}"]`) as HTMLElement;
    const computerLine = wslRow.querySelector("p") as HTMLElement;
    expect(computerLine.textContent).toContain("6 running");
    expect(computerLine.textContent).toContain("1 stale session");
    expect(computerLine.textContent).not.toContain("Nothing running");
    expect(wslRow.querySelector('[data-harness-machine-home="agy-d2"]')?.textContent).toContain("2 running");
    expect(wslRow.querySelector('[data-harness-machine-home="local-d2"]')?.textContent).toContain("4 running");
    expect(within(container).getByTestId("harness-machines-header").textContent).toContain("1 online, 6 running");
  });

  it("says Nothing running only when nothing runs on the computer or in any of its homes", () => {
    const view: HarnessPoolView = {
      ...AGY_VIEW,
      machines: [
        machine({ nodeId: WSL, name: "studio-wsl", activeSessions: 0 }),
        machine({ nodeId: WSL, name: "studio-wsl", home: "agy-d2", activeSessions: 0 }),
      ],
    };
    const { container } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={gateway(() => ({})) as never}>
          <HarnessMachinesSection view={view} reload={async () => true} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const wslRow = container.querySelector(`li[data-harness-machine="${WSL}"]`) as HTMLElement;
    expect(wslRow.querySelector("p")?.textContent).toContain("Nothing running");
    expect(wslRow.querySelector('[data-harness-machine-home="agy-d2"]')?.textContent).toContain("Nothing running");
  });

  it("adds the computer's own sessions and its home's sessions while keeping each home's own count", () => {
    const view: HarnessPoolView = {
      ...AGY_VIEW,
      machines: [
        machine({ nodeId: WSL, name: "studio-wsl", activeSessions: 1 }),
        machine({ nodeId: WSL, name: "studio-wsl", home: "agy-d2", activeSessions: 2 }),
      ],
    };
    const { container } = render(
      <MemoryRouter>
        <GatewayContext.Provider value={gateway(() => ({})) as never}>
          <HarnessMachinesSection view={view} reload={async () => true} />
        </GatewayContext.Provider>
      </MemoryRouter>,
    );
    const wslRow = container.querySelector(`li[data-harness-machine="${WSL}"]`) as HTMLElement;
    const computerLine = wslRow.querySelector("p") as HTMLElement;
    expect(computerLine.textContent).toContain("3 running");
    expect(wslRow.querySelector('[data-harness-machine-home="agy-d2"]')?.textContent).toContain("2 running");
  });
});

function session(key: string, over: Partial<HarnessPoolSession> = {}): HarnessPoolSession {
  return {
    sessionKey: `agent:agy-pc:acp:${key}`,
    label: `Session ${key}`,
    state: "idle",
    mode: "persistent",
    liveTurn: false,
    lastActivityAt: NOW - 60_000,
    accounts: [],
    ...over,
  };
}

function renderSessions(view: HarnessPoolView, gw: ReturnType<typeof gateway>) {
  return render(
    <MemoryRouter>
      <GatewayContext.Provider value={gw as never}>
        <HarnessSessionsSection view={view} now={NOW} />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

describe("harness sessions: live, then older on request", () => {
  const live = [
    session("run", {
      state: "running",
      liveTurn: true,
      machine: { nodeId: WIN, name: "studio", account: "d2@example.com" },
    }),
    session("idle", { machine: { nodeId: WSL, name: "studio-wsl", home: "agy2-home" } }),
  ];
  const view: HarnessPoolView = { ...AGY_VIEW, sessions: live, olderSessions: { total: 1570 } };

  it("counts live and running sessions and names each session's computer and sign-in", () => {
    renderSessions(view, gateway(() => undefined));
    expect(screen.getByTestId("harness-sessions-header").textContent).toContain("2 live, 1 running");
    const rows = document.querySelectorAll("[data-harness-session]");
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain("On studio · d2@example.com");
    expect(rows[1]?.textContent).toContain("On studio-wsl (~/agy2-home)");
    expect(document.body.textContent).not.toContain("No account yet");
    expect(screen.getByRole("button", { name: "Show older (1,570)" })).toBeInTheDocument();
  });

  it("reads older sessions a page at a time, by the runtime's cursor, and drops them when hidden", async () => {
    const gw = gateway((method, params) => {
      if (method !== "harnesses.pool.get") return undefined;
      return params?.cursor === "c2"
        ? { olderSessions: { total: 1570, sessions: [session("old-2")] } }
        : { olderSessions: { total: 1570, sessions: [session("old-1", { halted: true })], nextCursor: "c2" } };
    });
    renderSessions(view, gw);
    fireEvent.click(screen.getByRole("button", { name: "Show older (1,570)" }));
    await waitFor(() => expect(document.querySelectorAll("[data-harness-session]")).toHaveLength(3));
    expect(gw.request).toHaveBeenLastCalledWith("harnesses.pool.get", { harness: "antigravity", older: true });

    fireEvent.click(screen.getByRole("button", { name: "Show more older (1 of 1,570)" }));
    await waitFor(() => expect(document.querySelectorAll("[data-harness-session]")).toHaveLength(4));
    expect(gw.request).toHaveBeenLastCalledWith("harnesses.pool.get", { harness: "antigravity", cursor: "c2" });
    expect(screen.queryByRole("button", { name: /Show more older/ })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Hide older" }));
    expect(document.querySelectorAll("[data-harness-session]")).toHaveLength(2);
    expect(screen.getByRole("button", { name: "Show older (1,570)" })).toBeInTheDocument();
  });

  it("says why when the older page cannot be read, and keeps the live list", async () => {
    renderSessions(view, gateway(() => undefined));
    fireEvent.click(screen.getByRole("button", { name: "Show older (1,570)" }));
    expect(await screen.findByText(/Couldn't load older sessions/)).toBeInTheDocument();
    expect(document.querySelectorAll("[data-harness-session]")).toHaveLength(2);
  });

  it("keeps the full list with Show all on a runtime that sends every session", () => {
    const all = Array.from({ length: 14 }, (_, i) => session(`s${i}`));
    renderSessions({ ...AGY_VIEW, sessions: all }, gateway(() => undefined));
    expect(document.querySelectorAll("[data-harness-session]")).toHaveLength(12);
    expect(screen.getByRole("button", { name: "Show all 14" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Show older/ })).toBeNull();
  });
});

const MACHINES: MachinesListResponse = {
  now: NOW,
  machines: [
    {
      name: "studio-wsl",
      kind: "sidekick",
      nodeId: WSL,
      online: true,
      connectionState: "online",
      setup: [{ name: "antigravity", kind: "harness", installed: true, checkedAt: NOW }],
      notes: "",
      runningCount: 7,
      seatLimit: 12,
    },
    {
      name: "studio",
      kind: "sidekick",
      nodeId: WIN,
      online: true,
      connectionState: "online",
      setup: [{ name: "antigravity", kind: "harness", installed: true, checkedAt: NOW }],
      notes: "",
      runningCount: 1,
      seatLimit: null,
    },
  ],
  unlistedComputers: [
    { nodeId: "n1", displayName: "Old MacBook", online: false },
    { nodeId: "n2", displayName: "Old MacBook (2)", online: false },
  ],
};

function MachinesFromWire() {
  const { data, loading, error, reload } = useMachinesOverview();
  return <MachinesTab data={data} loading={loading} error={error} reload={reload} />;
}

function renderMachinesTab(machines: MachinesListResponse) {
  const gw = gateway((method) => {
    if (method === "machines.list") return machines;
    if (method === "harnesses.signIns.list") return { now: NOW, harness: "antigravity", signIns: [] };
    if (method === "harnesses.quota.get") return { harness: "antigravity", now: NOW, machines: [] };
    if (method === "harnesses.overview.get") return { now: NOW, coders: [], projects: [], availableMachines: [] };
    if (method === "harnesses.pool.get") return AGY_VIEW;
    if (method === "agents.list") return { agents: [] };
    return undefined;
  });
  render(
    <MemoryRouter>
      <GatewayContext.Provider value={gw as never}>
        <MachinesFromWire />
      </GatewayContext.Provider>
    </MemoryRouter>,
  );
}

describe("Machines tab: one place per setting, stale computers folded", () => {
  it("renders no default-machine tag or picker on computer rows", async () => {
    renderMachinesTab(MACHINES);
    const wsl = await waitFor(() => {
      const row = document.querySelector('[data-machine-row="studio-wsl"]') as HTMLElement | null;
      expect(row).toBeTruthy();
      return row as HTMLElement;
    });
    expect(within(wsl).queryByText("Default")).toBeNull();
    expect(document.querySelector("[data-machine-default]")).toBeNull();
    expect(document.querySelector('[data-machine-row="studio"]')?.textContent).not.toContain("Default");
    expect(screen.queryByText(/Default machine for new Antigravity sessions/)).toBeNull();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("2 computers · 8 running")).toBeInTheDocument();
  });

  it("folds the paired computers outside the list, opens them in place, and links to Devices", async () => {
    renderMachinesTab(MACHINES);
    const fold = await waitFor(() => {
      const el = document.querySelector("[data-machines-unlisted]") as HTMLElement | null;
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(within(fold).getByRole("link", { name: "Remove in Devices" })).toHaveAttribute("href", "/admin/devices");
    const toggle = within(fold).getByRole("button", { name: /2 offline computers/ });
    expect(document.querySelector('[data-machines-unlisted-row="n1"]')).toBeNull();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(document.querySelector('[data-machines-unlisted-row="n1"]')?.textContent).toContain("Old MacBook");
  });

  it("says other paired computers when one outside the list is online", async () => {
    renderMachinesTab({
      ...MACHINES,
      unlistedComputers: [...(MACHINES.unlistedComputers ?? []), { nodeId: "n3", displayName: "Spare PC", online: true }],
    });
    expect(await screen.findByRole("button", { name: /3 other paired computers/ })).toBeInTheDocument();
  });

  it("shows no fold when every paired computer is in the list", async () => {
    renderMachinesTab({ ...MACHINES, unlistedComputers: [] });
    await waitFor(() => expect(document.querySelector('[data-machine-row="studio-wsl"]')).toBeTruthy());
    expect(document.querySelector("[data-machines-unlisted]")).toBeNull();
  });
});
