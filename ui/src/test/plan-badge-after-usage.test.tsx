/** @vitest-environment jsdom */

/**
 * An account's plan reads the same before and after a usage reading, on its row and in its window. ChatGPT's reading
 * sends the plan as a code ("pro"), sometimes with a credit balance after it ("pro ($4.20)") or the balance alone.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderUsageSnapshot } from "@/gateway/providerUsage";

const state = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    usage: [] as unknown[],
    gateway: { status: "connected", request, on: vi.fn(() => () => {}), onStatus: () => () => {} },
    routing: {
      getTable: vi.fn(async () => ({ providerOrder: [], rules: [], lists: [] })),
      setTable: vi.fn(async (_table: unknown) => undefined),
    },
  };
});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock("@/gateway/hooks", () => ({
  useGateway: () => state.gateway,
  useGatewayStatus: () => ({ status: "connected" }),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => state.routing }));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderCooldowns: () => ({}),
  useProviderHealth: () => ({ data: { updatedAt: Date.now(), issues: [] }, loading: false }),
  useProviderUsage: () => ({
    data: { updatedAt: Date.now(), providers: state.usage },
    loading: false,
    refreshing: false,
    error: null,
    refetch: vi.fn(),
  }),
}));
vi.mock("@/site-assist/schema", () => ({ defineAssist: (definition: unknown) => definition }));
vi.mock("@/site-assist/SiteAssistContext", () => ({ useAssistDefinition: vi.fn() }));
vi.mock("@/site-assist/AssistPrompt", () => ({ ASSIST_PILL_CLASS: "", AssistPromptButton: () => null }));
vi.mock("@/components/ProviderLogo", () => ({ ProviderLogo: () => null }));
vi.mock("@/components/ModelPickerModal", () => ({ isModelFresh: () => true, modelVersion: () => 1 }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
vi.mock("@/components/add-account/AddAccountDialog", () => ({ AddAccountDialog: () => null }));

import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { ProvidersSection } from "@/components/settings/ProvidersSection";
import { ProviderStatusDetails } from "@/components/shell/provider-status/ProviderStatusPanel";

const PROFILE = "openai-codex:studio";
const STORED_AT = Date.parse("2026-06-10T08:00:00Z");
const READ_AT = STORED_AT + 60 * 60_000;

const account = (planLabel?: string) => ({
  provider: "openai-codex",
  profileId: PROFILE,
  profileSource: "oauth" as const,
  email: "studio@example.com",
  fetchedAt: STORED_AT,
  ...(planLabel ? { planLabel } : {}),
});
const reading = (plan: string): ProviderUsageSnapshot => ({
  provider: "openai-codex",
  displayName: "ChatGPT",
  profileId: PROFILE,
  plan,
  planObservedAt: READ_AT,
  lastSuccessAt: READ_AT,
  windows: [{ label: "5h", usedPercent: 0 }],
});

/** The value of a row in the window's facts, such as Plan or Credits. */
const fact = (label: string) =>
  within(screen.getByRole("dialog")).queryByText(label, { selector: "dt" })?.nextElementSibling?.textContent;
const badge = () => screen.getByRole("dialog").querySelector("[data-plan-tag]")?.textContent;

beforeEach(() => {
  state.request.mockReset();
  state.usage = [];
});

afterEach(() => cleanup());

const VIA = {
  adapter: "cliproxy",
  connectionProfileId: "cliproxy:default",
  prefix: "a6",
  ref: "ref-6",
  label: "CLIProxyAPI",
};

/** Opens the account from its row with the stored plan, then lets a newer reading arrive. */
async function readPlan(stored: string, sent: string, via?: typeof VIA) {
  const provider = {
    id: PROFILE,
    provider: "openai-codex",
    source: "profile",
    type: "oauth",
    accountKind: "subscription",
    customName: "Studio",
    account: account(stored),
    ...(via ? { via } : {}),
  };
  state.request.mockImplementation(async (method: string) => ({
    ok: true,
    payload: method === "onboard.status" ? { providers: [provider] } : {},
  }));
  const view = render(<ProvidersSection />);
  fireEvent.click(await screen.findByText("Studio"));
  await waitFor(() => expect(badge()).toBe(stored));
  expectOnRow(`ChatGPT · ${via ? "via CLIProxyAPI" : "Direct"} · ${stored}`);

  state.usage = [{ ...reading(sent), ...(via ? { viaRef: via.ref } : {}) }];
  view.rerender(<ProvidersSection />);
}

/** The row's whole tag, so an amount after the plan's name can't go unnoticed. */
function expectOnRow(tag: string) {
  const row = document.querySelector<HTMLElement>(`[data-routing-row="${PROFILE}"]`)!;
  expect(within(row).getAllByText(tag, { exact: true }).length).toBeGreaterThan(0);
}

describe("the plan on an account's row and in its window", () => {
  it.each([
    ["the bare code", "ChatGPT Pro", "pro", "ChatGPT Pro"],
    ["a code this app has no name for", "ChatGPT Pro Lite", "pro_lite", "ChatGPT Pro Lite"],
    ["a plan that really changed", "ChatGPT Plus", "pro", "ChatGPT Pro"],
  ])("after a reading with %s", async (_name, stored, sent, shown) => {
    await readPlan(stored, sent);
    await waitFor(() => expectOnRow(`ChatGPT · Direct · ${shown}`));
    expect(badge()).toBe(shown);
  });

  it.each([
    ["after the code", "pro ($4.20)"],
    ["alone", "$4.20"],
  ])("shows a credit balance sent %s once, as Credits in the window", async (_name, sent) => {
    await readPlan("ChatGPT Pro", sent);
    await waitFor(() => expect(fact("Credits")).toBe("$4.20"));
    expect(fact("Plan")).toBe("ChatGPT Pro");
    expect(badge()).toBe("ChatGPT Pro");
    expectOnRow("ChatGPT · Direct · ChatGPT Pro");
  });

  it("names the bare code for an account behind a router too", async () => {
    await readPlan("ChatGPT Plus", "pro", VIA);
    await waitFor(() => expectOnRow("ChatGPT · via CLIProxyAPI · ChatGPT Pro"));
    expect(badge()).toBe("ChatGPT Pro");
  });
});

describe("the account window on its own", () => {
  // The Accounts page hands it the full name, the header's status panel the tier alone.
  it.each(["ChatGPT Pro", "Pro"])("keeps the badge %s after a newer reading with the bare code", (planTier) => {
    const accountWindow = () => (
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        profileId={PROFILE}
        title="ChatGPT"
        account={account("ChatGPT Pro")}
        planTier={planTier}
      />
    );
    const view = render(accountWindow());
    expect(badge()).toBe(planTier);

    state.usage = [reading("pro")];
    view.rerender(accountWindow());
    expect(badge()).toBe(planTier);
    expect(within(screen.getByRole("dialog")).queryByText("pro")).toBeNull();
  });

  it("shows a credit balance stored with the plan as Credits, as a router account's can be", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="openai-codex"
        profileId={PROFILE}
        viaLabel="CLIProxyAPI"
        title="ChatGPT"
        account={account("ChatGPT Pro ($4.20)")}
      />,
    );
    expect(badge()).toBe("Pro");
    expect(fact("Plan")).toBe("ChatGPT Pro");
    expect(fact("Credits")).toBe("$4.20");
  });

  it("names the plan when the status panel has only the reading's code", () => {
    const status = {
      detailsChip: {
        key: "chip",
        family: "ChatGPT",
        account: { ...account(), profileId: undefined },
        provider: reading("pro ($4.20)"),
      },
      detailsChipKey: "chip",
      setDetailsChipKey: () => {},
      usesFor: () => undefined,
      cooldowns: {},
      healthIssues: {},
      nowTick: READ_AT,
      refreshLocalProviderStatus: () => {},
    } as unknown as Parameters<typeof ProviderStatusDetails>[0]["status"];
    render(<ProviderStatusDetails status={status} />);
    expect(badge()).toBe("Pro");
  });

  it.each<[string, string]>([
    ["ChatGPT Pro ($4.20)", "ChatGPT Pro ($4.20)"],
    ["pro ($4.20)", "ChatGPT Pro ($4.20)"],
    ["pro ($4.20)", "pro ($4.20)"],
  ])(
    "opens the account window from the status panel with stored plan %s and label %s as Pro and still shows Credits",
    (plan, planLabel) => {
      const status = {
        detailsChip: {
          key: "chip",
          family: "ChatGPT",
          account: { ...account(planLabel), plan, profileId: undefined },
          provider: null,
        },
        detailsChipKey: "chip",
        setDetailsChipKey: () => {},
        usesFor: () => undefined,
        cooldowns: {},
        healthIssues: {},
        nowTick: READ_AT,
        refreshLocalProviderStatus: () => {},
      } as unknown as Parameters<typeof ProviderStatusDetails>[0]["status"];
      render(<ProviderStatusDetails status={status} />);
      expect(badge()).toBe("Pro");
      expect(fact("Plan")).toBe("ChatGPT Pro");
      expect(fact("Credits")).toBe("$4.20");
    },
  );

  it("falls back to the usage reading when the status panel account holds only a credit balance in both fields", () => {
    const status = {
      detailsChip: {
        key: "chip",
        family: "ChatGPT",
        account: { ...account("$4.20"), plan: "$4.20", profileId: undefined },
        provider: reading("pro ($4.20)"),
      },
      detailsChipKey: "chip",
      setDetailsChipKey: () => {},
      usesFor: () => undefined,
      cooldowns: {},
      healthIssues: {},
      nowTick: READ_AT,
      refreshLocalProviderStatus: () => {},
    } as unknown as Parameters<typeof ProviderStatusDetails>[0]["status"];
    render(<ProviderStatusDetails status={status} />);
    expect(badge()).toBe("Pro");
    expect(fact("Plan")).toBeUndefined();
    expect(fact("Credits")).toBe("$4.20");
  });
});
