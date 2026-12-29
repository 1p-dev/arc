/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  HarnessManagerSourceProvider,
  type HarnessManagerDataSource,
  type MachineListItem,
  type MachineQuotaSnapshot,
  type MachineSignInRecord,
} from "@/gateway/harnessManager";
import { forgetHarnessPools, type HarnessPoolView } from "@/gateway/harnessPool";

const state = vi.hoisted(() => ({
  gateway: {
    httpBaseUrl: "https://mai.example.test",
    request: vi.fn(async (_method: string, _params?: Record<string, unknown>): Promise<unknown> => ({ ok: false })),
    on: vi.fn(() => () => {}),
  },
  routing: {
    getTable: vi.fn(async () => ({ rules: [] })),
    setTable: vi.fn(async () => ({ diagnostics: [] })),
    setModelSwitch: vi.fn(async () => {}),
  },
  openWithPrompt: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn() },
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
vi.mock("@/site-assist/SiteAssistContext", () => ({
  useAssistDefinition: vi.fn(),
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt, activeDefinition: null }),
  useOptionalSiteAssist: () => ({ openWithPrompt: state.openWithPrompt, activeDefinition: null }),
}));
vi.mock("@/site-assist/AssistPrompt", () => ({ AssistExplainButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("sonner", () => ({ toast: state.toast }));

import AdminHarnesses from "@/pages/admin/AdminHarnesses";
import {
  canDirectReauthInDialog,
  canReauthSignInRow,
  formatSignInQuotaLine,
  instancesForHarness,
  isHarnessInstalledOnMachine,
  isValidSignInHomeName,
  offlineNextAction,
  osInfoForMachine,
} from "@/pages/admin/harnesses/harness-inventory-model";

const NOW = Date.UTC(2026, 11, 19, 21, 0, 0);

const MACHINES: MachineListItem[] = [
  {
    name: "dev-wsl",
    kind: "sidekick",
    nodeId: "node-wsl",
    displayName: "dev-wsl",
    online: true,
    connectionState: "online",
    platform: "linux",
    osLabel: "Ubuntu 24.04",
    setup: [
      { name: "antigravity", kind: "harness", installed: true, version: "1.5.30", checkedAt: NOW },
      { name: "claude", kind: "harness", installed: true, version: "2.1.4", checkedAt: NOW },
    ],
    notes: "",
    runningCount: 1,
    seatLimit: null,
  },
  {
    name: "dev-win",
    kind: "sidekick",
    nodeId: "node-win",
    displayName: "dev-win",
    online: true,
    connectionState: "online",
    platform: "win32",
    osLabel: "Windows 11",
    setup: [
      { name: "antigravity", kind: "harness", installed: true, version: "1.5.30", checkedAt: NOW },
    ],
    notes: "",
    runningCount: 0,
    seatLimit: null,
  },
  {
    name: "workstation-mac",
    kind: "sidekick",
    nodeId: "node-mac",
    displayName: "workstation-mac",
    online: false,
    connectionState: "offline",
    platform: "darwin",
    osLabel: "macOS 15",
    setup: [
      { name: "antigravity", kind: "harness", installed: true, checkedAt: NOW },
    ],
    notes: "",
    runningCount: 0,
    seatLimit: null,
  },
];

const SIGN_INS: MachineSignInRecord[] = [
  {
    id: "antigravity:node-wsl:default",
    storeId: "default",
    harness: "antigravity",
    machine: "dev-wsl",
    nodeId: "node-wsl",
    storeKind: "default-posix",
    isolated: true,
    profileId: "google-antigravity:wsl-default",
    customName: "Main Ultra",
    signedIn: true,
    email: "alpha@example.com",
    plan: "Google AI Ultra",
    probeStatus: "ok",
    agentIds: ["agy-pc"],
    limitHitsToday: 0,
  },
  {
    id: "antigravity:node-wsl:home:agy-d2",
    storeId: "home:agy-d2",
    home: "agy-d2",
    harness: "antigravity",
    machine: "dev-wsl",
    nodeId: "node-wsl",
    storeKind: "default-posix",
    isolated: true,
    profileId: "google-antigravity:wsl-d2",
    signedIn: true,
    email: "beta@example.com",
    plan: "Google AI Ultra",
    probeStatus: "ok",
    agentIds: ["agy-pc-d2"],
    limitHitsToday: 2,
  },
  {
    id: "antigravity:node-wsl:home:agy-d3",
    storeId: "home:agy-d3",
    home: "agy-d3",
    harness: "antigravity",
    machine: "dev-wsl",
    nodeId: "node-wsl",
    storeKind: "default-posix",
    isolated: true,
    signedIn: false,
    email: null,
    probeStatus: "ok",
    agentIds: [],
    limitHitsToday: 0,
  },
  {
    id: "antigravity:node-wsl:home:agy-d4",
    storeId: "home:agy-d4",
    home: "agy-d4",
    harness: "antigravity",
    machine: "dev-wsl",
    nodeId: "node-wsl",
    storeKind: "default-posix",
    isolated: true,
    signedIn: true,
    email: "gamma@example.com",
    probeStatus: "ok",
    agentIds: [],
    limitHitsToday: 0,
  },
  {
    id: "antigravity:node-win:file",
    storeId: "file",
    harness: "antigravity",
    machine: "dev-win",
    nodeId: "node-win",
    storeKind: "isolated-file",
    isolated: true,
    profileId: "google-antigravity:win-file",
    signedIn: true,
    email: "win@example.com",
    plan: "Google AI Pro",
    probeStatus: "ok",
    agentIds: [],
    limitHitsToday: 0,
  },
  {
    id: "antigravity:node-mac:default",
    storeId: "default",
    harness: "antigravity",
    machine: "workstation-mac",
    nodeId: "node-mac",
    storeKind: "default-posix",
    isolated: true,
    signedIn: true,
    email: "mac@example.com",
    probeStatus: "offline",
    agentIds: [],
    limitHitsToday: 0,
  },
];

const QUOTA_HEALTHY: MachineQuotaSnapshot = {
  status: "ok",
  groups: [
    {
      id: "gemini",
      name: "Gemini",
      minRemainingPercent: 84,
      holdingStarts: false,
      buckets: [
        { id: "weekly", name: "Weekly", window: "weekly", remainingPercent: 84, usedPercent: 16, remainingFraction: 0.84 },
        { id: "5h", name: "5-hour", window: "5h", remainingPercent: 100, usedPercent: 0, remainingFraction: 1 },
      ],
    },
  ],
};

const QUOTA_EXHAUSTED: MachineQuotaSnapshot = {
  status: "ok",
  groups: [
    {
      id: "gemini",
      name: "Gemini",
      minRemainingPercent: 0,
      holdingStarts: true,
      buckets: [
        { id: "weekly", name: "Weekly", window: "weekly", remainingPercent: 0, usedPercent: 100, remainingFraction: 0, resetAt: NOW + 3_600_000 },
      ],
    },
  ],
};

const CLAUDE_VIEW: HarnessPoolView = {
  harness: "claude",
  scope: "harness:claude",
  transportMode: "endpoint-routed",
  poolId: "pool-claude",
  poolName: "Claude Code Pool",
  routingProfile: "claude-code",
  profile: "claude-code",
  rule: {
    id: "harness-claude",
    enabled: true,
    when: [{ provider: "scope", value: "harness:claude" }],
    use: { models: ["anthropic/claude-opus-5-5"] },
  },
  onLimit: "fallover",
  readyAccounts: [
    { profileId: "anthropic:work", provider: "anthropic", label: "Work", state: "ready" },
  ],
  list: [],
  pools: [],
  sessions: [],
  settings: {
    maker: "Anthropic",
    reporting: { on: false, source: "default", switches: "", sources: [] },
    connectors: { on: true, source: "chosen", service: "claude.ai", switches: "", doc: "" },
  },
  now: NOW,
};

const CODEX_VIEW: HarnessPoolView = {
  ...CLAUDE_VIEW,
  harness: "codex",
  scope: "harness:codex",
  poolId: "default",
  poolName: "Default Pool",
  routingProfile: "codex",
  profile: "codex",
  settings: {
    maker: "OpenAI",
    reporting: { on: false, source: "default", switches: "", sources: [] },
  },
};

const ANTIGRAVITY_VIEW: HarnessPoolView = {
  harness: "antigravity",
  scope: "harness:antigravity",
  transportMode: "machine-signed-in",
  defaultMachineId: "node-wsl",
  machines: [],
  rule: null,
  onLimit: "fallover",
  list: [],
  pools: [],
  sessions: [],
  now: NOW,
};

function makeSource(overrides: Partial<HarnessManagerDataSource> = {}): HarnessManagerDataSource {
  return {
    getMachines: async () => ({ supported: true, data: { now: NOW, machines: MACHINES } }),
    getMachine: async () => ({ supported: false }),
    getOverview: async () => ({
      supported: true,
      data: {
        now: NOW,
        projects: [],
        availableMachines: [],
        coders: [
          {
            agentId: "agy-pc-d2",
            name: "Antigravity d2",
            harnessId: "antigravity",
            harnessName: "Antigravity CLI",
            transportMode: "machine-signed-in",
            machine: "dev-wsl",
            machineKind: "sidekick",
            machineOnline: true,
            mayChange: "anything",
            projects: [],
            agentPoolId: null,
            runningCount: 1,
            runningSessions: [
              { sessionKey: "agent:agy-pc-d2:acp:run-1", label: "Step 4", lastActivityAt: NOW - 10_000 },
            ],
          },
        ],
      },
    }),
    getEffectivePool: async () => ({ supported: false }),
    setMachineSeatLimit: async () => ({ name: "dev-wsl", seatLimit: null }),
    listSignIns: async () => ({ supported: true, data: { now: NOW, harness: "antigravity", signIns: SIGN_INS } }),
    refreshSignIns: async () => ({ supported: true, data: { now: NOW, harness: "antigravity", signIns: SIGN_INS } }),
    reauthSignIn: vi.fn(async ({ machine, storeId }) => ({
      ok: true as const,
      status: "started" as const,
      machine,
      nodeId: "node-wsl",
      storeId,
    })),
    getQuota: async () => ({
      supported: true,
      data: {
        harness: "antigravity",
        now: NOW,
        hold: { thresholdPercent: 3 },
        machines: [
          { nodeId: "node-wsl", storeId: "default", displayName: "dev-wsl", online: true, quota: QUOTA_HEALTHY },
          { nodeId: "node-wsl", storeId: "home:agy-d2", displayName: "dev-wsl", online: true, quota: QUOTA_EXHAUSTED },
          {
            nodeId: "node-win",
            storeId: "file",
            displayName: "dev-win",
            online: true,
            quota: { status: "not_reported", reason: "unsupported_version", groups: [] },
          },
        ],
      },
    }),
    refreshQuota: async () => ({ supported: false }),
    ...overrides,
  };
}

function setupGateway() {
  state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    if (method === "harnesses.pool.get") {
      const h = String(params?.harness ?? "claude");
      if (h === "antigravity") return { ok: true, payload: ANTIGRAVITY_VIEW };
      if (h === "codex") return { ok: true, payload: CODEX_VIEW };
      return { ok: true, payload: { ...CLAUDE_VIEW, harness: h, scope: `harness:${h}` } };
    }
    if (method === "providers.setAccountName") {
      return { ok: true, payload: { ok: true } };
    }
    if (method === "routing.profiles.set") {
      return { ok: true, payload: { profile: { id: params?.id } } };
    }
    return { ok: false, error: { message: `unknown method: ${method}` } };
  });
}

beforeEach(() => {
  forgetHarnessPools();
  state.gateway.request.mockReset();
  state.routing.getTable.mockReset().mockResolvedValue({ rules: [] });
  state.openWithPrompt.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
  setupGateway();
});

afterEach(() => {
  cleanup();
});

describe("harness-inventory-model", () => {
  it("classifies WSL, Windows (even when name mentions wsl), macOS, Linux, and missing platform accurately", () => {
    expect(osInfoForMachine({ name: "workstation-wsl", kind: "sidekick", platform: "linux", osLabel: "Ubuntu 24.04" })).toEqual({
      label: "WSL",
      isWindows: false,
      osKnown: true,
      supportsMultipleSignIns: true,
      defaultStoreId: "default",
    });
    // Authoritative platform win32 wins even when name contains "wsl".
    expect(osInfoForMachine({ name: "workstation-wsl-host", kind: "sidekick", platform: "win32", osLabel: "Windows 11" })).toEqual({
      label: "Windows",
      isWindows: true,
      osKnown: true,
      supportsMultipleSignIns: false,
      defaultStoreId: "file",
    });
    expect(osInfoForMachine({ name: "studio", kind: "sidekick", platform: "darwin" })).toMatchObject({
      label: "macOS",
      isWindows: false,
      osKnown: true,
      supportsMultipleSignIns: true,
    });
    // Missing platform keeps osKnown: false even when name looks like Linux/WSL/Windows.
    expect(osInfoForMachine({ name: "workstation-linux", kind: "sidekick" })).toMatchObject({
      label: "Linux",
      osKnown: false,
    });
    expect(osInfoForMachine({ name: "mystery-box", kind: "sidekick" })).toEqual({
      label: "Unknown OS",
      isWindows: false,
      osKnown: false,
      supportsMultipleSignIns: false,
      defaultStoreId: "default",
    });
  });

  it("follows install strength order (running > probe > recorded setup > Not checked) and still blocks on explicit not_installed probe", () => {
    const noSetupMachine: MachineListItem = { ...MACHINES[0], setup: [] };
    const staleFalseSetupMachine: MachineListItem = {
      ...MACHINES[0],
      setup: [{ name: "antigravity", kind: "harness", installed: false, checkedAt: NOW }],
    };
    // Missing setup entry is "Not checked" and never treated as not installed.
    expect(
      isHarnessInstalledOnMachine("antigravity", noSetupMachine, [
        { ...SIGN_INS[0], probeStatus: "not_checked" },
      ]),
    ).toBe(true);
    // Live ok probe counts.
    expect(
      isHarnessInstalledOnMachine("antigravity", noSetupMachine, [
        { ...SIGN_INS[0], probeStatus: "ok" },
      ]),
    ).toBe(true);
    // Running session counts even when setup says installed: false.
    expect(
      isHarnessInstalledOnMachine("antigravity", staleFalseSetupMachine, [], [
        {
          agentId: "agy-pc-d2",
          name: "Antigravity d2",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "dev-wsl",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "anything",
          projects: [],
          agentPoolId: null,
          runningCount: 1,
          runningSessions: [{ sessionKey: "agent:agy-pc-d2:acp:r1", label: "Work", lastActivityAt: NOW }],
        },
      ]),
    ).toBe(true);
    // Recorded setup installed: true counts; explicit not_installed probe still blocks.
    expect(isHarnessInstalledOnMachine("antigravity", MACHINES[0], [])).toBe(true);
    expect(
      isHarnessInstalledOnMachine("antigravity", MACHINES[0], [
        { ...SIGN_INS[0], probeStatus: "not_installed" },
      ]),
    ).toBe(false);
  });

  it("guards per-row Sign in again against reauthAllowed=false, desktop store, not_installed, missing platform, and unused home:*", () => {
    const baseInst = {
      machineName: "dev-wsl",
      machineKind: "sidekick" as const,
      online: true,
      osKnown: true,
      isWindows: false,
      installed: true,
      installEvidence: { kind: "probe-ok" as const },
    };
    expect(canReauthSignInRow(baseInst, SIGN_INS[0]).allowed).toBe(true);
    expect(canReauthSignInRow(baseInst, { ...SIGN_INS[0], reauthAllowed: false }).allowed).toBe(false);
    expect(canReauthSignInRow(baseInst, { ...SIGN_INS[0], storeId: "desktop" }).allowed).toBe(false);
    expect(canReauthSignInRow(baseInst, { ...SIGN_INS[0], probeStatus: "not_installed" }).allowed).toBe(false);
    expect(canReauthSignInRow({ ...baseInst, osKnown: false }, SIGN_INS[0]).allowed).toBe(false);
    // home:* with agentIds present is allowed; home:* with empty agentIds is refused by runtime homeInUse.
    expect(canReauthSignInRow(baseInst, SIGN_INS[1]).allowed).toBe(true);
    expect(canReauthSignInRow(baseInst, SIGN_INS[2]).allowed).toBe(false);
  });

  it("keeps running non-coder sessions visible when an idle coder exists on the same machine, and omits Devices link for SSH", () => {
    const instances = instancesForHarness({
      harnessId: "antigravity",
      transportMode: "machine-signed-in",
      machines: [MACHINES[0]],
      machinesSupported: true,
      signIns: [SIGN_INS[0]],
      coders: [
        {
          agentId: "idle-agy",
          name: "Idle Agy",
          harnessId: "antigravity",
          harnessName: "Antigravity CLI",
          transportMode: "machine-signed-in",
          machine: "dev-wsl",
          machineKind: "sidekick",
          machineOnline: true,
          mayChange: "folder",
          projects: [],
          agentPoolId: null,
          runningCount: 0,
          runningSessions: [],
        },
      ],
      view: {
        ...ANTIGRAVITY_VIEW,
        machines: [
          {
            nodeId: "node-wsl",
            displayName: "dev-wsl",
            online: true,
            signedIn: true,
            quotaState: "healthy",
            activeSessions: 2,
            staleSessions: 0,
          },
        ],
      },
    });
    expect(instances[0].runningCount).toBe(2);
    expect(
      offlineNextAction({ machineName: "build-ssh", online: false, connectionKind: "ssh" }),
    ).toEqual({
      text: "build-ssh is reached over SSH. Verify SSH access if sessions cannot start there.",
      showDevicesLink: false,
    });
  });

  it("validates isolated home folder names", () => {
    expect(isValidSignInHomeName("")).toBe(true);
    expect(isValidSignInHomeName("agy-d3")).toBe(true);
    expect(isValidSignInHomeName("work_2.home")).toBe(true);
    expect(isValidSignInHomeName("../escape")).toBe(false);
    expect(isValidSignInHomeName("bad space")).toBe(false);
  });

  it("only allows direct reauth for installed online Sidekick default/Windows stores", () => {
    const wslOs = osInfoForMachine(MACHINES[0]);
    const winOs = osInfoForMachine(MACHINES[1]);
    const macOs = osInfoForMachine(MACHINES[2]);
    const target = { harnessId: "antigravity", harnessLabel: "Antigravity CLI", isMachineSignIn: true };

    expect(canDirectReauthInDialog({ target, machine: MACHINES[0], os: wslOs, signInMode: "default", alreadyInstalled: true })).toBe(true);
    expect(canDirectReauthInDialog({ target, machine: MACHINES[0], os: wslOs, signInMode: "extra-home", alreadyInstalled: true })).toBe(false);
    expect(canDirectReauthInDialog({ target, machine: MACHINES[0], os: wslOs, signInMode: "default", alreadyInstalled: false })).toBe(false);
    expect(canDirectReauthInDialog({ target, machine: MACHINES[1], os: winOs, signInMode: "extra-home", alreadyInstalled: true })).toBe(true);
    expect(canDirectReauthInDialog({ target, machine: MACHINES[2], os: macOs, signInMode: "default", alreadyInstalled: true })).toBe(false);
    expect(
      canDirectReauthInDialog({
        target: { harnessId: "claude", harnessLabel: "Claude Code", isMachineSignIn: false },
        machine: MACHINES[0],
        os: wslOs,
        signInMode: "default",
        alreadyInstalled: true,
      }),
    ).toBe(false);
  });

  it("preserves orphan sign-ins whose machine is missing from machines.list", () => {
    const instances = instancesForHarness({
      harnessId: "antigravity",
      transportMode: "machine-signed-in",
      machines: [],
      machinesSupported: true,
      signIns: [SIGN_INS[0]],
      coders: [],
    });
    expect(instances).toHaveLength(1);
    expect(instances[0].machineName).toBe("dev-wsl");
    expect(instances[0].signIns).toHaveLength(1);
  });

  it("formats each sign-in quota figure as left and tones each figure by its own value", () => {
    const mixedQuota: MachineQuotaSnapshot = {
      status: "ok",
      groups: [
        {
          id: "gemini",
          name: "Gemini Models",
          minRemainingPercent: 64,
          holdingStarts: false,
          buckets: [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 88, usedPercent: 12, remainingFraction: 0.88 },
            { id: "gemini-5h", name: "5h", window: "5h", remainingPercent: 64, usedPercent: 36, remainingFraction: 0.64 },
          ],
        },
        {
          id: "claude-gpt",
          name: "Claude and GPT models",
          minRemainingPercent: 0,
          holdingStarts: false,
          buckets: [
            { id: "cg-weekly", name: "Weekly", window: "weekly", remainingPercent: 47, usedPercent: 53, remainingFraction: 0.47 },
            { id: "cg-5h", name: "5h", window: "5h", remainingPercent: 0, usedPercent: 100, remainingFraction: 0, resetAt: NOW + 3 * 3_600_000 },
          ],
        },
      ],
    };

    const line = formatSignInQuotaLine(SIGN_INS[0], mixedQuota, true, NOW);
    expect(line).not.toBeNull();
    expect(line!.text).toBe(
      "Gemini 88% left this week · 64% left in 5h · Claude & GPT 47% left this week · 0% left in 5h (resets in 3h)",
    );

    const toneFor = (needle: string) => line!.segments.find((s) => s.text.includes(needle))?.tone;
    expect(toneFor("88% left this week")).toBe("quiet");
    expect(toneFor("64% left in 5h")).toBe("quiet");
    expect(toneFor("47% left this week")).toBe("quiet");
    expect(toneFor("0% left in 5h")).toBe("alert");

    // Warning at <= 20% left or when holding starts, without tainting healthy sibling buckets.
    const lowAndHoldQuota: MachineQuotaSnapshot = {
      status: "ok",
      groups: [
        {
          id: "gemini",
          name: "Gemini Models",
          minRemainingPercent: 5,
          holdingStarts: false,
          buckets: [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 5, usedPercent: 95, remainingFraction: 0.05 },
            { id: "gemini-5h", name: "5h", window: "5h", remainingPercent: 100, usedPercent: 0, remainingFraction: 1 },
          ],
        },
        {
          id: "claude-gpt",
          name: "Claude and GPT models",
          minRemainingPercent: 25,
          holdingStarts: true,
          buckets: [
            { id: "cg-weekly", name: "Weekly", window: "weekly", remainingPercent: 25, usedPercent: 75, remainingFraction: 0.25 },
            { id: "cg-5h", name: "5h", window: "5h", remainingPercent: 90, usedPercent: 10, remainingFraction: 0.9 },
          ],
        },
      ],
    };
    const lowLine = formatSignInQuotaLine(SIGN_INS[0], lowAndHoldQuota, true, NOW);
    expect(lowLine!.segments.find((s) => s.text.includes("5% left this week"))?.tone).toBe("automatic");
    expect(lowLine!.segments.find((s) => s.text.includes("100% left in 5h"))?.tone).toBe("quiet");
    expect(lowLine!.segments.find((s) => s.text.includes("25% left this week"))?.tone).toBe("automatic");
    expect(lowLine!.segments.find((s) => s.text.includes("90% left in 5h"))?.tone).toBe("quiet");
  });
});

describe("Harnesses inventory and Set up", () => {
  it("lists Arc built in first, Antigravity sign-ins across WSL/Windows/offline macOS, quota states, and pool tab links", async () => {
    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");

    const rows = [...container.querySelectorAll("[data-harness-inventory-row]")].map((el) =>
      el.getAttribute("data-harness-inventory-row"),
    );
    expect(rows[0]).toBe("arc");
    expect(rows[1]).toBe("antigravity");
    expect(rows).toContain("claude");
    expect(rows).toContain("codex");

    // WSL instance: installed software, 4 sign-ins, 1 running session kept apart, + Add another sign-in present.
    const wslInst = container.querySelector('[data-harness-instance="antigravity:dev-wsl"]') as HTMLElement;
    expect(wslInst.textContent).toContain("WSL");
    expect(wslInst.textContent).toContain("Installed · v1.5.30");
    expect(wslInst.textContent).toContain("1 running");
    expect(wslInst.querySelector('[data-add-signin-on-machine="dev-wsl"]')).not.toBeNull();
    expect(wslInst.querySelector('[data-harness-signin-quota="antigravity:node-wsl:default"]')?.textContent).toContain("84% left this week");
    expect(wslInst.querySelector('[data-harness-signin-quota="antigravity:node-wsl:home:agy-d2"]')?.textContent).toContain("0% left this week");
    expect(wslInst.querySelector('[data-harness-signin-quota="antigravity:node-wsl:home:agy-d2"]')?.textContent).toContain("2 limit hits today");
    expect(wslInst.querySelector('[data-harness-instance-signin="antigravity:node-wsl:home:agy-d3"]')?.textContent).toContain("Signed out");
    // Unused home:* sign-in rows (agentIds: []) disable Sign in again to match runtime homeInUse guard.
    expect(
      wslInst.querySelector('[data-harness-instance-signin-reauth="antigravity:node-wsl:home:agy-d3"]'),
    ).toBeDisabled();
    // Active home:* sign-in row (agentIds: ["agy-pc-d2"]) keeps Sign in again enabled.
    expect(
      wslInst.querySelector('[data-harness-instance-signin-reauth="antigravity:node-wsl:home:agy-d2"]'),
    ).not.toBeDisabled();

    // Windows instance: idle, single isolated store note, no "+ Add another sign-in", unknown quota text.
    const winInst = container.querySelector('[data-harness-instance="antigravity:dev-win"]') as HTMLElement;
    expect(winInst.textContent).toContain("Windows");
    expect(winInst.textContent).toContain("Idle");
    expect(winInst.querySelector('[data-add-signin-on-machine="dev-win"]')).toBeNull();
    expect(winInst.querySelector("[data-windows-single-store-note]")).not.toBeNull();
    expect(winInst.querySelector('[data-harness-signin-quota="antigravity:node-win:file"]')?.textContent).toContain(
      "Quota not reported",
    );

    // Offline macOS instance: offline guidance with Devices link and Sign in again disabled.
    const macInst = container.querySelector('[data-harness-instance="antigravity:workstation-mac"]') as HTMLElement;
    expect(macInst.querySelector('[data-harness-instance-offline="workstation-mac"]')?.textContent).toContain(
      "workstation-mac is offline. Reconnect Sidekick on it or choose another computer.",
    );
    expect(
      macInst.querySelector('[data-harness-instance-signin-reauth="antigravity:node-mac:default"]'),
    ).toBeDisabled();

    // Claude Code: pool tab link points to /admin/accounts?pool=pool-claude, Connectors preserved.
    const claudeRow = container.querySelector('[data-harness-inventory-row="claude"]') as HTMLElement;
    expect(claudeRow.querySelector('[data-harness-pool-link="pool-claude"]')).toHaveAttribute(
      "href",
      "/admin/accounts?pool=pool-claude",
    );
    expect(claudeRow.textContent).toContain("Connectors:");
    expect(claudeRow.textContent).toContain("On");
  });

  it("renders per-figure tones in the Harnesses sign-in quota line so an empty bucket does not redden healthy figures", async () => {
    const mixedQuota: MachineQuotaSnapshot = {
      status: "ok",
      groups: [
        {
          id: "gemini",
          name: "Gemini Models",
          minRemainingPercent: 64,
          holdingStarts: false,
          buckets: [
            { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 88, usedPercent: 12, remainingFraction: 0.88 },
            { id: "gemini-5h", name: "5h", window: "5h", remainingPercent: 64, usedPercent: 36, remainingFraction: 0.64 },
          ],
        },
        {
          id: "claude-gpt",
          name: "Claude and GPT models",
          minRemainingPercent: 0,
          holdingStarts: false,
          buckets: [
            { id: "cg-weekly", name: "Weekly", window: "weekly", remainingPercent: 47, usedPercent: 53, remainingFraction: 0.47 },
            { id: "cg-5h", name: "5h", window: "5h", remainingPercent: 0, usedPercent: 100, remainingFraction: 0, resetAt: NOW + 3 * 3_600_000 },
          ],
        },
      ],
    };

    const source = makeSource({
      getQuota: async () => ({
        supported: true,
        data: {
          harness: "antigravity",
          now: NOW,
          hold: { thresholdPercent: 3 },
          machines: [
            { nodeId: "node-wsl", storeId: "default", displayName: "dev-wsl", online: true, quota: mixedQuota },
          ],
        },
      }),
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");
    const quotaEl = container.querySelector('[data-harness-signin-quota="antigravity:node-wsl:default"]') as HTMLElement;
    expect(quotaEl).not.toBeNull();
    expect(quotaEl.className).not.toContain("text-destructive");

    const spans = [...quotaEl.querySelectorAll("span[data-quota-tone]")];
    const spanFor = (text: string) => spans.find((el) => el.textContent?.includes(text)) as HTMLElement | undefined;

    const geminiWk = spanFor("88% left this week");
    const gemini5h = spanFor("64% left in 5h");
    const cgWk = spanFor("47% left this week");
    const cg5h = spanFor("0% left in 5h");

    expect(geminiWk?.getAttribute("data-quota-tone")).toBe("quiet");
    expect(geminiWk?.className ?? "").not.toContain("text-destructive");
    expect(gemini5h?.getAttribute("data-quota-tone")).toBe("quiet");
    expect(cgWk?.getAttribute("data-quota-tone")).toBe("quiet");
    expect(cg5h?.getAttribute("data-quota-tone")).toBe("alert");
    expect(cg5h?.className).toContain("text-destructive");
  });

  it("wires per-sign-in Sign in again directly to harnesses.signIns.reauth", async () => {
    const reauthMock = vi.fn(async ({ machine, storeId }) => ({
      ok: true as const,
      status: "started" as const,
      machine,
      nodeId: "node-wsl",
      storeId,
    }));
    const source = makeSource({ reauthSignIn: reauthMock });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");
    const btn = container.querySelector(
      '[data-harness-instance-signin-reauth="antigravity:node-wsl:home:agy-d2"]',
    ) as HTMLElement;
    fireEvent.click(btn);

    await waitFor(() => expect(reauthMock).toHaveBeenCalledTimes(1));
    expect(reauthMock).toHaveBeenCalledWith({
      harness: "antigravity",
      machine: "dev-wsl",
      storeId: "home:agy-d2",
    });
  });

  it("wires Set up to prefilled Site Assist draft for adding a second WSL home (pointing to pools, never agent creation) and to direct reauth for existing default home", async () => {
    const reauthMock = vi.fn(async ({ machine, storeId }) => ({
      ok: true as const,
      status: "started" as const,
      machine,
      nodeId: "node-wsl",
      storeId,
    }));
    const source = makeSource({ reauthSignIn: reauthMock });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");

    // 1. Add another sign-in on WSL -> opens Set up in extra-home mode -> validates & opens Site Assist in draft mode.
    fireEvent.click(container.querySelector('[data-add-signin-on-machine="dev-wsl"]') as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    const homeInput = within(dialog).getByLabelText(/Home folder name/i);

    fireEvent.change(homeInput, { target: { value: "../bad" } });
    expect(within(dialog).getByRole("alert")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Open in assistant/i })).toBeDisabled();

    fireEvent.change(homeInput, { target: { value: "agy-d5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Open in assistant/i }));

    expect(state.openWithPrompt).toHaveBeenCalledTimes(1);
    const [promptText, opts] = state.openWithPrompt.mock.calls[0];
    expect(opts).toEqual({ mode: "draft" });
    expect(promptText).toContain("agy-d5");
    expect(promptText).toContain("dev-wsl");
    expect(promptText).toContain("Accounts & Pools");
    expect(promptText).toContain("do not create a new agent");

    // 2. Switch to Default home on installed online WSL -> runs direct reauthSignIn.
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="antigravity"]') as HTMLElement);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByRole("radio", { name: "Default home" }));
    fireEvent.click(within(dialog2).getByRole("button", { name: /Sign in on dev-wsl/i }));

    await waitFor(() => expect(reauthMock).toHaveBeenCalledTimes(1));
    expect(reauthMock).toHaveBeenCalledWith({
      harness: "antigravity",
      machine: "dev-wsl",
      storeId: "default",
    });
  });

  it("wires endpoint-routed Set up to prefilled Site Assist draft using harness_setup", async () => {
    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="codex"]') as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /Open in assistant/i }));

    expect(state.openWithPrompt).toHaveBeenCalledTimes(1);
    const [promptText, opts] = state.openWithPrompt.mock.calls[0];
    expect(opts).toEqual({ mode: "draft" });
    expect(promptText).toContain("harness_setup");
    expect(promptText).toContain("codex");
    expect(promptText).toContain("Do not create extra agents");
  });

  it("shows an honest warning notice with Retry when machines.list fails instead of claiming not installed", async () => {
    const source = makeSource({
      getMachines: async () => {
        throw new Error("Machines service unavailable");
      },
    });
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Antigravity CLI");
    await waitFor(() => {
      const agy = container.querySelector('[data-harness-inventory-row="antigravity"]') as HTMLElement;
      expect(agy.textContent).toContain("Machines service unavailable");
      expect(agy.textContent).not.toContain("Not installed on any computer yet");
    });
  });

  it("supports Windows single-store direct reauth in Set up and blocks direct reauth on offline computers", async () => {
    vi.stubGlobal("PointerEvent", MouseEvent);
    if (!HTMLElement.prototype.hasPointerCapture) {
      HTMLElement.prototype.hasPointerCapture = () => false;
    }
    if (!HTMLElement.prototype.scrollIntoView) {
      HTMLElement.prototype.scrollIntoView = () => {};
    }

    const reauthMock = vi.fn(async ({ machine, storeId }) => ({
      ok: true as const,
      status: "started" as const,
      machine,
      nodeId: "node-win",
      storeId,
    }));
    const source = makeSource({ reauthSignIn: reauthMock });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="antigravity"]') as HTMLElement);
    const dialog = await screen.findByRole("dialog");

    // Pick Windows computer -> Native Windows notice + direct reauth with storeId: "file".
    fireEvent.click(within(dialog).getByLabelText("Computer"));
    fireEvent.click(await screen.findByRole("option", { name: /dev-win · Windows/i }));
    expect(dialog.querySelector("[data-setup-windows-store-notice]")).not.toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Sign in on dev-win/i }));

    await waitFor(() => expect(reauthMock).toHaveBeenCalledTimes(1));
    expect(reauthMock).toHaveBeenCalledWith({
      harness: "antigravity",
      machine: "dev-win",
      storeId: "file",
    });

    // Pick offline macOS computer -> offline warning notice and routes via assistant, never direct reauth.
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="antigravity"]') as HTMLElement);
    const dialog2 = await screen.findByRole("dialog");
    fireEvent.click(within(dialog2).getByLabelText("Computer"));
    fireEvent.click(await screen.findByRole("option", { name: /workstation-mac · macOS/i }));
    expect(dialog2.querySelector("[data-setup-offline-notice]")).not.toBeNull();
    expect(dialog2.querySelector("[data-setup-reauth-button]")).toBeNull();
    expect(dialog2.querySelector("[data-setup-assist-button]")).not.toBeNull();
    vi.unstubAllGlobals();
  });

  it("supports inline rename of a sign-in row inside an expanded instance", async () => {
    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");
    const row = container.querySelector('[data-harness-instance-signin="antigravity:node-wsl:default"]') as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /Rename Main Ultra/i }));
    const input = within(row).getByRole("textbox");
    fireEvent.change(input, { target: { value: "Work Ultra" } });
    fireEvent.submit(input.closest("form")!);

    await waitFor(() =>
      expect(state.gateway.request).toHaveBeenCalledWith("providers.setAccountName", {
        profileId: "google-antigravity:wsl-default",
        name: "Work Ultra",
      }),
    );
  });

  it("shows loading copy instead of Not available yet while machines.list is still pending", async () => {
    let resolveMachines!: (value: { supported: true; data: { now: number; machines: MachineListItem[] } }) => void;
    const pendingMachines = new Promise<{ supported: true; data: { now: number; machines: MachineListItem[] } }>(
      (resolve) => {
        resolveMachines = resolve;
      },
    );
    const source = makeSource({
      getMachines: () => pendingMachines,
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Antigravity CLI");
    const agyRow = container.querySelector('[data-harness-inventory-row="antigravity"]') as HTMLElement;
    expect(agyRow.textContent).toContain("Checking computers…");
    expect(agyRow.querySelector("[data-harness-instances-loading]")?.textContent).toContain("Loading computers…");
    expect(agyRow.textContent).not.toContain("Not available yet");

    // Set up dialog also distinguishes loading from unsupported.
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="antigravity"]') as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.querySelector("[data-setup-machines-status]")?.textContent).toContain("Loading registered computers…");

    resolveMachines({ supported: true, data: { now: NOW, machines: MACHINES } });
    await screen.findByText("Main Ultra");
  });

  it("reloads both pool views and machine inventory on Refresh, and triggers zero extra RPCs when expanding a collapsed harness", async () => {
    const getMachines = vi.fn(async () => ({ supported: true as const, data: { now: NOW, machines: MACHINES } }));
    const refreshSignIns = vi.fn(async () => ({
      supported: true as const,
      data: { now: NOW, harness: "antigravity", signIns: SIGN_INS },
    }));
    const refreshQuota = vi.fn(async () => ({ supported: false as const }));
    const source = makeSource({ getMachines, refreshSignIns, refreshQuota });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");
    const poolCallsBeforeExpand = state.gateway.request.mock.calls.filter(([m]) => m === "harnesses.pool.get").length;
    const machineCallsBeforeExpand = getMachines.mock.calls.length;

    // Expanding collapsed Codex triggers zero extra RPCs.
    fireEvent.click(container.querySelector('[data-harness-inventory-toggle="codex"]') as HTMLElement);
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "harnesses.pool.get").length).toBe(poolCallsBeforeExpand);
    expect(getMachines.mock.calls.length).toBe(machineCallsBeforeExpand);

    // Clicking Refresh reloads both harnesses.pool.get and machines/signIns/quota once.
    const refreshBtn = within(container.querySelector('[data-tab-header-actions="true"]') as HTMLElement).getByRole(
      "button",
      { name: "Refresh" },
    );
    fireEvent.click(refreshBtn);

    await waitFor(() => expect(getMachines.mock.calls.length).toBe(machineCallsBeforeExpand + 1));
    expect(refreshSignIns).toHaveBeenCalledTimes(1);
    expect(refreshQuota).toHaveBeenCalledTimes(1);
    expect(state.gateway.request.mock.calls.filter(([m]) => m === "harnesses.pool.get").length).toBeGreaterThan(
      poolCallsBeforeExpand,
    );
  });

  it("renders no default-machine control or Default machine tag across Harnesses overview, Machines tab, and Antigravity detail view even when defaultMachineId is stored", async () => {
    const source = makeSource();
    const agyDetailView: HarnessPoolView = {
      ...ANTIGRAVITY_VIEW,
      defaultMachineId: "node-wsl",
      quotaHold: { thresholdPercent: 3, defaultPercent: 3 },
      machines: [
        {
          nodeId: "node-wsl",
          name: "dev-wsl",
          displayName: "dev-wsl",
          online: true,
          signedIn: true,
          quotaState: "healthy",
          activeSessions: 1,
          staleSessions: 0,
        },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        const h = String(params?.harness ?? "claude");
        if (h === "antigravity") return { ok: true, payload: agyDetailView };
        if (h === "codex") return { ok: true, payload: CODEX_VIEW };
        return { ok: true, payload: { ...CLAUDE_VIEW, harness: h, scope: `harness:${h}` } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    // 1. Harnesses overview tab: no "Default" tag on the dev-wsl instance row.
    const overview = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Main Ultra");
    const wslInst = overview.container.querySelector('[data-harness-instance="antigravity:dev-wsl"]') as HTMLElement;
    expect(within(wslInst).queryByText("Default")).toBeNull();
    expect(overview.container.querySelector("[data-harness-default-machine-row]")).toBeNull();
    overview.unmount();

    // 2. Machines tab: no data-machine-default tag on dev-wsl.
    const machinesView = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=machines"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByText("Main Ultra");
    expect(machinesView.container.querySelector("[data-machine-default]")).toBeNull();
    expect(machinesView.container.querySelector("[data-harness-default-machine-row]")).toBeNull();
    machinesView.unmount();

    // 3. Antigravity detail page: no Default machine row or Default tag, while Quota hold stays.
    const detail = render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Quota hold" });
    expect(detail.container.querySelector("[data-harness-default-machine-row]")).toBeNull();
    expect(detail.container.querySelector("[data-harness-default-machine-select]")).toBeNull();
    expect(screen.queryByText(/Default machine for new sessions/i)).toBeNull();
    expect(screen.queryByRole("combobox", { name: /Default machine/i })).toBeNull();
    const machineRow = detail.container.querySelector('[data-harness-machine="node-wsl"]') as HTMLElement;
    expect(within(machineRow).queryByText("Default")).toBeNull();
    expect(detail.container.querySelector("[data-harness-quota-hold-row]")).not.toBeNull();
  });

  it("gives compact links, At a limit segments, and running pill a centred 44px coarse-pointer reach pseudo-element", async () => {
    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Main Ultra");

    const claudeRow = container.querySelector('[data-harness-inventory-row="claude"]') as HTMLElement;
    const fallbackPoolLink = claudeRow.querySelector('[data-harness-fallback-pool-link="pool-claude"]') as HTMLElement;
    const modelChainLink = claudeRow.querySelector('[data-harness-model-chain-link="claude"]') as HTMLElement;
    const switchAccountBtn = within(claudeRow).getByRole("radio", { name: "Switch account" });
    const waitBtn = within(claudeRow).getByRole("radio", { name: "Wait" });

    const wslInst = container.querySelector('[data-harness-instance="antigravity:dev-wsl"]') as HTMLElement;
    const runningLink = within(wslInst).getByRole("link", { name: /1 running/i });

    const macOffline = container.querySelector('[data-harness-instance-offline="workstation-mac"]') as HTMLElement;
    const devicesLink = within(macOffline).getByRole("link", { name: "Devices" });

    for (const el of [fallbackPoolLink, modelChainLink, switchAccountBtn, waitBtn, runningLink, devicesLink]) {
      expect(el).not.toBeNull();
      expect(el.className).toContain("relative");
      expect(el.className).toContain("[@media(pointer:coarse)]:before:absolute");
      expect(el.className).toContain("[@media(pointer:coarse)]:before:h-11");
      expect(el.className).toContain("[@media(pointer:coarse)]:before:w-[max(100%,44px)]");
      expect(el.className).toContain("[@media(pointer:coarse)]:before:-translate-x-1/2");
      expect(el.className).toContain("[@media(pointer:coarse)]:before:-translate-y-1/2");
    }
  });

  it("ranks install evidence as running session > sign-in probe > recorded setup with date > Not checked (never not detected)", async () => {
    const RECORDED_AT = Date.UTC(2026, 11, 16, 12, 0, 0);
    const localMachine: MachineListItem = {
      name: "local",
      kind: "local",
      online: true,
      connectionState: "online",
      platform: "linux",
      osLabel: "Ubuntu 24.04",
      setup: [], // No setup entry on local!
      notes: "",
      runningCount: 1,
      seatLimit: null,
    };
    const recordedMachine: MachineListItem = {
      name: "build-linux",
      kind: "sidekick",
      nodeId: "node-build",
      online: true,
      connectionState: "online",
      platform: "linux",
      osLabel: "Ubuntu 24.04",
      setup: [{ name: "claude", kind: "harness", installed: true, version: "2.1.4", checkedAt: RECORDED_AT }],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    };
    const uncheckedMachine: MachineListItem = {
      name: "spare-linux",
      kind: "sidekick",
      nodeId: "node-spare",
      online: true,
      connectionState: "online",
      platform: "linux",
      osLabel: "Ubuntu 24.04",
      setup: [],
      notes: "",
      runningCount: 0,
      seatLimit: null,
    };

    const source = makeSource({
      getMachines: async () => ({
        supported: true,
        data: { now: NOW, machines: [localMachine, recordedMachine, uncheckedMachine] },
      }),
      getOverview: async () => ({
        supported: true,
        data: {
          now: NOW,
          projects: [],
          availableMachines: [],
          coders: [
            {
              agentId: "claude-local",
              name: "Claude Local",
              harnessId: "claude",
              harnessName: "Claude Code",
              transportMode: "endpoint-routed",
              machine: null, // local
              machineKind: "local",
              machineOnline: true,
              mayChange: "folder",
              projects: [],
              agentPoolId: null,
              runningCount: 1,
              runningSessions: [
                { sessionKey: "agent:claude-local:acp:run-1", label: "Active work", lastActivityAt: NOW - 5_000 },
              ],
            },
            {
              agentId: "claude-spare",
              name: "Claude Spare",
              harnessId: "claude",
              harnessName: "Claude Code",
              transportMode: "endpoint-routed",
              machine: "spare-linux",
              machineKind: "sidekick",
              machineOnline: true,
              mayChange: "folder",
              projects: [],
              agentPoolId: null,
              runningCount: 0,
              runningSessions: [],
            },
          ],
        },
      }),
    });

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Claude Code");

    // 1. Running session on local with NO setup entry -> installed and working, NEVER "not detected".
    const localInst = container.querySelector('[data-harness-instance="claude:local"]') as HTMLElement;
    expect(localInst).not.toBeNull();
    expect(localInst.textContent).not.toMatch(/not detected/i);
    expect(localInst.textContent).toContain("Installed");
    expect(localInst.textContent).toContain("1 running");

    // 2. Recorded setup entry with no live session/probe -> shown as recorded with its date ("Recorded 16 Dec").
    const recordedInst = container.querySelector('[data-harness-instance="claude:build-linux"]') as HTMLElement;
    expect(recordedInst).not.toBeNull();
    expect(recordedInst.textContent).toContain("Recorded");
    expect(recordedInst.textContent).toContain("16 Dec");

    // 3. No running session, no probe, no setup entry -> "Not checked", NEVER "not detected".
    const uncheckedInst = container.querySelector('[data-harness-instance="claude:spare-linux"]') as HTMLElement;
    expect(uncheckedInst).not.toBeNull();
    expect(uncheckedInst.textContent).toContain("Not checked");
    expect(uncheckedInst.textContent).not.toMatch(/not detected/i);

    // 4. Set up dialog for local (with running session, no setup entry) never says "not detected".
    fireEvent.click(container.querySelector('[data-harness-setup-trigger="claude"]') as HTMLElement);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).not.toMatch(/not detected/i);
  });

  it("matches approved Harnesses wording and keeps 44px coarse-pointer targets on Antigravity detail", async () => {
    const source = makeSource();
    const { unmount } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText(/Supported harnesses and where each is installed, with native Arc built in/i);
    expect(
      screen.getByText(/Pool membership lives on each pool's tab in Accounts & Pools/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Native Windows supports one isolated sign-in store per computer \(multiple sessions can still share it\)\./i),
    ).toBeInTheDocument();
    unmount();

    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses/antigravity"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await screen.findByText("Signed-in machines");
    const chips = container.querySelectorAll("[data-harness-chip]");
    expect(chips.length).toBeGreaterThan(0);
    for (const chip of chips) {
      expect(chip.className).toContain("[@media(pointer:coarse)]:min-h-11");
    }
    const quotaInput = container.querySelector("[data-harness-quota-hold-input]");
    if (quotaInput) {
      expect(quotaInput.className).toContain("[@media(pointer:coarse)]:min-h-11");
    }
  });

  it("shows the Provider switched off badge, its sentence, and the tab warning count on the Harnesses overview", async () => {
    const codexProviderOff: HarnessPoolView = {
      ...CODEX_VIEW,
      poolId: "codex-pool",
      poolName: "Codex Pool",
      readyAccounts: [
        {
          profileId: "openai-codex:work",
          provider: "openai-codex",
          label: "Work ChatGPT",
          planLabel: "ChatGPT Pro",
          phrase: "in_your_plan",
          state: "provider-switched-off",
        },
      ],
    };
    const kimiReady: HarnessPoolView = {
      ...CLAUDE_VIEW,
      harness: "kimi",
      scope: "harness:kimi",
      poolId: "kimi-pool",
      poolName: "Kimi Pool",
      readyAccounts: [
        { profileId: "kimi:work", provider: "kimi", label: "Work Kimi", phrase: "in_your_plan", state: "ready" },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        const h = String(params?.harness ?? "claude");
        if (h === "antigravity") return { ok: true, payload: ANTIGRAVITY_VIEW };
        if (h === "codex") return { ok: true, payload: codexProviderOff };
        if (h === "kimi") return { ok: true, payload: kimiReady };
        return { ok: true, payload: { ...CLAUDE_VIEW, harness: h, scope: `harness:${h}`, readyAccounts: [] } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    // Harnesses tab warning badge counts the blocked harness.
    await waitFor(() =>
      expect(
        container.querySelector('[data-harnesses-tab="harnesses"] [data-tab-warning-count="1"]'),
      ).not.toBeNull(),
    );

    // Expand Codex: red pill + sentence with Accounts & Pools link.
    fireEvent.click(container.querySelector('[data-harness-inventory-toggle="codex"]') as HTMLElement);
    const codexRow = container.querySelector('[data-harness-inventory-row="codex"]') as HTMLElement;
    expect(codexRow.textContent).toContain("Provider switched off");
    expect(codexRow.textContent).toContain(
      "ChatGPT is switched off, so requests to it are refused. Switch it on in Accounts & Pools.",
    );
    const codexNote = codexRow.querySelector('[data-harness-fallback-note="provider-switched-off"]') as HTMLElement;
    expect(within(codexNote).getByRole("link", { name: "Accounts & Pools" })).toHaveAttribute(
      "href",
      "/admin/accounts?pool=codex-pool",
    );

    // Expand Kimi Code: normal 1 ready, no warning note.
    fireEvent.click(container.querySelector('[data-harness-inventory-toggle="kimi"]') as HTMLElement);
    const kimiRow = container.querySelector('[data-harness-inventory-row="kimi"]') as HTMLElement;
    expect(kimiRow.textContent).toContain("1 ready");
    expect(kimiRow.querySelector("[data-harness-fallback-note]")).toBeNull();
  });

  it("judges mixed-provider pools on each harness's own provider rows only, never letting another provider mask one that is off or resting", async () => {
    const codexMixed: HarnessPoolView = {
      ...CODEX_VIEW,
      poolId: "shared-pool",
      poolName: "Shared Pool",
      poolHasOwnAccounts: true,
      readyAccounts: [
        {
          profileId: "openai-codex:work",
          provider: "openai-codex",
          label: "Work ChatGPT",
          phrase: "in_your_plan",
          state: "provider-switched-off",
          served: true,
        },
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work Claude",
          phrase: "in_your_plan",
          state: "ready",
          served: false,
        },
      ],
    };
    const kimiResting: HarnessPoolView = {
      ...CLAUDE_VIEW,
      harness: "kimi",
      scope: "harness:kimi",
      poolId: "kimi-pool",
      poolName: "Kimi Pool",
      poolHasOwnAccounts: true,
      readyAccounts: [
        {
          profileId: "kimi:work",
          provider: "kimi",
          label: "Work Kimi",
          phrase: "in_your_plan",
          state: "cooling",
          restingUntil: Date.now() + 3 * 60 * 60 * 1000,
          reason: "5h-limit",
          served: true,
        },
        {
          profileId: "anthropic:work",
          provider: "anthropic",
          label: "Work Claude",
          phrase: "in_your_plan",
          state: "provider-switched-off",
          served: false,
        },
      ],
    };
    state.gateway.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "harnesses.pool.get") {
        const h = String(params?.harness ?? "claude");
        if (h === "antigravity") return { ok: true, payload: ANTIGRAVITY_VIEW };
        if (h === "codex") return { ok: true, payload: codexMixed };
        if (h === "kimi") return { ok: true, payload: kimiResting };
        return { ok: true, payload: { ...CLAUDE_VIEW, harness: h, scope: `harness:${h}`, readyAccounts: [] } };
      }
      return { ok: false, error: { message: `unknown method: ${method}` } };
    });

    const source = makeSource();
    const { container } = render(
      <MemoryRouter initialEntries={["/admin/harnesses?tab=harnesses"]}>
        <HarnessManagerSourceProvider value={source}>
          <AdminHarnesses />
        </HarnessManagerSourceProvider>
      </MemoryRouter>,
    );

    await waitFor(() =>
      expect(
        container.querySelector('[data-harnesses-tab="harnesses"] [data-tab-warning-count="2"]'),
      ).not.toBeNull(),
    );

    fireEvent.click(container.querySelector('[data-harness-inventory-toggle="codex"]') as HTMLElement);
    const codexRow = container.querySelector('[data-harness-inventory-row="codex"]') as HTMLElement;
    expect(codexRow.textContent).toContain("Provider switched off");
    expect(codexRow.textContent).not.toContain("1 ready");
    expect(codexRow.textContent).toContain("ChatGPT is switched off");

    fireEvent.click(container.querySelector('[data-harness-inventory-toggle="kimi"]') as HTMLElement);
    const kimiRow = container.querySelector('[data-harness-inventory-row="kimi"]') as HTMLElement;
    expect(kimiRow.textContent).toContain("1 cooling");
    expect(kimiRow.textContent).not.toContain("Claude is switched off");
    expect(kimiRow.querySelector("[data-harness-fallback-note]")).toBeNull();
  });
});
