/** @vitest-environment jsdom */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HarnessSignInsSection } from "@/components/settings/machine-sign-in/HarnessSignInsSection";
import { canReauthMachineSignIn } from "@/components/settings/machine-sign-in/sign-in-helpers";
import { PoolAllowedHarnessesRow } from "@/components/settings/pools/PoolAllowedHarnessesRow";
import { PoolHarnessSignInsSection } from "@/components/settings/pools/PoolHarnessSignInsSection";
import { PoolUsedBySection } from "@/components/settings/pools/PoolUsedBySection";
import {
  parseAccountPool,
  parsePoolAllowedHarnessesPolicy,
  updateAccountPool,
  type AccountPool,
} from "@/gateway/accountPools";
import type { MachineSignInRecord } from "@/gateway/harnessManager";
import { LOADER_DELAY_MS } from "@/hooks/useDelayedTrue";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { status: "connected", request, on: vi.fn(() => () => {}) },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [] as string[], rules: [], lists: [] })),
      setTable: vi.fn(async () => undefined),
    },
    toast: { success: vi.fn(), error: vi.fn() },
  };
});

vi.mock("sonner", () => ({ toast: state.toast }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/providerUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/providerUsage")>()),
  invalidateProviderUsage: vi.fn(),
  clearAccountCooldown: vi.fn(async () => undefined),
  subscribeProviderUsageRefresh: vi.fn(() => () => {}),
}));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({ data: { updatedAt: Date.now(), providers: [] }, loading: false }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({
  ASSIST_PILL_CLASS: "",
  AssistPromptButton: () => null,
}));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({
  isModelFresh: () => true,
  modelVersion: () => 1,
}));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProvidersSection } from "@/components/settings/ProvidersSection";

const SIGN_IN_ONLINE: MachineSignInRecord = {
  id: "ag-h11-d2",
  storeId: "home:agy-d2",
  harness: "antigravity",
  machine: "workstation-1",
  nodeId: "node-w1",
  home: "agy-d2",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-w1~agy-d2",
  customName: "Workstation D2",
  signedIn: true,
  email: "dev@example.com",
  plan: "Ultra",
  probeStatus: "ok",
  agentIds: ["coder-1"],
  limitHitsToday: 0,
};

const SIGN_IN_OFFLINE: MachineSignInRecord = {
  id: "ag-laptop",
  storeId: "default",
  harness: "antigravity",
  machine: "laptop-2",
  nodeId: "node-l2",
  storeKind: "default-posix",
  isolated: true,
  profileId: "google-antigravity:node-l2",
  signedIn: true,
  email: "alt@example.com",
  probeStatus: "offline",
  agentIds: [],
  limitHitsToday: 0,
};

const SIGN_IN_DESKTOP: MachineSignInRecord = {
  id: "ag-desktop",
  storeId: "desktop",
  harness: "antigravity",
  machine: "desktop-3",
  nodeId: "node-d3",
  storeKind: "default",
  isolated: false,
  profileId: "google-antigravity:node-d3",
  signedIn: true,
  email: "desk@example.com",
  probeStatus: "ok",
  agentIds: [],
  limitHitsToday: 0,
};

const BASE_POOL: AccountPool = {
  id: "g1",
  name: "G1",
  isDefault: false,
  accountOrder: ["anthropic:work"],
  accountCount: 1,
  strategy: { kind: "inherit" },
  allowedHarnessesPolicy: { mode: "all-compatible" },
};

beforeEach(() => {
  state.request.mockReset();
  state.toast.success.mockReset();
  state.toast.error.mockReset();
});

afterEach(() => cleanup());

describe("accountPools gateway parsing and write contract", () => {
  it("parses allowedHarnessesPolicy, harnessSignIns, and harnessSignInRefsError and never reads raw allowedHarnesses", () => {
    const olderRuntime = parseAccountPool({
      id: "legacy",
      name: "Legacy",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      // Raw allowedHarnesses without allowedHarnessesPolicy must never be read for display.
      allowedHarnesses: ["claude"],
    });
    expect(olderRuntime?.allowedHarnessesPolicy).toBeUndefined();

    const restricted = parseAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnessesPolicy: { mode: "restricted", harnesses: ["Claude", "codex", "claude"] },
      harnessSignIns: [
        {
          profileId: "google-antigravity:node-w1~agy-d2",
          provider: "google-antigravity",
          nodeId: "node-w1",
          home: "agy-d2",
          status: "signed-in",
          available: true,
        },
      ],
      harnessSignInRefsError: "Ignored 1 invalid entry: bad-ref",
    });
    expect(restricted?.allowedHarnessesPolicy).toEqual({
      mode: "restricted",
      harnesses: ["claude", "codex"],
    });
    expect(restricted?.harnessSignIns).toEqual([
      {
        profileId: "google-antigravity:node-w1~agy-d2",
        provider: "google-antigravity",
        nodeId: "node-w1",
        home: "agy-d2",
        status: "signed-in",
        available: true,
      },
    ]);
    expect(restricted?.harnessSignInRefsError).toBe("Ignored 1 invalid entry: bad-ref");

    // Empty restricted array fails closed to invalid, never all-compatible.
    const emptyRestricted = parseAccountPool({
      id: "broken",
      name: "Broken",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnessesPolicy: { mode: "restricted", harnesses: [] },
    });
    expect(emptyRestricted?.allowedHarnessesPolicy?.mode).toBe("invalid");

    const invalid = parseAccountPool({
      id: "bad",
      name: "Bad",
      isDefault: false,
      accountOrder: [],
      strategy: { kind: "inherit" },
      allowedHarnessesPolicy: { mode: "invalid", reason: "Stored JSON is malformed." },
    });
    expect(invalid?.allowedHarnessesPolicy).toEqual({
      mode: "invalid",
      reason: "Stored JSON is malformed.",
    });

    // Malformed non-undefined policy or non-string/blank restricted entry fails closed to invalid.
    expect(parsePoolAllowedHarnessesPolicy("bad-shape")?.mode).toBe("invalid");
    expect(parsePoolAllowedHarnessesPolicy({})?.mode).toBe("invalid");
    expect(parsePoolAllowedHarnessesPolicy({ mode: "restricted", harnesses: ["claude", 123] })?.mode).toBe("invalid");
    expect(parsePoolAllowedHarnessesPolicy({ mode: "restricted", harnesses: ["claude", "  "] })?.mode).toBe("invalid");
  });

  it("omits harnessSignInRefs and allowedHarnesses when undefined and passes null when cleared", async () => {
    const req = vi.fn(async () => ({
      type: "res" as const,
      id: "req-1",
      ok: true,
      payload: {
        pool: {
          id: "g1",
          name: "G1",
          isDefault: false,
          accountOrder: [],
          strategy: { kind: "inherit" },
        },
      },
    }));

    await updateAccountPool({ request: req }, { id: "g1", name: "G1" });
    expect(req).toHaveBeenLastCalledWith("pools.update", { id: "g1", name: "G1" });

    await updateAccountPool({ request: req }, { id: "g1", harnessSignInRefs: null, allowedHarnesses: null });
    expect(req).toHaveBeenLastCalledWith("pools.update", {
      id: "g1",
      harnessSignInRefs: null,
      allowedHarnesses: null,
    });

    await updateAccountPool(
      { request: req },
      { id: "g1", harnessSignInRefs: ["google-antigravity:node-w1~agy-d2"], allowedHarnesses: ["claude"] },
    );
    expect(req).toHaveBeenLastCalledWith("pools.update", {
      id: "g1",
      harnessSignInRefs: ["google-antigravity:node-w1~agy-d2"],
      allowedHarnesses: ["claude"],
    });
  });
});

describe("PoolHarnessSignInsSection", () => {
  it("reads membership only from pool.harnessSignIns (never inferred from agentIds) and offers Add sign-in", () => {
    const onAddSignIn = vi.fn();
    render(
      <MemoryRouter>
        <PoolHarnessSignInsSection
          pool={BASE_POOL}
          allSignIns={[SIGN_IN_ONLINE, SIGN_IN_OFFLINE]}
          quotaByKey={{}}
          usageSnapshots={[]}
          onAddSignIn={onAddSignIn}
          onRemoveSignIn={vi.fn()}
          onRenameSignIn={vi.fn(async () => undefined)}
        />
      </MemoryRouter>,
    );

    expect(screen.getByText(/No harness sign-ins are in G1 yet/i)).toBeTruthy();
    expect(document.querySelector("[data-pool-signin-row]")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Add sign-in/i }));
    const option = document.querySelector(
      `[data-pool-add-signin-option="${SIGN_IN_ONLINE.profileId}"]`,
    ) as HTMLButtonElement;
    expect(option).not.toBeNull();
    fireEvent.click(option);
    expect(onAddSignIn).toHaveBeenCalledWith(SIGN_IN_ONLINE.profileId);
  });

  it("keeps disallowed and unavailable sign-ins listed, shows harnessSignInRefsError, offers Remove from pool (never Sign out), and gates Sign in again", () => {
    const onRemoveSignIn = vi.fn();
    const onSignInAgain = vi.fn();
    const poolWithMembers: AccountPool = {
      ...BASE_POOL,
      allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude"] },
      harnessSignInRefsError: "Stored entry bad-entry could not be read.",
      harnessSignIns: [
        {
          profileId: SIGN_IN_ONLINE.profileId!,
          provider: "google-antigravity",
          nodeId: SIGN_IN_ONLINE.nodeId,
          home: SIGN_IN_ONLINE.home,
          status: "signed-in",
          available: true,
        },
        {
          profileId: SIGN_IN_OFFLINE.profileId!,
          provider: "google-antigravity",
          nodeId: SIGN_IN_OFFLINE.nodeId,
          status: "unavailable",
          available: false,
        },
        {
          profileId: SIGN_IN_DESKTOP.profileId!,
          provider: "google-antigravity",
          nodeId: SIGN_IN_DESKTOP.nodeId,
          status: "signed-in",
          available: true,
        },
      ],
    };

    render(
      <MemoryRouter>
        <PoolHarnessSignInsSection
          pool={poolWithMembers}
          allSignIns={[SIGN_IN_ONLINE, SIGN_IN_OFFLINE, SIGN_IN_DESKTOP]}
          quotaByKey={{}}
          usageSnapshots={[]}
          onAddSignIn={vi.fn()}
          onRemoveSignIn={onRemoveSignIn}
          onRenameSignIn={vi.fn(async () => undefined)}
          onSignInAgain={onSignInAgain}
        />
      </MemoryRouter>,
    );

    expect(screen.getByRole("alert").textContent).toContain("Stored entry bad-entry could not be read.");

    const onlineRow = document.querySelector(`[data-pool-signin-row="${SIGN_IN_ONLINE.profileId}"]`) as HTMLElement;
    expect(onlineRow.getAttribute("data-pool-signin-unavailable")).toBe("true");
    expect(within(onlineRow).getByText("Harness not allowed")).toBeTruthy();
    expect(within(onlineRow).getByText(/Antigravity CLI · workstation-1 · ~\/agy-d2/)).toBeTruthy();
    expect(within(onlineRow).getByRole("button", { name: /Sign in again/i })).toBeTruthy();
    expect(within(onlineRow).queryByText(/Sign out/i)).toBeNull();

    // Offline and desktop-store sign-ins must NOT offer Sign in again.
    const offlineRow = document.querySelector(`[data-pool-signin-row="${SIGN_IN_OFFLINE.profileId}"]`) as HTMLElement;
    expect(within(offlineRow).queryByRole("button", { name: /Sign in again/i })).toBeNull();
    expect(within(offlineRow).getByText("Unavailable")).toBeTruthy();

    const desktopRow = document.querySelector(`[data-pool-signin-row="${SIGN_IN_DESKTOP.profileId}"]`) as HTMLElement;
    expect(within(desktopRow).queryByRole("button", { name: /Sign in again/i })).toBeNull();

    fireEvent.click(within(onlineRow).getByRole("button", { name: /Remove from pool/i }));
    expect(onRemoveSignIn).toHaveBeenCalledWith(SIGN_IN_ONLINE.profileId);

    fireEvent.click(within(onlineRow).getByRole("button", { name: /Sign in again/i }));
    expect(onSignInAgain).toHaveBeenCalledWith(SIGN_IN_ONLINE);
  });

  it("wraps badges and actions under the name on narrow widths without shrink-0 overflow while keeping Signed out", () => {
    const expiredSignIn: MachineSignInRecord = {
      ...SIGN_IN_ONLINE,
      signedIn: false,
      probeStatus: "ok",
    };
    const poolWithExpired: AccountPool = {
      ...BASE_POOL,
      harnessSignIns: [
        {
          profileId: expiredSignIn.profileId!,
          provider: "google-antigravity",
          nodeId: expiredSignIn.nodeId,
          home: expiredSignIn.home,
          status: "expired",
          available: false,
        },
      ],
    };

    render(
      <MemoryRouter>
        <PoolHarnessSignInsSection
          pool={poolWithExpired}
          allSignIns={[expiredSignIn]}
          quotaByKey={{}}
          usageSnapshots={[]}
          onAddSignIn={vi.fn()}
          onRemoveSignIn={vi.fn()}
          onRenameSignIn={vi.fn(async () => undefined)}
          onSignInAgain={vi.fn()}
        />
      </MemoryRouter>,
    );

    const row = document.querySelector(`[data-pool-signin-row="${expiredSignIn.profileId}"]`) as HTMLElement;
    expect(within(row).getByText("Signed out")).toBeTruthy();
    expect(within(row).getByRole("button", { name: /Sign in again/i })).toBeTruthy();
    expect(within(row).getByRole("button", { name: /Remove from pool/i })).toBeTruthy();

    const actions = row.querySelector("[data-pool-signin-actions]") as HTMLElement | null;
    expect(actions).not.toBeNull();
    const classes = actions!.className.split(/\s+/);
    expect(classes).not.toContain("shrink-0");
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("max-w-full");
    expect(classes).toContain("basis-full");
    expect(classes).toContain("flex-wrap");
    expect(classes).toContain("sm:basis-auto");
  });

  it("renders PoolHarnessSignInsSection Gemini weekly quota as remaining percent with warning and blocked tones", () => {
    const holdSignIn: MachineSignInRecord = {
      ...SIGN_IN_ONLINE,
      id: "workstation-1:home:seat-hold",
      storeId: "home:seat-hold",
      home: "seat-hold",
      profileId: "google-antigravity:node-1~seat-hold",
      customName: "Seat Hold",
    };
    const blockedSignIn: MachineSignInRecord = {
      ...SIGN_IN_ONLINE,
      id: "workstation-1:home:seat-blocked",
      storeId: "home:seat-blocked",
      home: "seat-blocked",
      profileId: "google-antigravity:node-1~seat-blocked",
      customName: "Seat Blocked",
    };
    const poolWithMembers: AccountPool = {
      ...BASE_POOL,
      harnessSignIns: [
        {
          profileId: holdSignIn.profileId!,
          provider: "google-antigravity",
          nodeId: holdSignIn.nodeId,
          home: holdSignIn.home,
          status: "signed-in",
          available: true,
        },
        {
          profileId: blockedSignIn.profileId!,
          provider: "google-antigravity",
          nodeId: blockedSignIn.nodeId,
          home: blockedSignIn.home,
          status: "signed-in",
          available: true,
        },
      ],
    };

    const { container } = render(
      <MemoryRouter>
        <PoolHarnessSignInsSection
          pool={poolWithMembers}
          allSignIns={[holdSignIn, blockedSignIn]}
          quotaByKey={{
            [`${holdSignIn.nodeId}:${holdSignIn.storeId}`]: {
              status: "ok",
              groups: [
                {
                  id: "gemini",
                  name: "Gemini Models",
                  minRemainingPercent: 25,
                  holdingStarts: true,
                  buckets: [
                    { id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 25, usedPercent: 75, remainingFraction: 0.25 },
                  ],
                },
              ],
            },
          }}
          usageSnapshots={[
            {
              provider: "antigravity",
              displayName: "Google",
              profileId: blockedSignIn.profileId,
              windows: [{ label: "Gemini Models · Week", usedPercent: 100, blocked: true }],
            },
          ]}
          onAddSignIn={vi.fn()}
          onRemoveSignIn={vi.fn()}
          onRenameSignIn={vi.fn(async () => undefined)}
        />
      </MemoryRouter>,
    );

    const holdRow = container.querySelector(`[data-pool-signin-row="${holdSignIn.profileId}"]`) as HTMLElement;
    const blockedRow = container.querySelector(`[data-pool-signin-row="${blockedSignIn.profileId}"]`) as HTMLElement;

    expect(holdRow.querySelector("[data-harness-sign-in-meter]")?.getAttribute("data-quota-tone")).toBe("automatic");
    expect(holdRow.textContent).toContain("25% left");
    expect(holdRow.textContent).not.toContain("75%");

    expect(blockedRow.querySelector("[data-harness-sign-in-meter]")?.getAttribute("data-quota-tone")).toBe("alert");
    expect(blockedRow.textContent).toContain("0% left");
    expect(blockedRow.textContent).not.toContain("100%");
  });
});

describe("PoolAllowedHarnessesRow", () => {
  it("renders nothing when allowedHarnessesPolicy is absent (older runtime)", () => {
    const legacyPool: AccountPool = { ...BASE_POOL, allowedHarnessesPolicy: undefined };
    const { container } = render(<PoolAllowedHarnessesRow pool={legacyPool} multiPool onChangeAllowed={vi.fn()} />);
    expect(container.firstChild).toBeNull();
  });

  it("shows invalid policy as a problem Notice with its reason and never as All compatible", () => {
    const onChangeAllowed = vi.fn();
    const brokenPool: AccountPool = {
      ...BASE_POOL,
      allowedHarnessesPolicy: { mode: "invalid", reason: 'unknown harness id "bogus"' },
    };
    render(<PoolAllowedHarnessesRow pool={brokenPool} multiPool={false} onChangeAllowed={onChangeAllowed} />);

    const summary = document.querySelector("[data-allowed-harnesses-summary]");
    expect(summary?.textContent).not.toContain("All compatible");
    expect(screen.getByRole("alert").textContent).toContain('unknown harness id "bogus"');

    fireEvent.click(screen.getByRole("button", { name: /Reset to all compatible/i }));
    expect(onChangeAllowed).toHaveBeenCalledWith(null);
  });

  it("opens to narrow allowed harnesses, blocks turning off the last remaining harness, and resets with null", () => {
    const onChangeAllowed = vi.fn();
    const { rerender } = render(
      <PoolAllowedHarnessesRow pool={BASE_POOL} multiPool onChangeAllowed={onChangeAllowed} />,
    );

    expect(document.querySelector("[data-allowed-harnesses-summary]")?.textContent).toBe("All compatible");
    fireEvent.click(screen.getByRole("button", { name: /Allowed harnesses/i }));

    // Turn off Codex -> sends restricted list without codex.
    fireEvent.click(screen.getByRole("switch", { name: /Allow Codex in G1/i }));
    expect(onChangeAllowed).toHaveBeenCalledWith(["arc", "claude", "kimi", "opencode", "copilot", "antigravity"]);

    // Rerender with only Claude Code allowed: switch is disabled so [] is never sent; Reset sends null.
    const singlePool: AccountPool = {
      ...BASE_POOL,
      allowedHarnessesPolicy: { mode: "restricted", harnesses: ["claude"] },
    };
    rerender(<PoolAllowedHarnessesRow pool={singlePool} multiPool onChangeAllowed={onChangeAllowed} />);
    expect(document.querySelector("[data-allowed-harnesses-summary]")?.textContent).toBe("Claude Code");
    const claudeSwitch = screen.getByRole("switch", { name: /Allow Claude Code in G1/i });
    expect(claudeSwitch.hasAttribute("disabled")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: /Reset to all compatible/i }));
    expect(onChangeAllowed).toHaveBeenLastCalledWith(null);
  });
});

describe("PoolUsedBySection harnesses", () => {
  it("lists harnesses bound to the pool with links to /admin/harnesses/<id>", () => {
    render(
      <MemoryRouter>
        <PoolUsedBySection
          pool={BASE_POOL}
          multiPool
          projects={[]}
          harnesses={[
            { id: "claude", label: "Claude Code", poolId: "g1", detail: "Coding harness" },
            { id: "codex", label: "Codex", poolId: "default", detail: "Coding harness" },
          ]}
          boundKeys={[]}
        />
      </MemoryRouter>,
    );

    const harnessLink = document.querySelector('[data-used-by-harness="claude"]') as HTMLAnchorElement;
    expect(harnessLink).not.toBeNull();
    expect(harnessLink.getAttribute("href")).toBe("/admin/harnesses/claude");
    expect(harnessLink.textContent).toContain("Claude Code");
    expect(document.querySelector('[data-used-by-harness="codex"]')).toBeNull();
  });
});

describe("Default-Pool-only HarnessSignInsSection reauth", () => {
  it("shows per-row Sign in again only for online non-desktop sign-ins", () => {
    const onSignInAgain = vi.fn();
    render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[SIGN_IN_ONLINE, SIGN_IN_OFFLINE, SIGN_IN_DESKTOP]}
          quotaByKey={{}}
          usageSnapshots={[]}
          inRouter
          onRename={vi.fn(async () => undefined)}
          onSignInAgain={onSignInAgain}
        />
      </MemoryRouter>,
    );

    const reauthButtons = screen.getAllByRole("button", { name: /Sign in again/i });
    expect(reauthButtons).toHaveLength(1);
    fireEvent.click(reauthButtons[0]);
    expect(onSignInAgain).toHaveBeenCalledWith(SIGN_IN_ONLINE);
  });

  it("rejects reauthAllowed: false, desktop-shared, and home:* stores on Windows or with no agents", () => {
    expect(canReauthMachineSignIn(SIGN_IN_ONLINE)).toBe(true);
    expect(canReauthMachineSignIn({ ...SIGN_IN_ONLINE, reauthAllowed: false })).toBe(false);
    expect(canReauthMachineSignIn({ ...SIGN_IN_ONLINE, storeKind: "desktop-shared" })).toBe(false);
    expect(canReauthMachineSignIn({ ...SIGN_IN_ONLINE, agentIds: [] })).toBe(false);
    expect(canReauthMachineSignIn({ ...SIGN_IN_ONLINE, storeKind: "isolated-file" })).toBe(false);
  });

  it("wraps action controls under the name on narrow widths without shrink-0", () => {
    render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[SIGN_IN_ONLINE]}
          quotaByKey={{}}
          usageSnapshots={[]}
          inRouter
          onRename={vi.fn(async () => undefined)}
          onSignInAgain={vi.fn()}
        />
      </MemoryRouter>,
    );

    const actions = document.querySelector("[data-harness-sign-in-actions]") as HTMLElement | null;
    expect(actions).not.toBeNull();
    const classes = actions!.className.split(/\s+/);
    expect(classes).not.toContain("shrink-0");
    expect(classes).toContain("min-w-0");
    expect(classes).toContain("max-w-full");
    expect(classes).toContain("basis-full");
    expect(classes).toContain("flex-wrap");
    expect(classes).toContain("sm:basis-auto");
  });

  it("renders Gemini weekly quota as remaining percent with per-value tone on both Accounts sections", () => {
    const healthySignIn: MachineSignInRecord = {
      ...SIGN_IN_ONLINE,
      id: "workstation-1:home:seat-a",
      storeId: "home:seat-a",
      home: "seat-a",
      profileId: "google-antigravity:node-1~seat-a",
      customName: "Seat Alpha",
    };
    const lowSignIn: MachineSignInRecord = {
      ...SIGN_IN_ONLINE,
      id: "workstation-1:home:seat-b",
      storeId: "home:seat-b",
      home: "seat-b",
      profileId: "google-antigravity:node-1~seat-b",
      customName: "Seat Beta",
    };
    const emptySignIn: MachineSignInRecord = {
      ...SIGN_IN_ONLINE,
      id: "workstation-1:home:seat-c",
      storeId: "home:seat-c",
      home: "seat-c",
      profileId: "google-antigravity:node-1~seat-c",
      customName: "Seat Gamma",
    };

    const quotaByKey = {
      [`${healthySignIn.nodeId}:${healthySignIn.storeId}`]: {
        status: "ok" as const,
        groups: [
          {
            id: "gemini",
            name: "Gemini Models",
            minRemainingPercent: 88,
            holdingStarts: false,
            buckets: [{ id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 88, usedPercent: 12, remainingFraction: 0.88 }],
          },
        ],
      },
      [`${lowSignIn.nodeId}:${lowSignIn.storeId}`]: {
        status: "ok" as const,
        groups: [
          {
            id: "gemini",
            name: "Gemini Models",
            minRemainingPercent: 5,
            holdingStarts: false,
            buckets: [{ id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 5, usedPercent: 95, remainingFraction: 0.05 }],
          },
        ],
      },
      [`${emptySignIn.nodeId}:${emptySignIn.storeId}`]: {
        status: "ok" as const,
        groups: [
          {
            id: "gemini",
            name: "Gemini Models",
            minRemainingPercent: 0,
            holdingStarts: false,
            buckets: [{ id: "gemini-weekly", name: "Weekly", window: "weekly", remainingPercent: 0, usedPercent: 100, remainingFraction: 0 }],
          },
        ],
      },
    };

    const { container } = render(
      <MemoryRouter>
        <HarnessSignInsSection
          signIns={[healthySignIn, lowSignIn, emptySignIn]}
          quotaByKey={quotaByKey}
          usageSnapshots={[]}
          inRouter
          onRename={vi.fn(async () => undefined)}
        />
      </MemoryRouter>,
    );

    const alphaRow = container.querySelector('[data-harness-sign-in-row="google-antigravity:node-1~seat-a"]') as HTMLElement;
    const betaRow = container.querySelector('[data-harness-sign-in-row="google-antigravity:node-1~seat-b"]') as HTMLElement;
    const gammaRow = container.querySelector('[data-harness-sign-in-row="google-antigravity:node-1~seat-c"]') as HTMLElement;

    expect(alphaRow.querySelector('[data-harness-sign-in-meter]')?.getAttribute("data-quota-tone")).toBe("quiet");
    expect(alphaRow.textContent).toContain("88% left");
    expect(alphaRow.textContent).not.toContain("12%");

    expect(betaRow.querySelector('[data-harness-sign-in-meter]')?.getAttribute("data-quota-tone")).toBe("automatic");
    expect(betaRow.textContent).toContain("5% left");
    expect(betaRow.textContent).not.toContain("95%");

    expect(gammaRow.querySelector('[data-harness-sign-in-meter]')?.getAttribute("data-quota-tone")).toBe("alert");
    expect(gammaRow.textContent).toContain("0% left");
    expect(gammaRow.textContent).not.toContain("100%");
  });
});

describe("PoolUsedBySection harnesses loading and error states", () => {
  it("shows a delayed loader instead of Nothing yet while harnesses.pool.get is loading", () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(
        <MemoryRouter>
          <PoolUsedBySection
            pool={BASE_POOL}
            multiPool
            projects={[]}
            harnesses={[]}
            boundKeys={[]}
            harnessesLoading
          />
        </MemoryRouter>,
      );

      // Must never claim "Nothing yet" while harnesses are still loading, and must not flash a loader before LOADER_DELAY_MS.
      expect(screen.queryByText(/Nothing yet/i)).toBeNull();
      expect(screen.queryByText(/No projects, harnesses or API keys use/i)).toBeNull();
      expect(document.querySelector("[data-used-by-harnesses-loading]")).toBeNull();

      act(() => {
        vi.advanceTimersByTime(LOADER_DELAY_MS);
      });

      expect(screen.queryByText(/Nothing yet/i)).toBeNull();
      expect(document.querySelector("[data-used-by-harnesses-loading]")).not.toBeNull();

      rerender(
        <MemoryRouter>
          <PoolUsedBySection
            pool={BASE_POOL}
            multiPool
            projects={[]}
            harnesses={[{ id: "claude", label: "Claude Code", poolId: "g1", detail: "Coding harness" }]}
            boundKeys={[]}
            harnessesLoading={false}
          />
        </MemoryRouter>,
      );

      expect(document.querySelector("[data-used-by-harnesses-loading]")).toBeNull();
      expect(document.querySelector('[data-used-by-harness="claude"]')).not.toBeNull();
      expect(screen.getByText("1 harness")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows projects and keys alongside an error note (never Nothing yet) when harnesses fail to load", () => {
    const { rerender } = render(
      <MemoryRouter>
        <PoolUsedBySection
          pool={BASE_POOL}
          multiPool
          projects={[]}
          harnesses={[]}
          boundKeys={[]}
          harnessesError
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText(/Nothing yet/i)).toBeNull();
    expect(screen.queryByText(/No projects, harnesses or API keys use/i)).toBeNull();
    expect(document.querySelector("[data-used-by-harnesses-error]")?.textContent).toMatch(
      /harnesses could not be read/i,
    );

    rerender(
      <MemoryRouter>
        <PoolUsedBySection
          pool={BASE_POOL}
          multiPool
          projects={[{ id: "p1", name: "Core", defaultPoolId: "g1" }]}
          harnesses={[]}
          boundKeys={[
            {
              id: "k1",
              name: "CI key",
              keyPrefix: "p1_live_abc",
              scopes: ["completions"],
              poolId: "g1",
              createdAt: 1,
              expiresAt: null,
              revokedAt: null,
              lastUsedAt: null,
              useCount: 1,
              allowedModels: null,
            },
          ]}
          harnessesError
        />
      </MemoryRouter>,
    );

    expect(screen.queryByText(/Nothing yet/i)).toBeNull();
    expect(document.querySelector('[data-used-by-project="p1"]')).not.toBeNull();
    expect(document.querySelector('[data-used-by-key="k1"]')).not.toBeNull();
    expect(document.querySelector("[data-used-by-harnesses-error]")?.textContent).toMatch(
      /harnesses could not be read/i,
    );
  });
});

describe("ProvidersSection step 2 integration", () => {
  it("shows empty sign-ins + All compatible + lazy one-shot harnesses in Used by and saves via pools.update", async () => {
    let g1SignIns: AccountPool["harnessSignIns"] = undefined;
    let g1Policy: AccountPool["allowedHarnessesPolicy"] = { mode: "all-compatible" };
    let harnessPoolCalls = 0;

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:work", provider: "anthropic", source: "profile", account: { email: "a@example.com" } },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: { mode: "all-compatible" },
              },
              {
                id: "g1",
                name: "G1",
                isDefault: false,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: g1Policy,
                ...(g1SignIns ? { harnessSignIns: g1SignIns } : {}),
              },
            ],
          },
        };
      }
      if (method === "pools.update") {
        if ("harnessSignInRefs" in (params ?? {})) {
          const refs = params?.harnessSignInRefs as string[] | null;
          g1SignIns =
            refs && refs.length > 0
              ? refs.map((profileId) => ({
                  profileId,
                  provider: "google-antigravity",
                  nodeId: "node-w1",
                  home: "agy-d2",
                  status: "signed-in" as const,
                  available: true,
                }))
              : undefined;
        }
        if ("allowedHarnesses" in (params ?? {})) {
          const next = params?.allowedHarnesses as string[] | null;
          g1Policy = next ? { mode: "restricted", harnesses: next } : { mode: "all-compatible" };
        }
        return {
          ok: true,
          payload: {
            pool: {
              id: "g1",
              name: "G1",
              isDefault: false,
              accountOrder: ["anthropic:work"],
              accountCount: 1,
              strategy: { kind: "inherit" },
              allowedHarnessesPolicy: g1Policy,
              ...(g1SignIns ? { harnessSignIns: g1SignIns } : {}),
            },
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return { ok: true, payload: { now: Date.now(), harness: "antigravity", signIns: [SIGN_IN_ONLINE] } };
      }
      if (method === "harnesses.quota.get") {
        return {
          ok: true,
          payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] },
        };
      }
      if (method === "harnesses.pool.get") {
        harnessPoolCalls += 1;
        return {
          ok: true,
          payload: {
            harness: params?.harness,
            transportMode: "endpoint-routed",
            poolId: params?.harness === "claude" ? "g1" : "default",
          },
        };
      }
      if (method === "apiKeys.list") {
        return { ok: true, payload: { keys: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    // Switch to G1 tab.
    await waitFor(() => expect(screen.getByRole("tab", { name: /G1/i })).toBeTruthy());
    const callsBeforeSwitch = harnessPoolCalls;
    fireEvent.click(screen.getByRole("tab", { name: /G1/i }));

    await waitFor(() => expect(document.querySelector('[data-pool-harness-sign-ins="g1"]')).not.toBeNull());
    // Switching pool tabs must NOT trigger a fresh harnesses.pool.get fan-out.
    expect(harnessPoolCalls).toBe(callsBeforeSwitch);
    expect(document.querySelector("[data-allowed-harnesses-summary]")?.textContent).toBe("All compatible");
    expect(document.querySelector('[data-used-by-harness="claude"]')).not.toBeNull();

    // Add a sign-in -> sends pools.update with harnessSignInRefs and reloads pools.list.
    fireEvent.click(screen.getByRole("button", { name: /Add sign-in/i }));
    fireEvent.click(
      document.querySelector(`[data-pool-add-signin-option="${SIGN_IN_ONLINE.profileId}"]`) as HTMLButtonElement,
    );

    await waitFor(() =>
      expect(document.querySelector(`[data-pool-signin-row="${SIGN_IN_ONLINE.profileId}"]`)).not.toBeNull(),
    );
    expect(state.request).toHaveBeenCalledWith("pools.update", {
      id: "g1",
      harnessSignInRefs: [SIGN_IN_ONLINE.profileId],
    });

    // Remove from pool -> sends pools.update with harnessSignInRefs: null (never accountOrder, never onboard.auth.remove) and reloads pools.list.
    const row = document.querySelector(`[data-pool-signin-row="${SIGN_IN_ONLINE.profileId}"]`) as HTMLElement;
    fireEvent.click(within(row).getByRole("button", { name: /Remove from pool/i }));

    await waitFor(() =>
      expect(document.querySelector(`[data-pool-signin-row="${SIGN_IN_ONLINE.profileId}"]`)).toBeNull(),
    );
    expect(state.request).toHaveBeenCalledWith("pools.update", {
      id: "g1",
      harnessSignInRefs: null,
    });
    expect(state.request.mock.calls.some(([method]) => method === "onboard.auth.remove")).toBe(false);
  });

  it("in Default-Pool-only mode skips harnesses.pool.get, hides Allowed harnesses (all-compatible) and Used by, and keeps HarnessSignInsSection with Sign in again", async () => {
    let harnessPoolCalls = 0;

    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:work", provider: "anthropic", source: "profile", account: { email: "a@example.com" } },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: { mode: "all-compatible" },
              },
            ],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return {
          ok: true,
          payload: { now: Date.now(), harness: "antigravity", signIns: [SIGN_IN_ONLINE, SIGN_IN_OFFLINE] },
        };
      }
      if (method === "harnesses.quota.get") {
        return {
          ok: true,
          payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] },
        };
      }
      if (method === "harnesses.pool.get") {
        harnessPoolCalls += 1;
        return { ok: true, payload: { harness: "claude", transportMode: "endpoint-routed", poolId: "default" } };
      }
      if (method === "apiKeys.list") {
        return { ok: true, payload: { keys: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(document.querySelector("[data-harness-sign-ins-section]")).not.toBeNull());
    expect(harnessPoolCalls).toBe(0);
    expect(document.querySelector("[data-pool-allowed-harnesses]")).toBeNull();
    expect(document.querySelector("[data-pool-used-by]")).toBeNull();
    expect(screen.getAllByRole("button", { name: /Sign in again/i })).toHaveLength(1);
  });

  it("never shows Nothing yet while harnesses.pool.get is pending, then shows 1 harness once settled", async () => {
    const resolvers: Array<() => void> = [];

    state.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:work", provider: "anthropic", source: "profile", account: { email: "a@example.com" } },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: { mode: "all-compatible" },
              },
              {
                id: "g1",
                name: "G1",
                isDefault: false,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: { mode: "all-compatible" },
              },
            ],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return { ok: true, payload: { now: Date.now(), harness: "antigravity", signIns: [] } };
      }
      if (method === "harnesses.quota.get") {
        return { ok: true, payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] } };
      }
      if (method === "harnesses.pool.get") {
        return await new Promise((resolve) => {
          resolvers.push(() =>
            resolve({
              ok: true,
              payload: {
                harness: params?.harness,
                transportMode: "endpoint-routed",
                poolId: params?.harness === "claude" ? "g1" : "default",
              },
            }),
          );
        });
      }
      if (method === "apiKeys.list") {
        return { ok: true, payload: { keys: [] } };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole("tab", { name: /G1/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: /G1/i }));

    await waitFor(() => expect(document.querySelector('[data-pool-used-by="g1"]')).not.toBeNull());
    const usedBy = document.querySelector('[data-pool-used-by="g1"]') as HTMLElement;
    expect(within(usedBy).queryByText(/Nothing yet/i)).toBeNull();
    expect(within(usedBy).queryByText(/No projects, harnesses or API keys use G1 yet/i)).toBeNull();

    // Resolve all pending harnesses.pool.get calls -> flips straight to "1 harness".
    await act(async () => {
      for (const resolve of resolvers) resolve();
    });

    await waitFor(() => expect(document.querySelector('[data-used-by-harness="claude"]')).not.toBeNull());
    expect(within(usedBy).getByText("1 harness")).toBeTruthy();
  });

  it("keeps bound keys visible and reports harnesses unreadable instead of Nothing yet when harnesses.pool.get fails", async () => {
    state.request.mockImplementation(async (method: string) => {
      if (method === "onboard.status") {
        return {
          ok: true,
          payload: {
            providers: [
              { id: "anthropic:work", provider: "anthropic", source: "profile", account: { email: "a@example.com" } },
            ],
          },
        };
      }
      if (method === "pools.list") {
        return {
          ok: true,
          payload: {
            defaultPoolId: "default",
            agentPools: {},
            unpooledProfileIds: [],
            pools: [
              {
                id: "default",
                name: "Default Pool",
                isDefault: true,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: { mode: "all-compatible" },
              },
              {
                id: "g1",
                name: "G1",
                isDefault: false,
                accountOrder: ["anthropic:work"],
                accountCount: 1,
                strategy: { kind: "inherit" },
                allowedHarnessesPolicy: { mode: "all-compatible" },
              },
            ],
          },
        };
      }
      if (method === "harnesses.signIns.list") {
        return { ok: true, payload: { now: Date.now(), harness: "antigravity", signIns: [] } };
      }
      if (method === "harnesses.quota.get") {
        return { ok: true, payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] } };
      }
      if (method === "harnesses.pool.get") {
        return { ok: false, error: { message: "gateway unavailable" } };
      }
      if (method === "apikeys.list") {
        return {
          ok: true,
          payload: {
            keys: [
              {
                id: "key-g1",
                name: "Deploy key",
                keyPrefix: "p1_live_99",
                scopes: ["completions"],
                poolId: "g1",
                createdAt: 1,
                expiresAt: null,
                revokedAt: null,
                lastUsedAt: null,
                useCount: 1,
                allowedModels: null,
              },
            ],
          },
        };
      }
      return { ok: true, payload: {} };
    });

    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByRole("tab", { name: /G1/i })).toBeTruthy());
    fireEvent.click(screen.getByRole("tab", { name: /G1/i }));

    await waitFor(() => expect(document.querySelector("[data-used-by-harnesses-error]")).not.toBeNull());
    const usedBy = document.querySelector('[data-pool-used-by="g1"]') as HTMLElement;
    expect(within(usedBy).queryByText(/Nothing yet/i)).toBeNull();
    expect(within(usedBy).queryByText(/No projects, harnesses or API keys use G1 yet/i)).toBeNull();
    expect(usedBy.querySelector('[data-used-by-key="key-g1"]')).not.toBeNull();
    expect(usedBy.querySelector("[data-used-by-harnesses-error]")?.textContent).toMatch(
      /harnesses could not be read/i,
    );
  });

  it("never says no harness uses the pool while one's pool isn't known and the projects can't be read either", () => {
    render(
      <MemoryRouter>
        <PoolUsedBySection
          pool={{ ...BASE_POOL, id: "studio", name: "Studio Pool" }}
          multiPool
          projects={[]}
          projectsReadFailed
          harnessesWithoutPool={[
            { id: "claude", label: "Claude Code", fault: { state: "damaged", resetKeeps: "nothing" } },
          ]}
          boundKeys={[]}
        />
      </MemoryRouter>,
    );
    expect(document.querySelector("[data-used-by-projects-error]")?.textContent).toBe(
      "No API keys or other harnesses use Studio Pool. Projects could not be read.",
    );
    expect(document.querySelector('[data-used-by-harness-fault="claude"]')).not.toBeNull();
  });

  it("lists a harness with damaged or unreadable settings under no pool, and says why under every pool", async () => {
    const poolRow = (id: string, name: string) => ({
      id,
      name,
      isDefault: id === "default",
      accountOrder: ["anthropic:work"],
      accountCount: 1,
      strategy: { kind: "inherit" },
      allowedHarnessesPolicy: { mode: "all-compatible" },
    });
    const storedOf: Record<string, unknown> = {
      claude: { state: "damaged", resetKeeps: "nothing" },
      codex: { state: "damaged", resetKeeps: "rest" },
      kimi: { state: "unavailable" },
    };
    state.request.mockImplementation(async (method: string, params?: { harness?: string }) => {
      switch (method) {
        case "onboard.status":
          return {
            ok: true,
            payload: {
              providers: [
                { id: "anthropic:work", provider: "anthropic", source: "profile", account: { email: "a@example.com" } },
              ],
            },
          };
        case "pools.list":
          return {
            ok: true,
            payload: {
              defaultPoolId: "default",
              agentPools: {},
              unpooledProfileIds: [],
              pools: [poolRow("default", "Default Pool"), poolRow("studio", "Studio Pool")],
            },
          };
        case "harnesses.signIns.list":
          return { ok: true, payload: { now: Date.now(), harness: "antigravity", signIns: [] } };
        case "harnesses.quota.get":
          return { ok: true, payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] } };
        case "harnesses.pool.get": {
          const harness = params?.harness ?? "";
          const storedSettings = storedOf[harness];
          return {
            ok: true,
            payload: {
              harness,
              transportMode: "endpoint-routed",
              ...(storedSettings ? { storedSettings } : { storedSettings: { state: "ok" }, poolId: "default" }),
            },
          };
        }
        default:
          return { ok: true, payload: {} };
      }
    });
    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    const usedBy = async (poolId: string) =>
      waitFor(() => {
        const section = document.querySelector<HTMLElement>(`[data-pool-used-by="${poolId}"]`);
        expect(section?.querySelector("[data-used-by-harness-fault]")).toBeTruthy();
        return section!;
      });
    const expectFaults = (section: HTMLElement) => {
      const said = (harness: string) => section.querySelector<HTMLElement>(`[data-used-by-harness-fault="${harness}"]`)!;
      expect(said("claude").textContent).toBe(
        "Claude Code's saved settings are damaged, so Claude Code isn't listed under any pool. Choose a pool and reset.",
      );
      expect(within(said("claude")).getByRole("link")).toHaveAttribute("href", "/admin/harnesses/claude");
      expect(said("codex").textContent).toContain("saved pool is damaged");
      expect(said("kimi").textContent).toMatch(
        /^Couldn't read .+ Open its settings to try again\. If this keeps happening, restart Arc\.$/,
      );
      for (const harness of Object.keys(storedOf)) {
        expect(section.querySelector(`[data-used-by-harness="${harness}"]`)).toBeNull();
      }
    };

    const onDefault = await usedBy("default");
    expectFaults(onDefault);
    // A harness whose settings read well is still listed.
    expect(onDefault.querySelector('[data-used-by-harness="opencode"]')).not.toBeNull();

    fireEvent.click(screen.getByRole("tab", { name: /Studio Pool/i }));
    const onStudio = await usedBy("studio");
    expectFaults(onStudio);
    expect(within(onStudio).queryByText(/Nothing yet/i)).toBeNull();
    expect(within(onStudio).getByText("No projects, API keys or other harnesses use Studio Pool.")).toBeInTheDocument();
  });

  it("treats a harness with poolUnreadable as unreadable in Used by instead of listing it under Default Pool", async () => {
    const poolRow = (id: string, name: string) => ({
      id,
      name,
      isDefault: id === "default",
      accountOrder: ["anthropic:work"],
      accountCount: 1,
      strategy: { kind: "inherit" },
      allowedHarnessesPolicy: { mode: "all-compatible" },
    });
    state.request.mockImplementation(async (method: string, params?: { harness?: string }) => {
      switch (method) {
        case "onboard.status":
          return {
            ok: true,
            payload: {
              providers: [
                { id: "anthropic:work", provider: "anthropic", source: "profile", account: { email: "a@example.com" } },
              ],
            },
          };
        case "pools.list":
          return {
            ok: true,
            payload: {
              defaultPoolId: "default",
              agentPools: {},
              unpooledProfileIds: [],
              pools: [poolRow("default", "Default Pool"), poolRow("studio", "Studio Pool")],
            },
          };
        case "harnesses.signIns.list":
          return { ok: true, payload: { now: Date.now(), harness: "antigravity", signIns: [] } };
        case "harnesses.quota.get":
          return { ok: true, payload: { harness: "antigravity", now: Date.now(), hold: { thresholdPercent: 3 }, machines: [] } };
        case "harnesses.pool.get": {
          const harness = params?.harness ?? "";
          if (harness === "claude") {
            return {
              ok: true,
              payload: {
                harness,
                transportMode: "endpoint-routed",
                storedSettings: { state: "ok" },
                poolUnreadable: true,
              },
            };
          }
          return {
            ok: true,
            payload: {
              harness,
              transportMode: "endpoint-routed",
              storedSettings: { state: "ok" },
              poolId: "studio",
            },
          };
        }
        default:
          return { ok: true, payload: {} };
      }
    });
    render(
      <MemoryRouter>
        <ProvidersSection />
      </MemoryRouter>,
    );

    const onDefault = await waitFor(() => {
      const section = document.querySelector<HTMLElement>('[data-pool-used-by="default"]');
      expect(section?.querySelector("[data-used-by-harnesses-error]")).toBeTruthy();
      return section!;
    });
    expect(onDefault.querySelector('[data-used-by-harness="claude"]')).toBeNull();
    expect(onDefault.textContent).toContain("Harnesses could not be read.");
  });
});
