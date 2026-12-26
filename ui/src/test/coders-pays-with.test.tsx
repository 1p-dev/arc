/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessManagerSourceProvider,
  type CoderEffectivePool,
  type HarnessCoderOverviewRow,
  type HarnessManagerDataSource,
  type HarnessesOverviewResponse,
} from "@/gateway/harnessManager";
import { forgetHarnessPools } from "@/gateway/harnessPool";

const state = vi.hoisted(() => ({
  gateway: {
    status: "connected",
    httpBaseUrl: "https://arc.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn(() => () => {}),
  },
  routing: {
    getTable: vi.fn(async () => ({ rules: [] })),
    setTable: vi.fn(async () => ({ diagnostics: [] })),
    setModelSwitch: vi.fn(async () => {}),
  },
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));
vi.mock("@/gateway/useVisiblePolling", () => ({ useVisiblePolling: vi.fn() }));
vi.mock("@/gateway/routing", async (original) => ({
  ...(await original<typeof import("@/gateway/routing")>()),
  useRoutingApi: () => state.routing,
}));
vi.mock("@/monitors/hooks", () => ({
  useConnectedModels: () => ({ models: [], providers: [], loading: false, error: null }),
}));
vi.mock("@/components/ModelRoutingEditor", () => ({ ModelRoutingEditor: () => null }));
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: vi.fn(), activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import { coderPaysWith, coderUnavailablePool } from "@/pages/admin/harnesses/coder-pays-with";
import {
  resolveSessionPayerSummary,
  resolveWhyActivePool,
  type CoderSessionRowMeta,
} from "@/pages/admin/harnesses/coder-session-why";
import { countCoderWarnings } from "@/pages/admin/harnesses/CodersTab";

const NOW = Date.UTC(2026, 11, 23, 2, 0, 0);

const SHOP = { id: "shop", name: "Corner Shop", defaultPoolId: null, defaultPoolName: null };
const MARKET = { id: "market", name: "Market Stall", defaultPoolId: null, defaultPoolName: null };

const FROM_HARNESS: CoderEffectivePool = {
  poolId: "claude-pool",
  poolName: "Claude Code Pool",
  source: "harness",
  unreadable: false,
};
const FROM_PROJECT: CoderEffectivePool = {
  poolId: "team",
  poolName: "Team Pool",
  source: "project",
  unreadable: false,
  sourceProjectId: "market",
  sourceProjectName: "Market Stall",
};
const UNREADABLE: CoderEffectivePool = { poolId: null, poolName: null, source: "project", unreadable: true };
/** The harness's own pool pays, and its saved settings are damaged. */
const DAMAGED: CoderEffectivePool = {
  poolId: null,
  poolName: null,
  source: "harness",
  unreadable: true,
  settingsFault: { state: "damaged", resetKeeps: "nothing" },
};
/** What `harnesses.pool.get` says of that harness. */
const DAMAGED_SETTINGS = { ok: true, payload: { harness: "claude", storedSettings: DAMAGED.settingsFault } };

/** A project as the overview sends it, naming its own pool when that is what pays. */
const withPool = (project: typeof SHOP, pool: CoderEffectivePool) =>
  pool.source === "project" && pool.poolId
    ? { ...project, defaultPoolId: pool.poolId, defaultPoolName: pool.poolName }
    : project;

/** In both projects. `effectivePool` is the runtime's answer for the Default Project, which is neither. */
function coderWith(shop: CoderEffectivePool, market: CoderEffectivePool): HarnessCoderOverviewRow {
  return {
    agentId: "coder",
    name: "Coder One",
    harnessId: "claude",
    harnessName: "Claude Code",
    transportMode: "endpoint-routed",
    machine: null,
    machineKind: "local",
    machineOnline: true,
    mayChange: "folder",
    projects: [withPool(SHOP, shop), withPool(MARKET, market)],
    agentPoolId: null,
    effectivePool: FROM_HARNESS,
    effectivePoolByProject: { shop, market },
    seat: null,
    runningCount: 0,
    runningSessions: [],
  };
}

const paysWith = (coder: HarnessCoderOverviewRow) => coderPaysWith({ coder, selectedProject: null });

async function openCoders(
  coder: HarnessCoderOverviewRow,
  more: Partial<HarnessesOverviewResponse> = {},
): Promise<HTMLElement> {
  const overview: HarnessesOverviewResponse = {
    now: NOW,
    projects: coder.projects,
    availableMachines: [{ name: "local", kind: "local", online: true }],
    coders: [coder],
    ...more,
  };
  const unsupported = async () => ({ supported: false as const });
  const unknown = async () => {
    throw new Error("unknown method");
  };
  const source: HarnessManagerDataSource = {
    getMachines: unsupported,
    getMachine: unsupported,
    getOverview: async () => ({ supported: true, data: overview }),
    getEffectivePool: unsupported,
    setMachineSeatLimit: unknown,
    listSignIns: unsupported,
    refreshSignIns: unsupported,
    reauthSignIn: unknown,
    getQuota: unsupported,
    refreshQuota: unsupported,
  };
  const { container } = render(
    <MemoryRouter initialEntries={["/admin/harnesses"]}>
      <HarnessManagerSourceProvider value={source}>
        <AdminHarnesses />
      </HarnessManagerSourceProvider>
    </MemoryRouter>,
  );
  await screen.findByText("Coder One");
  return container;
}

/** The page reads the reason itself, so it comes after the list. */
async function openDamaged(coder: HarnessCoderOverviewRow): Promise<HTMLElement> {
  const container = await openCoders(coder);
  await waitFor(() => expect(container.querySelector("[data-coder-settings-fault]")).not.toBeNull());
  return container;
}

async function pickProject(container: HTMLElement, name: string) {
  fireEvent.click(container.querySelector("[data-coders-project-filter]") as HTMLElement);
  fireEvent.click(await screen.findByRole("option", { name }));
}

const line = (container: HTMLElement) => container.querySelector('[data-coder-pays-with="coder"]') as HTMLElement;
const row = (container: HTMLElement) => container.querySelector('[data-coder-row="coder"]') as HTMLElement;

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.gateway.request.mockImplementation(async (method: string) => {
    if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "default", pools: [], agentPools: {} } };
    if (method === "harnesses.pool.get") return DAMAGED_SETTINGS;
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
  vi.stubGlobal("PointerEvent", MouseEvent);
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("what pays for a coder in several projects", () => {
  it("says each project's pool when they differ, and names each one on hover", async () => {
    const container = await openCoders(coderWith(FROM_HARNESS, FROM_PROJECT));
    const each = "Corner Shop: Claude Code Pool\nMarket Stall: Team Pool";

    expect(line(container).textContent).toBe("Each project's pool");
    expect(line(container).getAttribute("title")).toBe(each);
    // The narrow layout's "Pays:" line says the same, with no source that holds for only some projects.
    expect(row(container).textContent).toContain("Pays:Each project's pool");
    expect(row(container).textContent).not.toContain("from harness");
  });

  it("names the picked project's pool", async () => {
    const container = await openCoders(coderWith(FROM_HARNESS, FROM_PROJECT));
    await pickProject(container, "Market Stall");
    expect(line(container).textContent).toBe("from Market Stall");
    expect(row(container).textContent).toContain("Pays:Team Pool(from Market Stall)");

    await pickProject(container, "Corner Shop");
    expect(line(container).textContent).toBe("from harness");
    expect(row(container).textContent).toContain("Pays:Claude Code Pool(from harness)");
  });

  it("keeps the harness's pool when no project has one", () => {
    expect(paysWith(coderWith(FROM_HARNESS, FROM_HARNESS))).toEqual({
      name: "Claude Code Pool",
      from: "from harness",
      unavailable: false,
    });
  });

  it("names a pool all its projects share, whatever the Default Project's answer is", () => {
    const { sourceProjectId: _id, sourceProjectName: _name, ...shared } = FROM_PROJECT;
    expect(paysWith(coderWith(FROM_PROJECT, FROM_PROJECT))).toEqual({
      name: "Team Pool",
      from: "from project",
      unavailable: false,
    });
    expect(paysWith(coderWith({ ...shared, source: "harness" }, FROM_PROJECT))).toEqual({
      name: "Team Pool",
      from: "in all its projects",
      unavailable: false,
    });
  });

  it("keeps the runtime's single answer when it didn't send one for every project", () => {
    const coder = { ...coderWith(FROM_HARNESS, FROM_PROJECT), effectivePoolByProject: { market: FROM_PROJECT } };
    expect(paysWith(coder).name).toBe("Claude Code Pool");
    expect(paysWith({ ...coder, effectivePoolByProject: undefined }).from).toBe("from harness");
  });

  it("warns when one project's pool can't be read, but not while another project is picked", async () => {
    const coder = coderWith(FROM_HARNESS, UNREADABLE);
    expect(coderUnavailablePool(coder)).toBe(UNREADABLE);
    expect(paysWith(coder)).toMatchObject({
      unavailable: false,
      perProject: ["Corner Shop: Claude Code Pool", "Market Stall: Pool unavailable"],
    });
    expect(paysWith(coderWith(UNREADABLE, UNREADABLE)).unavailable).toBe(true);

    const container = await openCoders(coder);
    const chip = () => container.querySelector('[data-coder-warning-chip="coder"]');
    expect(chip()?.textContent).toBe("Pool unavailable");
    await pickProject(container, "Corner Shop");
    expect(chip()).toBeNull();
    await pickProject(container, "Market Stall");
    expect(chip()?.textContent).toBe("Pool unavailable");
    expect(line(container).textContent).toBe("Pool unavailable");
  });

  it("keeps the way to the fix in the row when the harness's damaged settings stop only some projects", async () => {
    const coder = coderWith(DAMAGED, FROM_PROJECT);
    expect(paysWith(coder)).toMatchObject({
      name: "Each project's pool",
      unavailable: false,
      perProject: ["Corner Shop: Claude Code's saved settings are damaged", "Market Stall: Team Pool"],
      settingsFault: DAMAGED.settingsFault,
    });

    const container = await openDamaged(coder);
    const links = () => [...row(container).querySelectorAll("[data-coder-settings-fault]")];
    // Its projects have different pools, so the group header has the warning and the row no chip to say it.
    expect(container.querySelector('[data-coder-warning-chip="coder"]')).toBeNull();
    // On the narrow layout's line and under the chooser, each beside the reason: neither needs a hover.
    expect(links()).toHaveLength(2);
    for (const link of links()) {
      expect(link).toHaveAttribute("href", "/admin/harnesses/claude");
      expect(link.parentElement?.textContent).toContain("Each project's pool");
      expect(link.parentElement?.textContent).toContain("Claude Code's saved settings are damaged.");
    }

    await pickProject(container, "Market Stall");
    expect(links()).toHaveLength(0);
    await pickProject(container, "Corner Shop");
    expect(links()).toHaveLength(2);
    expect(row(container).textContent).not.toContain("Each project's pool");
    expect(row(container).textContent).toContain("Unavailable");
  });

  it.each([
    ["damaged settings", DAMAGED, undefined],
    ["a project's own pool", UNREADABLE, "In some of its projects: Its account pool can't be read."],
  ])(
    "depends on the project, and isn't counted as available, when %s would stop a chat in only some",
    async (_what, stopped, reason) => {
      const open = stopped === DAMAGED ? openDamaged : openCoders;
      const container = await open(coderWith(stopped, FROM_PROJECT));
      const status = () => row(container).querySelector("[data-coder-start]")?.textContent;
      const count = () => container.querySelector("[data-coders-available-count]")?.textContent;
      const said = () => row(container).querySelector("[data-coder-start-reason]")?.textContent;
      expect(status()).toBe("Depends on the project");
      // Wider than its column, so it has to be able to wrap.
      const pill = row(container).querySelector("[data-coder-start]")!;
      expect(pill.classList.contains("whitespace-nowrap")).toBe(false);
      expect(pill.classList.contains("max-w-full")).toBe(true);
      expect(count()).toBeUndefined();
      // Damaged settings are already named under Pays with, so they aren't said twice.
      expect(said()).toBe(reason);

      await pickProject(container, "Market Stall");
      expect(status()).toBeUndefined();
      expect(row(container).textContent).toContain("Available");
      expect(count()).toBe("1 available for new sessions");
      await pickProject(container, "Corner Shop");
      expect(row(container).textContent).toContain("Unavailable");
      expect(count()).toBeUndefined();
      expect(said()).toBeUndefined();
    },
  );

  it("says Offline first when its computer is, whatever its projects' pools", async () => {
    const container = await openCoders({
      ...coderWith(UNREADABLE, FROM_PROJECT),
      machine: "studio",
      machineKind: "sidekick",
      machineOnline: false,
    });
    expect(row(container).textContent).toContain("Offline");
    expect(row(container).querySelector("[data-coder-start]")).toBeNull();
    expect(row(container).querySelector("[data-coder-start-reason]")).toBeNull();
  });

  it.each([
    ["first", DAMAGED, UNREADABLE],
    ["last", UNREADABLE, DAMAGED],
  ])(
    "gives the damaged settings as the reason when no project's pool can be read and they come %s",
    async (_when, shop, market) => {
      const coder = coderWith(shop, market);
      expect(coderUnavailablePool(coder)).toBe(DAMAGED);
      expect(paysWith(coder)).toMatchObject({
        name: "Claude Code's saved settings are damaged.",
        unavailable: true,
        settingsFault: DAMAGED.settingsFault,
      });
      expect(paysWith(coder).perProject).toHaveLength(2);

      const container = await openDamaged(coder);
      expect(container.querySelector('[data-coder-warning-chip="coder"]')?.textContent).toBe(
        "Saved settings are damaged",
      );
      expect(row(container).querySelectorAll("[data-coder-settings-fault]")).toHaveLength(2);
    },
  );

  describe("when the reason its harness's pool can't be read comes after the list", () => {
    /** As the overview sends it: the page asks for the reason itself. */
    const UNEXPLAINED: CoderEffectivePool = { poolId: null, poolName: null, source: "harness", unreadable: true };
    let answer: (value: unknown) => void;
    const settings = (storedSettings: unknown) => ({ ok: true, payload: { harness: "claude", storedSettings } });

    beforeEach(() => {
      const before = state.gateway.request.getMockImplementation()!;
      const pending = new Promise((resolve) => (answer = resolve));
      state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) =>
        method === "harnesses.pool.get" ? await pending : before(method, params),
      );
    });
    const links = (container: HTMLElement) => row(container).querySelectorAll("[data-coder-settings-fault]");
    const status = (container: HTMLElement) => row(container).querySelector("[data-coder-start]")?.textContent;

    it("says the pool is unavailable until then, and has the right status all along", async () => {
      const container = await openCoders(coderWith(UNEXPLAINED, FROM_PROJECT));
      expect(line(container).getAttribute("title")).toBe("Corner Shop: Pool unavailable\nMarket Stall: Team Pool");
      expect(links(container)).toHaveLength(0);
      expect(status(container)).toBe("Depends on the project");

      await act(async () => answer(settings({ state: "damaged", resetKeeps: "nothing" })));
      await waitFor(() => expect(links(container)).toHaveLength(2));
      expect(line(container).textContent).toContain("Claude Code's saved settings are damaged.");
      expect(status(container)).toBe("Depends on the project");
    });

    it("still says that the projects couldn't be read once the reason is there", async () => {
      const coder = {
        ...coderWith(UNEXPLAINED, UNEXPLAINED),
        projects: [],
        effectivePool: UNEXPLAINED,
        effectivePoolByProject: undefined,
      };
      const container = await openCoders(coder, { projects: [], projectsUnreadable: true });
      const notice = () => container.querySelector("[data-coders-projects-unreadable]");
      expect(notice()).not.toBeNull();
      await act(async () => answer(settings({ state: "unavailable" })));
      await waitFor(() => expect(links(container)).toHaveLength(2));
      expect(notice()).not.toBeNull();
      expect(container.querySelector('[data-coder-group="all"]')).not.toBeNull();
    });
  });

  it("says each thing once where the pools can't be listed and there is no chooser", async () => {
    state.gateway.request.mockImplementation(async (method: string) =>
      method === "harnesses.pool.get"
        ? DAMAGED_SETTINGS
        : { ok: false, error: { message: `unknown method: ${method}` } },
    );
    const column = (container: HTMLElement) =>
      [...container.querySelectorAll("[data-coder-pays-column] span, [data-coder-pays-column] p")].map(
        (el) => el.textContent,
      );

    expect(column(await openDamaged(coderWith(DAMAGED, DAMAGED)))).toEqual([
      "Pool unavailable",
      "Claude Code's saved settings are damaged. Choose a pool and reset",
    ]);
    cleanup();
    expect(column(await openDamaged(coderWith(DAMAGED, FROM_PROJECT)))).toEqual([
      "Each project's pool",
      "Claude Code's saved settings are damaged. Choose a pool and reset",
    ]);
  });
});

describe("while the projects can't be read", () => {
  const UNREAD = { projects: [], projectsUnreadable: true };
  /** As the overview sends it then: no projects, and the Default Project's answer. */
  const unread = (effectivePool: CoderEffectivePool): HarnessCoderOverviewRow => ({
    ...coderWith(FROM_HARNESS, FROM_HARNESS),
    projects: [],
    effectivePool,
    effectivePoolByProject: {},
  });
  const AGENT_UNREAD: CoderEffectivePool = { poolId: null, poolName: null, source: "agent", unreadable: true };
  const status = (container: HTMLElement) => row(container).querySelector("[data-coder-start]")?.textContent;
  const chip = (container: HTMLElement) => container.querySelector('[data-coder-warning-chip="coder"]')?.textContent;
  const count = (container: HTMLElement) => container.querySelector("[data-coders-available-count]")?.textContent;

  it.each<[string, CoderEffectivePool]>([
    ["can be read", FROM_HARNESS],
    ["is that project's own and can't be read", UNREADABLE],
    ["is the agent's, which another project may not allow, and can't be read", { ...AGENT_UNREAD, poolId: "team" }],
  ])("can't tell whether a pool coder can start when the Default Project's pool %s", async (_name, pool) => {
    const container = await openCoders(unread(pool), UNREAD);
    expect(status(container)).toBe("Can't tell");
    expect(count(container)).toBeUndefined();
    expect(chip(container)).toBeUndefined();
    expect(row(container).textContent).toContain("Pays:Depends on its project(projects couldn't be read)");
    expect(row(container).textContent).not.toContain("Pool unavailable");
  });

  it("still names damaged harness settings, with the way to put them right, and can't tell the status", async () => {
    const container = await openCoders(unread(DAMAGED), UNREAD);
    await waitFor(() => expect(row(container).querySelectorAll("[data-coder-settings-fault]")).toHaveLength(2));
    expect(status(container)).toBe("Can't tell");
    expect(count(container)).toBeUndefined();
    expect(chip(container)).toBe("Saved settings are damaged");
    expect(line(container).textContent).toBe(
      "Depends on its project. Claude Code's saved settings are damaged. Choose a pool and reset",
    );
  });

  it("is unavailable when the agent's own pool setting can't be read, which stops it in every project", async () => {
    const container = await openCoders(unread(AGENT_UNREAD), UNREAD);
    expect(status(container)).toBeUndefined();
    expect(row(container).textContent).toContain("Unavailable");
    expect(chip(container)).toBe("Pool unavailable");
    expect(count(container)).toBeUndefined();
  });

  it("counts a warning only for what holds without the projects", () => {
    const warnings = (pool: CoderEffectivePool) =>
      countCoderWarnings({
        ...UNREAD,
        now: NOW,
        overviewSupported: true,
        coders: [unread(pool)],
        pools: [],
        poolsSupported: true,
        availableMachines: [],
      });
    expect([FROM_HARNESS, UNREADABLE, DAMAGED, AGENT_UNREAD].map(warnings)).toEqual([0, 0, 1, 1]);
  });

  describe("a live chat", () => {
    const KEY = "agent:coder:acp:one";
    const stored = (poolAssignedBy?: CoderSessionRowMeta["poolAssignedBy"]): CoderSessionRowMeta => ({
      key: KEY,
      poolId: "default",
      ...(poolAssignedBy ? { poolAssignedBy } : {}),
      providerAccount: { profileId: "anthropic:work", source: "last-turn" },
    });
    const pays = (meta: CoderSessionRowMeta, projectsUnreadable = true) =>
      resolveSessionPayerSummary({
        coder: unread(FROM_HARNESS),
        session: { sessionKey: KEY, lastActivityAt: NOW },
        meta,
        pools: [],
        poolsSupported: true,
        projectById: new Map(),
        projectsUnreadable,
      });
    const why = (meta: CoderSessionRowMeta) =>
      resolveWhyActivePool({
        why: null,
        coder: unread(FROM_HARNESS),
        meta,
        pools: [],
        poolsSupported: true,
        projectsUnreadable: true,
      });

    it.each(["agent", "inherited", undefined] as const)(
      "names neither the pool stored on it nor an account when that pool was set by: %s",
      (assignedBy) => {
        expect(pays(stored(assignedBy))).toEqual({
          label: "Depends on its project",
          poolId: null,
          poolName: null,
          unreadable: false,
          accountLabel: null,
        });
        expect(why(stored(assignedBy))).toMatchObject({
          poolId: null,
          poolName: "Depends on its project",
          unreadable: false,
          unknown: true,
        });
        // With the projects read, the stored pool is named as before.
        expect(pays(stored(assignedBy), false).poolId).toBe("default");
      },
    );

    it("names the pool the operator set on it, which holds in every project", () => {
      expect(pays(stored("operator"))).toMatchObject({ poolId: "default", poolName: "Default Pool" });
      expect(pays(stored("operator")).label).toMatch(/^Default Pool · /);
      expect(why(stored("operator"))).toMatchObject({ poolId: "default", poolName: "Default Pool" });
      expect(why(stored("operator")).unknown).toBeUndefined();
    });

    it("says under Why that the pool isn't known, not that it is unavailable, when the live reads fail", async () => {
      const coder = {
        ...unread(FROM_HARNESS),
        runningCount: 1,
        runningSessions: [{ sessionKey: KEY, lastActivityAt: NOW }],
      };
      const container = await openCoders(coder, UNREAD);
      fireEvent.click(container.querySelector(`[data-coder-session-toggle="${KEY}"]`) as HTMLElement);
      const panel = () => container.querySelector(`[data-why-pays="${KEY}"]`);
      await waitFor(() => expect(panel()?.textContent).toContain("Who pays: Depends on its project"));
      expect(panel()?.textContent).toContain(
        "The projects couldn't be read, so which pool pays for this chat isn't known.",
      );
      expect(panel()?.textContent).not.toContain("Pool unavailable");
      expect(panel()?.innerHTML).not.toContain("--tone-warning-fg");
    });
  });
});
