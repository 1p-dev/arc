/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";
import { providerChoices } from "@/components/add-account/catalogue";
import { genericProviderDefs, providerDefs, quickAddProvidersFromAvailable } from "@/components/setup/provider-defs";
import { ProviderDetailModal } from "@/components/ProviderDetailModal";
import { AccountActionBar } from "@/components/provider-detail/AccountActionBar";
import { ConnectedProviderDetailModal } from "@/components/provider-detail/ConnectedProviderDetailModal";
import { parseConnectableProviders } from "@/lib/providerConnectCards";
import { providerDisplayName } from "@/lib/provider-display";
import { PROVIDER_LOGOS } from "@/lib/providerLogos";
import { cooldownToastCopy } from "@/lib/cooldown-copy";

/**
 * Two Player One extensions UI (T-1207 step 6):
 * - Add an account lists Player One Provider (plans card + key form) and never Player One Trial (`hiddenFromAdd`).
 * - Player One Trial's account window is the managed window ("Player One manages this connection…"), with no
 *   credential, address, plan switch, reconnect or "API" chip, and title "Player One AI".
 * - Reconnecting a trial account opens the plans card ("Check your Player One plan") with no key form.
 * - Player One Provider's window and key-account reconnect stay as today.
 */

const mocks = vi.hoisted(() => {
  const request = vi.fn();
  return {
    request,
    gateway: { request, httpBaseUrl: "https://gateway.invalid", token: "test-token" },
    gatewayStatus: { status: "connected" },
    usage: { data: null as unknown, loading: false, refreshing: false, error: null, refetch: () => {} },
    project: {
      enabled: true,
      ready: true,
      allProjects: false,
      scope: { kind: "project", projectId: "test-project" },
      scopeProjectId: "test-project",
      requireProjectId: () => "test-project",
      lastProjectId: "test-project",
      selectedProjectId: "test-project",
    },
  };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => mocks.gateway,
  useGatewayStatus: () => mocks.gatewayStatus,
}));
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => mocks.usage,
}));
vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => mocks.project,
}));

const ROWS = [
  {
    id: "player-one-provider",
    label: "Player One Provider",
    baseUrl: "https://providers.1p.dev",
    authKinds: ["api_key"],
    connectableByAgent: true,
    card: {
      auth: "api_key",
      description: "AI that comes with your Player One plan.",
      keyPlaceholder: "Player One Provider client key",
      keyHelp: {
        url: "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/ui#account",
        linkText: "Open your Player One Provider account",
        hint: "— paste your client key here.",
      },
    },
    connectCards: [
      {
        cardId: "player-one-provider",
        provider: "player-one-provider",
        title: "Player One Provider",
        subtitle: "AI that comes with your Player One plan.",
        auth: "api_key",
      },
    ],
    account: {
      billingNote: "Billed through Player One. Plans and usage windows apply per key.",
      accountPlan: true,
    },
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } },
  },
  {
    id: "player-one-trial",
    label: "Player One AI",
    baseUrl: "https://providers.1p.dev",
    authKinds: [],
    connectableByAgent: false,
    connectCards: [
      {
        cardId: "player-one-trial",
        provider: "player-one-trial",
        title: "Player One AI",
        subtitle: "AI that comes with your Player One plan.",
        auth: "api_key",
        hiddenFromAdd: true,
      },
    ],
    uiMeta: {
      displayName: "Player One AI",
      logo: "player-one-provider",
      familyId: "Player One",
      headerChipMode: "usage",
    },
    newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } },
  },
  { id: "openai", label: "OpenAI", newAccount: { key: { serves: ["chat"], phrase: "pay_per_use" } } },
];

const MIXED_PLANS = {
  status: "ok",
  plans: [
    {
      id: "free-trial",
      name: "Free trial",
      displayName: "Player One AI",
      status: "active",
      profileId: "player-one-trial:plan-free-trial",
      account: "connected",
    },
    {
      id: "pro",
      name: "Pro",
      displayName: "Player One Provider",
      status: "active",
      profileId: "player-one-provider:plan-pro",
      account: "available",
    },
  ],
  added: [],
  removed: [],
  rotated: [],
};

let plansAnswer: () => { ok: boolean; payload: unknown };
let onboardProviders: unknown[];

beforeEach(() => {
  plansAnswer = () => ({ ok: true, payload: MIXED_PLANS });
  onboardProviders = [];
  mocks.usage = { data: null, loading: false, refreshing: false, error: null, refetch: () => {} };
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string, params?: Record<string, unknown>) => {
    switch (method) {
      case "providers.available":
        return { ok: true, payload: { providers: ROWS } };
      case "onboard.status":
        return { ok: true, payload: { providers: onboardProviders } };
      case "providers.plans.check":
        return plansAnswer();
      case "providers.usedFor": {
        const profileId = String(params?.profileId ?? "");
        const isTrial = profileId.startsWith("player-one-trial:");
        return {
          ok: true,
          payload: {
            ok: true,
            rows: [
              {
                kind: "chat",
                place: "routable",
                routable: true,
                phrase: isTrial ? "included" : "pay_per_use",
                canBill: !isTrial,
              },
            ],
          },
        };
      }
      default:
        return { ok: true, payload: {} };
    }
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const KEY = { authType: "API key", keyPreview: "Vault key", source: "Saved profile" };
const cardState = () => document.querySelector("[data-player-one-plans]")?.getAttribute("data-player-one-plans");
const checks = () => mocks.request.mock.calls.filter(([method]) => method === "providers.plans.check").length;

describe("Player One Trial hiddenFromAdd in Add an account", () => {
  it("parses manifest connectCards[].hiddenFromAdd and keeps Player One Trial out of chooser and Quick Add", () => {
    const parsed = parseConnectableProviders({
      providers: [
        ...ROWS,
        {
          id: "hidden-quick-add-fixture",
          label: "Hidden Quick Add",
          connectCards: [
            {
              cardId: "hidden-quick-add-fixture",
              title: "Hidden Quick Add",
              auth: "api_key",
              quickAdd: true,
              quickAddOrder: 1,
              hiddenFromAdd: true,
            },
          ],
        },
      ],
    });
    const trialRow = parsed.find((row) => row.id === "player-one-trial");
    expect(trialRow?.connectCards?.[0]?.hiddenFromAdd).toBe(true);

    const genericTrial = genericProviderDefs(parsed).find((def) => def.id === "player-one-trial");
    expect(genericTrial?.hiddenFromAdd).toBe(true);
    expect(providerDefs(parsed).find((def) => def.id === "player-one-trial")?.hiddenFromAdd).toBe(true);

    const visibleChoices = providerChoices(parsed);
    expect(visibleChoices.some((c) => c.id === "player-one-provider")).toBe(true);
    expect(visibleChoices.some((c) => c.id === "player-one-trial")).toBe(false);

    expect(quickAddProvidersFromAvailable(parsed).some((q) => q.setupId === "hidden-quick-add-fixture")).toBe(false);

    const hiddenChoice = providerChoices(parsed, { includeHidden: true }).find((c) => c.id === "player-one-trial");
    expect(hiddenChoice).toMatchObject({
      id: "player-one-trial",
      name: "Player One AI",
      connectLabel: "Included",
    });
    expect(hiddenChoice?.phrase).toBeUndefined();
  });

  it("Add an account lists Player One Provider (plans card + key form) and never Player One Trial", async () => {
    renderAddAccount();
    await screen.findByRole("dialog", { name: "Add an account" });
    await waitFor(() => expect(hasCard("player-one-provider")).toBe(true));
    expect(hasCard("player-one-trial")).toBe(false);

    const search = screen.getByPlaceholderText("Search providers or what you need");
    fireEvent.change(search, { target: { value: "trial" } });
    expect(hasCard("player-one-trial")).toBe(false);
    fireEvent.change(search, { target: { value: "Player One AI" } });
    expect(hasCard("player-one-trial")).toBe(false);

    fireEvent.change(search, { target: { value: "" } });
    fireEvent.click(cardOf("player-one-provider"));
    await waitFor(() => expect(cardState()).toBe("found"));
    // Plans found are listed whichever extension holds them.
    expect(screen.getByText("Free trial")).toBeInTheDocument();
    expect(screen.getByText("Pro")).toBeInTheDocument();

    // Off Player One Cloud, Player One Provider keeps "Connect with a key" -> key form.
    cleanup();
    plansAnswer = () => ({ ok: true, payload: { status: "no-source" } });
    renderAddAccount();
    await waitFor(() => expect(hasCard("player-one-provider")).toBe(true));
    fireEvent.click(cardOf("player-one-provider"));
    await waitFor(() => expect(cardState()).toBe("no-source"));
    fireEvent.click(screen.getByRole("button", { name: "Connect with a key" }));
    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
  });

  it("reconnecting a trial account opens the plans card with no key form, while Player One Provider keeps its key form", async () => {
    renderAddAccount({
      step: "connect",
      providerId: "player-one-trial",
      profileId: "player-one-trial:plan-free-trial",
    });
    await waitFor(() => expect(cardState()).toBe("found"));
    expect(screen.getByRole("heading", { name: "Check your Player One plan" })).toBeInTheDocument();
    expect(screen.getByText("Included")).toBeInTheDocument();
    expect(screen.queryByText("API key")).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(checks()).toBe(1);

    // Even with no plan source, a trial reconnect offers no key form.
    cleanup();
    plansAnswer = () => ({ ok: true, payload: { status: "no-source" } });
    renderAddAccount({
      step: "connect",
      providerId: "player-one-trial",
      profileId: "player-one-trial:plan-free-trial",
    });
    await waitFor(() => expect(cardState()).toBe("no-source"));
    expect(screen.getByText("Player One AI comes with Player One Cloud. There is nothing to set up here.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /key/i })).toBeNull();
    expect(screen.queryByLabelText("API key")).toBeNull();

    // Player One Provider key-account reconnect stays on the key form.
    cleanup();
    renderAddAccount({
      step: "connect",
      providerId: "player-one-provider",
      profileId: "player-one-provider:default",
    });
    expect(await screen.findByLabelText("API key")).toBeInTheDocument();
    expect(cardState()).toBeUndefined();
  });
});

describe("Player One Trial managed window vs Player One Provider window", () => {
  it("shows #1032's managed window for player-one-trial, with no API chip and title Player One AI", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="player-one-trial"
        profileId="player-one-trial:plan-free-trial"
        title="Player One Provider"
        accountKind="api"
        credential={KEY}
        address={{ value: "https://providers.1p.dev/v1" }}
        onPlan={false}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(screen.getByRole("heading", { name: "Player One AI" })).toBeInTheDocument();
    expect(within(dialog).queryByText("API")).toBeNull();
    expect(dialog.querySelector('[data-account-kind="api"]')).toBeNull();
    expect(dialog).toHaveTextContent("Player One manages this connection. There is nothing to set up or sign in to.");
    expect(screen.getByText("Managed by")).toBeInTheDocument();
    expect(screen.queryByText("Credential")).toBeNull();
    expect(dialog).not.toHaveTextContent("Vault key");
    expect(screen.queryByText("Address")).toBeNull();
    expect(screen.queryByText("On a plan")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(dialog).toHaveTextContent("Player One bills its use, under your Player One plan.");
    expect(dialog).not.toHaveTextContent("client key");
  });

  it("renders Included / In your plan chips on Billing and Used-for for a real trial account, never Pay per use", () => {
    for (const [phrase, expectedLabel] of [
      ["included", "Included"],
      ["in_your_plan", "In your plan"],
    ] as const) {
      render(
        <ProviderDetailModal
          open
          onOpenChange={() => {}}
          providerId="player-one-trial"
          profileId="player-one-trial:plan-free-trial"
          title="Player One AI"
          accountKind="included"
          usedFor={{
            answer: {
              profileId: "player-one-trial:plan-free-trial",
              stepOpen: false,
              rows: [{ kind: "chat", place: "routable", routable: true, phrase, canBill: false }],
            },
            accountName: "Player One AI",
            biller: "Player One AI",
            nameOf: () => undefined,
            onSwitch: async () => {},
          }}
        />,
      );
      const dialog = screen.getByRole("dialog");
      const billing = dialog.querySelector("[data-provider-billing]") as HTMLElement;
      const usedFor = dialog.querySelector("[data-provider-detail-used-for]") as HTMLElement;
      expect(within(billing).getByText(expectedLabel)).toBeInTheDocument();
      expect(within(billing).queryByText("Pay per use")).toBeNull();
      expect(within(billing).getByText("Player One bills its use, under your Player One plan.")).toBeInTheDocument();
      expect(within(usedFor).getByText(expectedLabel)).toBeInTheDocument();
      expect(within(usedFor).queryByText("Pay per use")).toBeNull();
      expect(dialog.querySelector('[data-account-kind="api"]')).toBeNull();
      cleanup();
    }
  });

  it("keeps Player One Provider's window as today with credential, address, plan switch and API chip", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="player-one-provider"
        profileId="player-one-provider:default"
        title="Player One Provider"
        accountKind="api"
        credential={KEY}
        address={{ value: "https://providers.1p.dev/v1" }}
        catalogueAccount={{ accountPlan: true, billingNote: "Plans apply per key through your client key." }}
        onPlan={false}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(screen.getByRole("heading", { name: "Player One Provider" })).toBeInTheDocument();
    expect(dialog.querySelector('[data-account-kind="api"]')).not.toBeNull();
    expect(screen.getByText("Credential")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Vault key");
    expect(screen.getByText("Address")).toBeInTheDocument();
    expect(screen.getByText("On a plan")).toBeInTheDocument();
    expect(dialog).toHaveTextContent("Plans apply per key through your client key.");
    expect(screen.queryByText("Managed by")).toBeNull();
  });

  it("hides Reconnect on missing extension and uses Check your Player One plan for signed-out trial accounts", () => {
    render(
      <AccountActionBar
        actions={{
          profileId: "player-one-trial:plan-free-trial",
          providerName: "Player One AI",
          accountName: "Player One AI",
          managedByPlayerOne: true,
          signedOut: true,
          onSignInAgain: () => {},
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Check your Player One plan" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign in again" })).toBeNull();

    cleanup();
    render(
      <AccountActionBar
        actions={{
          profileId: "player-one-trial:plan-free-trial",
          providerName: "Player One AI",
          accountName: "Player One AI",
          managedByPlayerOne: true,
          extensionNotInstalled: true,
        }}
      />,
    );
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(screen.getByRole("button", { name: "Test" })).toBeDisabled();

    cleanup();
    render(
      <AccountActionBar
        actions={{
          profileId: "player-one-provider:default",
          providerName: "Player One Provider",
          accountName: "Player One Provider",
          signedOut: true,
          onSignInAgain: () => {},
        }}
      />,
    );
    expect(screen.getByRole("button", { name: "Sign in again" })).toBeInTheDocument();
  });

  it("clicking Check your Player One plan in a signed-out trial window opens the plans card", async () => {
    onboardProviders = [
      {
        id: "player-one-trial:plan-free-trial",
        profileId: "player-one-trial:plan-free-trial",
        provider: "player-one-trial",
        source: "profile",
        type: "api_key",
        accountKind: "api",
      },
    ];
    render(
      <ConnectedProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId="player-one-trial"
        profileId="player-one-trial:plan-free-trial"
        title="Player One Provider"
        healthIssue={{
          profileId: "player-one-trial:plan-free-trial",
          provider: "player-one-trial",
          label: "Free trial",
          credentialType: "oauth",
          source: "oauth_refresh",
          reason: "auth_permanent",
          severity: "error",
          title: "Sign in expired",
          message: "This account can no longer refresh its sign-in.",
          action: "reconnect",
          actionLabel: "Sign in again",
          attention: true,
        }}
      />,
    );
    const checkBtn = await screen.findByRole("button", { name: "Check your Player One plan" });
    expect(screen.getByRole("heading", { name: "Player One AI" })).toBeInTheDocument();
    expect(screen.queryByText("API")).toBeNull();
    expect(screen.getByText(/Player One manages this connection/)).toBeInTheDocument();

    fireEvent.click(checkBtn);
    await waitFor(() => expect(cardState()).toBe("found"));
    expect(screen.getByRole("heading", { name: "Check your Player One plan" })).toBeInTheDocument();
    expect(screen.queryByLabelText("API key")).toBeNull();
  });
});

describe("Player One Trial display name, logo and cooldown toast", () => {
  it("names player-one-trial Player One AI, maps its logo, and formats its plan-limit toast", () => {
    expect(providerDisplayName("player-one-trial")).toBe("Player One AI");
    expect(PROVIDER_LOGOS["player-one-trial"]?.src).toBe("/icon-192.png");
    const now = Date.now();
    const toast = cooldownToastCopy(
      {
        profileId: "player-one-trial:plan-free-trial",
        provider: "player-one-trial",
        label: "plan-free-trial",
        until: now + 31 * 24 * 60 * 60 * 1000,
        reason: "plan-limit",
      },
      now,
    );
    expect(toast).toEqual({
      title: "Player One AI paused",
      description: "Plan allowance used up.",
    });
  });
});
