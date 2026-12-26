/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type AccountPool, parseAccountPool } from "@/gateway/accountPools";
import {
  HarnessManagerSourceProvider,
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
import { ProjectHarnessAvailability } from "@/pages/admin/harnesses/ProjectHarnessAvailability";
import { OWN_SIGN_IN_CODE } from "@/components/chat/model-picker/useEligibleHarnesses";
import { codersInProject, type CoderStart } from "@/pages/admin/harnesses/coder-start-model";
import { computerSignInPlace } from "@/pages/admin/harnesses/project-harness-model";
import { DEFAULT_PROJECT_ID } from "@/monitors/projects";

const NOW = Date.UTC(2026, 11, 23, 2, 0, 0);
const NOT_ALLOWED = 'Account pool "Team Pool" does not allow this harness. Nothing was started.';

function pool(harnessSignIns: AccountPool["harnessSignIns"]): AccountPool {
  return {
    id: "team",
    name: "Team Pool",
    isDefault: false,
    accountOrder: [],
    strategy: { kind: "inherit" },
    accountCount: 1,
    harnessSignIns,
  };
}

function signIn(nodeId: string, available = true) {
  return {
    profileId: `google-antigravity:${nodeId}`,
    provider: "google-antigravity",
    nodeId,
    status: available ? ("signed-in" as const) : ("expired" as const),
    available,
  };
}

const MACHINES = [
  { name: "local", kind: "local" as const, online: true },
  { name: "studio", kind: "sidekick" as const, online: true, nodeId: "node-on" },
  { name: "laptop", kind: "sidekick" as const, online: false, nodeId: "node-off" },
];

const PROJECT = { id: "proj", name: "Project One", defaultPoolId: "team", defaultPoolName: "Team Pool" };
const OTHER = { id: "other", name: "Project Two", defaultPoolId: null, defaultPoolName: null };

const CODER: HarnessCoderOverviewRow = {
  agentId: "coder",
  name: "Coder One",
  harnessId: "claude",
  harnessName: "Claude Code",
  transportMode: "endpoint-routed",
  machine: null,
  machineKind: "local",
  machineOnline: true,
  mayChange: "folder",
  projects: [PROJECT],
  agentPoolId: null,
  effectivePool: { poolId: "team", poolName: "Team Pool", source: "project", unreadable: false },
  seat: null,
  runningCount: 0,
  runningSessions: [],
};

/** A coder on its computer's own sign-in, which the page asks the runtime about by name. */
const AGY: HarnessCoderOverviewRow = {
  ...CODER,
  agentId: "agy",
  name: "Coder Two",
  harnessId: "antigravity",
  harnessName: "Antigravity CLI",
  transportMode: "machine-signed-in",
  machine: "studio",
  machineKind: "sidekick",
};
const NO_STARTS: ReadonlyMap<string, CoderStart> = new Map();

const OVERVIEW: HarnessesOverviewResponse = {
  now: NOW,
  projects: [PROJECT, OTHER],
  availableMachines: MACHINES,
  coders: [CODER],
};

function source(overview = OVERVIEW): HarnessManagerDataSource {
  return {
    getMachines: async () => ({ supported: false }),
    getMachine: async () => ({ supported: false }),
    getOverview: async () => ({ supported: true, data: overview }),
    getEffectivePool: async () => ({ supported: false }),
    setMachineSeatLimit: async () => {
      throw new Error("unknown method");
    },
    listSignIns: async () => ({ supported: false }),
    refreshSignIns: async () => ({ supported: false }),
    reauthSignIn: async () => {
      throw new Error("unknown method");
    },
    getQuota: async () => ({ supported: false }),
    refreshQuota: async () => ({ supported: false }),
  };
}

type Answer = { ok: boolean; payload?: unknown; error?: unknown };

/** The runtime's answer about a coder whose own sign-in passed the start's check. */
const CODER_STARTS: Answer = {
  ok: true,
  payload: { harnesses: [{ harness: "antigravity", eligible: true, code: OWN_SIGN_IN_CODE.checked }] },
};

function answerWith(
  eligible: (projectId: unknown) => Answer | Promise<Answer>,
  pools: AccountPool[],
  forCoder: Answer = CODER_STARTS,
) {
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "routing.eligibleHarnesses") return params?.agentId ? forCoder : await eligible(params?.projectId);
    if (method === "pools.list") return { ok: true, payload: { defaultPoolId: "team", pools, agentPools: {} } };
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
}

async function openProject(name: string, overview = OVERVIEW) {
  const view = render(
    <MemoryRouter initialEntries={["/admin/harnesses"]}>
      <HarnessManagerSourceProvider value={source(overview)}>
        <AdminHarnesses />
      </HarnessManagerSourceProvider>
    </MemoryRouter>,
  );
  await screen.findByText("Coder One");
  await pickProject(view.container, name);
  return view.container;
}

async function pickProject(container: HTMLElement, name: string) {
  fireEvent.click(container.querySelector("[data-coders-project-filter]") as HTMLElement);
  fireEvent.click(await screen.findByRole("option", { name }));
}

async function find(container: HTMLElement, selector: string): Promise<HTMLElement> {
  return await waitFor(() => {
    const el = container.querySelector<HTMLElement>(selector);
    expect(el).not.toBeNull();
    return el!;
  });
}

const askedFor = () =>
  state.gateway.request.mock.calls.filter(([method]) => method === "routing.eligibleHarnesses").map(([, p]) => p);

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  vi.stubGlobal("PointerEvent", MouseEvent);
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Coders with a project picked: which harnesses can start a new chat, and why not", () => {
  it("asks for the project alone and shows the runtime's sentences word for word, each once", async () => {
    answerWith(
      () => ({
        ok: true,
        payload: {
          pool: { id: "team", name: "Team Pool" },
          harnesses: [
            { harness: "arc", eligible: true },
            { harness: "claude", eligible: true, warning: "This may be charged as extra usage." },
            { harness: "codex", eligible: false, code: "x", reason: NOT_ALLOWED },
            { harness: "kimi", eligible: false, code: "x", reason: NOT_ALLOWED },
            { harness: "opencode", eligible: false, code: "y", reason: "A different sentence." },
          ],
        },
      }),
      [pool([])],
    );
    const container = await openProject("Project One");

    const available = await find(container, "[data-project-harnesses-available]");
    expect(available.textContent).toBe("Can start a new chat: Arc · Claude Code");
    expect(container.querySelector('[data-project-harness-warning="claude"]')?.textContent).toBe(
      "Claude Code: This may be charged as extra usage.",
    );
    expect(container.querySelector('[data-project-harness-refused="codex kimi"]')?.textContent).toBe(
      `Codex, Kimi Code: ${NOT_ALLOWED}`,
    );
    expect(container.querySelector('[data-project-harness-refused="opencode"]')?.textContent).toBe(
      "OpenCode: A different sentence.",
    );
    expect(askedFor()).toEqual([{ projectId: "proj" }]);
  });

  it("asks nothing until a project is picked", async () => {
    answerWith(() => ({ ok: true, payload: { harnesses: [] } }), [pool([])]);
    render(
      <MemoryRouter initialEntries={["/admin/harnesses"]}>
        <HarnessManagerSourceProvider value={source()}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Coder One");
    expect(askedFor()).toEqual([]);
  });

  it("marks Antigravity Offline when its computer is, though the runtime says it can run", async () => {
    answerWith(
      () => ({
        ok: true,
        payload: {
          pool: { id: "team", name: "Team Pool" },
          harnesses: [
            { harness: "arc", eligible: true },
            { harness: "antigravity", eligible: true },
          ],
        },
      }),
      [pool([signIn("node-off")])],
    );
    const container = await openProject("Project One");

    const held = await find(container, '[data-project-harness-held="antigravity"]');
    expect(held.textContent).toContain("Offline");
    expect(held.textContent).toContain("laptop");
    expect(container.querySelector("[data-project-harnesses-available]")?.textContent).toBe(
      "Can start a new chat: Arc",
    );
  });

  it("holds back a refusal for want of a sign-in list when the project has an Antigravity coder", async () => {
    const reason = 'Account pool "Team Pool" does not include a Antigravity CLI sign-in.';
    const refusal = { harness: "antigravity", eligible: false, code: "pool_sign_in_not_listed", reason };
    const answer = {
      pool: { id: "team", name: "Team Pool" },
      harnesses: [{ harness: "arc", eligible: true }, refusal],
    };
    const agy = AGY;
    const rowsWith = async (coders: HarnessCoderOverviewRow[], signInList: Record<string, unknown>) => {
      answerWith(() => ({ ok: true, payload: answer }), [{ ...pool(undefined), ...signInList }]);
      const container = await openProject("Project One", { ...OVERVIEW, coders });
      await find(container, "[data-project-harnesses]:not([aria-busy])");
      const held = container.querySelector('[data-project-harness-held="antigravity"]')?.textContent;
      const refused = container.querySelector('[data-project-harness-refused="antigravity"]')?.textContent;
      cleanup();
      return { held, refused };
    };

    expect(await rowsWith([CODER, agy], {})).toEqual({
      held: "Antigravity CLIDepends on the agent",
      refused: undefined,
    });
    const heldBack = { held: "Antigravity CLIDepends on the agent", refused: undefined };
    expect(await rowsWith([CODER, agy], { harnessSignInRefs: [] })).toEqual(heldBack);
    const shown = { held: undefined, refused: `Antigravity CLI: ${reason}` };
    expect(await rowsWith([CODER], {})).toEqual(shown);
    expect(await rowsWith([CODER, { ...agy, machine: "laptop", machineOnline: false }], {})).toEqual(shown);
  });

  it.each([
    "pool_sign_in_none_usable",
    "pool_sign_in_not_signed_in",
    "pool_sign_in_parked",
    "pool_sign_in_computer_missing",
  ])("holds back %s only when the project has an Antigravity coder that is online", async (code) => {
    const reason = 'No usable Antigravity CLI sign-in in account pool "Team Pool". Nothing was started.';
    const refusal = { harness: "antigravity", eligible: false, code, reason };
    const agy = AGY;
    const rowsWith = async (coders: HarnessCoderOverviewRow[]) => {
      answerWith(() => ({ ok: true, payload: { pool: { id: "team", name: "Team Pool" }, harnesses: [refusal] } }), [
        pool([signIn("node-off")]),
      ]);
      const container = await openProject("Project One", { ...OVERVIEW, coders });
      await find(container, "[data-project-harnesses]:not([aria-busy])");
      const held = container.querySelector('[data-project-harness-held="antigravity"]')?.textContent;
      const refused = container.querySelector('[data-project-harness-refused="antigravity"]')?.textContent;
      cleanup();
      return { held, refused };
    };
    expect(await rowsWith([CODER, agy])).toEqual({ held: "Antigravity CLIDepends on the agent", refused: undefined });
    expect(await rowsWith([CODER])).toEqual({ held: undefined, refused: `Antigravity CLI: ${reason}` });
  });

  it("doesn't call Antigravity refused for a damaged sign-in list when the project's coder has its own", async () => {
    const reason = 'Account pool "Team Pool" has an unreadable harness sign-in list. Nothing was started.';
    const refusal = { harness: "antigravity", eligible: false, code: "pool_sign_in_refs_unreadable", reason };
    answerWith(() => ({ ok: true, payload: { pool: { id: "team", name: "Team Pool" }, harnesses: [refusal] } }), [
      { ...pool(undefined), harnessSignInRefsError: "bad" },
    ]);
    const container = await openProject("Project One", { ...OVERVIEW, coders: [CODER, AGY] });
    const held = await find(container, '[data-project-harness-held="antigravity"]');
    expect(held.textContent).toBe("Antigravity CLIPool can't be read");
    expect(container.querySelector('[data-project-harness-refused="antigravity"]')).toBeNull();
  });

  it("takes an answer without a pool, for a project that has none", async () => {
    answerWith(() => ({ ok: true, payload: { harnesses: [{ harness: "arc", eligible: true }] } }), [pool([])]);
    const container = await openProject("Project Two");
    const available = await find(container, "[data-project-harnesses-available]");
    expect(available.textContent).toBe("Can start a new chat: Arc");
    expect(container.querySelector("[data-project-harnesses-error]")).toBeNull();
  });

  it("says when the check failed, and lists nothing as available", async () => {
    answerWith(() => ({ ok: false, error: { message: "Routing is unavailable." } }), [pool([])]);
    const container = await openProject("Project One");
    const error = await find(container, "[data-project-harnesses-error]");
    expect(error.textContent).toContain("Routing is unavailable.");
    expect(container.querySelector("[data-project-harnesses-available]")).toBeNull();
  });

  it.each([
    ["one pool", ["team"], false],
    ["one pool saved twice", ["team", " Team "], false],
    ["two pools", ["team", "default"], true],
    ["only a pool that isn't its own", ["default"], true],
    ["an unknown number of pools", undefined, false],
  ])("says whose answers these are when the project allows %s", async (_name, allowedPools, shown) => {
    const readable: AccountPool = { ...pool([]), allowedHarnessesPolicy: { mode: "all-compatible" } };
    answerWith(
      () => ({
        ok: true,
        payload: { pool: { id: "team", name: "Team Pool" }, harnesses: [{ harness: "arc", eligible: true }] },
      }),
      [readable],
    );
    const projects = [{ ...PROJECT, allowedPools }, OTHER];
    const container = await openProject("Project One", { ...OVERVIEW, projects });
    await find(container, "[data-project-harnesses-available]");
    expect(container.querySelector("[data-project-harnesses-pool-note]")?.textContent).toBe(
      shown ? "These answers are for Team Pool. An agent with its own pool may get different ones." : undefined,
    );
  });

  it("asks again when a computer comes online, with the old answer on screen until the new one is here", async () => {
    const offline = "No usable Antigravity CLI sign-in (laptop: computer is offline).";
    let settle: (answer: Answer) => void = () => {};
    const answers: Array<Answer | Promise<Answer>> = [
      { ok: true, payload: { harnesses: [{ harness: "antigravity", eligible: false, code: "x", reason: offline }] } },
      new Promise<Answer>((resolve) => {
        settle = resolve;
      }),
    ];
    answerWith(() => answers.shift()!, [pool([])]);
    const strip = (laptopOnline: boolean) => (
      <ProjectHarnessAvailability
        projectId="proj"
        coderStarts={NO_STARTS}
        poolName={null}
        allowedPools={undefined}
        data={{
          now: NOW,
          overviewSupported: true,
          coders: [],
          projects: [PROJECT],
          pools: [OPEN_DEFAULT],
          poolsSupported: true,
          availableMachines: MACHINES.map((m) => (m.name === "laptop" ? { ...m, online: laptopOnline } : { ...m })),
        }}
      />
    );
    const { container, rerender } = render(strip(false));
    await find(container, '[data-project-harness-refused="antigravity"]');
    rerender(strip(false));
    expect(askedFor()).toHaveLength(1);

    rerender(strip(true));
    await waitFor(() => expect(askedFor()).toHaveLength(2));
    expect(container.querySelector('[data-project-harness-refused="antigravity"]')?.textContent).toContain(offline);
    settle({ ok: true, payload: { harnesses: [{ harness: "arc", eligible: true }] } });
    await waitFor(() => expect(container.querySelector('[data-project-harness-refused="antigravity"]')).toBeNull());
  });

  it("asks again when a listed sign-in that had expired is signed in", async () => {
    answerWith(() => ({ ok: true, payload: { harnesses: [{ harness: "arc", eligible: true }] } }), []);
    const strip = (signedIn: boolean) => (
      <ProjectHarnessAvailability
        projectId="proj"
        coderStarts={NO_STARTS}
        poolName={null}
        allowedPools={undefined}
        data={{
          now: NOW,
          overviewSupported: true,
          coders: [],
          projects: [PROJECT],
          pools: [pool([signIn("node-on", signedIn)])],
          poolsSupported: true,
          availableMachines: MACHINES,
        }}
      />
    );
    const { container, rerender } = render(strip(false));
    await find(container, "[data-project-harnesses-available]");
    rerender(strip(false));
    expect(askedFor()).toHaveLength(1);
    rerender(strip(true));
    await waitFor(() => expect(askedFor()).toHaveLength(2));
  });

  it("never shows one project's answer under another", async () => {
    answerWith(
      (projectId) =>
        projectId === "proj"
          ? { ok: true, payload: { harnesses: [{ harness: "codex", eligible: true }] } }
          : new Promise<Answer>(() => {}),
      [pool([])],
    );
    const container = await openProject("Project One");
    await find(container, '[data-project-harness="codex"]');
    await pickProject(container, "Project Two");
    await find(container, '[data-coders-available-for-project="other"]');
    expect(container.querySelector("[data-project-harnesses]")).toBeNull();
  });
});

/** A Default Pool that allows every harness and never had a sign-in list. */
const OPEN_DEFAULT: AccountPool = {
  ...pool(undefined),
  id: "default",
  name: "Default Pool",
  isDefault: true,
  allowedHarnessesPolicy: { mode: "all-compatible" },
};

const STARTS: CoderStart = { state: "starts" };
const refusedAs = (code: string): CoderStart => ({ state: "refused", reason: "Not now.", code });
const HELD: CoderStart = { state: "depends-on-model", reason: "Not now.", code: OWN_SIGN_IN_CODE.held };

describe("computerSignInPlace", () => {
  const place = (
    harnessSignIns: AccountPool["harnessSignIns"],
    coders: Parameters<typeof computerSignInPlace>[0]["coders"] = [],
  ) =>
    computerSignInPlace({ pool: pool(harnessSignIns), hasPool: true, coders, machines: MACHINES, pools: [] });

  it("is online when one of the pool's usable sign-ins is on an online computer", () => {
    expect(place([signIn("node-on"), signIn("node-off")])).toEqual({
      state: "online",
      computers: ["studio"],
      onlySignIn: false,
    });
  });

  it("passes over a sign-in it can't use for a later one that works, as a start does", () => {
    const online = { state: "online", computers: ["studio"], onlySignIn: false };
    expect(place([signIn("node-off"), signIn("node-on")])).toEqual(online);
    // One that needs verifying and is turned off, one on an offline computer, and one that works.
    const needsVerifying = { ...signIn("node-gone", false), status: "needs-verifying" as const };
    expect(place([needsVerifying, signIn("node-off"), signIn("node-on")])).toEqual(online);
  });

  it("depends on the agent when the pool's sign-ins can't start but the project's coder has its own", () => {
    const of = (coder: HarnessCoderOverviewRow, start: CoderStart | undefined) =>
      place([signIn("node-off")], [{ coder, start }]).state;
    expect(of(AGY, STARTS)).toBe("depends-on-agent");
    expect(of(AGY, { state: "unknown", reason: "?" })).toBe("sign-in-unknown");
    expect(of(AGY, HELD)).toBe("depends-on-agent");
    // Refused for the coder too: by the runtime, or because its computer is offline.
    expect(of(AGY, refusedAs(OWN_SIGN_IN_CODE.refused))).toBe("offline");
    expect(of({ ...AGY, machine: "laptop", machineOnline: false }, STARTS)).toBe("offline");
  });

  it("takes a coder's answer about a sign-in over what the pool's list says of it", () => {
    const listed = [signIn("node-on")];
    const with_ = (code: string, more: AccountPool["harnessSignIns"] = []) =>
      place([...listed, ...more], [{ coder: AGY, start: code === HELD.code ? HELD : refusedAs(code) }]).state;
    expect(place(listed).state).toBe("online");
    expect(with_(OWN_SIGN_IN_CODE.refused)).toBe("unavailable");
    expect(with_(OWN_SIGN_IN_CODE.resting)).toBe("unavailable");
    expect(with_(OWN_SIGN_IN_CODE.held)).toBe("depends-on-agent");
    // A pool's refusal says nothing about the sign-in.
    expect(with_("pool_harness_not_allowed")).toBe("online");
    // A start passes over an expired one, and waits for one at its limit.
    const other = { ...signIn("node-on"), profileId: "google-antigravity:node-on~work", home: "work" };
    expect(with_(OWN_SIGN_IN_CODE.refused, [other])).toBe("online");
    expect(with_(OWN_SIGN_IN_CODE.resting, [other])).toBe("depends-on-agent");
  });

  it("is offline when every usable sign-in's computer is, even if a signed-out one is online", () => {
    expect(place([signIn("node-off"), signIn("node-on", false)]).state).toBe("offline");
  });

  it("is unavailable when the only sign-in on an online computer can't be used", () => {
    expect(place([signIn("node-on", false)]).state).toBe("unavailable");
  });

  it("doesn't call a sign-in unusable when nothing is stored about it, or it only needs verifying", () => {
    for (const status of ["unavailable", "needs-verifying"] as const) {
      expect(place([{ ...signIn("node-on", false), status }]).state).toBe("sign-in-unknown");
    }
    expect(place([{ ...signIn("node-on"), available: false }]).state).toBe("unavailable");
    const unsure = { ...signIn("node-on", false), status: "needs-verifying" as const };
    expect(place([signIn("node-off"), unsure]).state).toBe("sign-in-unknown");
  });

  it("is unknown for a computer that isn't in the machines list", () => {
    expect(place([signIn("node-gone")]).state).toBe("unknown");
  });
});

describe("computerSignInPlace for a project without a pool", () => {
  const stateOf = (
    pools: AccountPool[] | null,
    start: CoderStart | undefined = STARTS,
    coder: HarnessCoderOverviewRow | null = AGY,
  ) =>
    computerSignInPlace({
      pool: undefined,
      hasPool: false,
      coders: coder ? [{ coder, start }] : [],
      machines: MACHINES,
      pools,
    }).state;
  const withDefault = (change: Partial<AccountPool>) => [{ ...OPEN_DEFAULT, ...change }];
  const refused = refusedAs(OWN_SIGN_IN_CODE.refused);

  it("goes by the runtime's answer for the project's coder, whatever the pools' lists say", () => {
    for (const pools of [[OPEN_DEFAULT], withDefault({ harnessSignInsEmptied: true }), null]) {
      expect(stateOf(pools)).toBe("online");
    }
    expect(stateOf([OPEN_DEFAULT], refused)).toBe("unavailable");
    expect(stateOf([OPEN_DEFAULT], HELD)).toBe("depends-on-model");
    expect(stateOf([OPEN_DEFAULT], { state: "unknown", reason: "?" })).toBe("sign-in-unknown");
    expect(stateOf([OPEN_DEFAULT], undefined, { ...AGY, machineOnline: false })).toBe("offline");
    expect(stateOf([OPEN_DEFAULT], undefined, null)).toBe("unknown");
  });

  it("is online on another sign-in the Default Pool lists, when the coder's own can't start", () => {
    const pools = withDefault({ harnessSignIns: [{ ...signIn("node-on"), home: "work" }] });
    expect(stateOf(pools, refused)).toBe("online");
    expect(stateOf(pools, undefined, null)).toBe("online");
  });

  it("depends on the agent when only another pool lists one that works", () => {
    const other: AccountPool = {
      ...pool([{ ...signIn("node-on"), home: "work" }]),
      allowedHarnessesPolicy: { mode: "all-compatible" },
    };
    expect(stateOf([OPEN_DEFAULT, other], refused)).toBe("depends-on-agent");
  });

  it("claims nothing about a pool that can't be read", () => {
    expect(stateOf(null, refused)).toBe("pool-unread");
    expect(stateOf(withDefault({ allowedHarnessesPolicy: { mode: "invalid", reason: "bad" } }), refused)).toBe("pool-unread");
    expect(stateOf(withDefault({ harnessSignInRefsError: "bad" }), refused)).toBe("pool-unread");
    expect(stateOf(withDefault({ allowedHarnessesPolicy: undefined }), refused)).toBe("pool-unread");
  });
});

describe("codersInProject", () => {
  it("counts a coder linked to no project in the Default Project, and nowhere else", () => {
    const unlinked = { ...CODER, agentId: "unlinked", projects: [] };
    expect(codersInProject([CODER, unlinked], DEFAULT_PROJECT_ID)).toEqual([unlinked]);
    expect(codersInProject([CODER, unlinked], "proj")).toEqual([CODER]);
  });
});

describe("a pool's sign-in list from pools.list", () => {
  it("tells an emptied list from one that was never set", () => {
    const row = { id: "default", accountOrder: [], strategy: { kind: "inherit" } };
    expect(parseAccountPool({ ...row, harnessSignInRefs: [] })?.harnessSignInsEmptied).toBe(true);
    expect(parseAccountPool(row)).not.toHaveProperty("harnessSignInsEmptied");
  });
});
