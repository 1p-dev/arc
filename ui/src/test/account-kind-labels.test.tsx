/** @vitest-environment jsdom */

// Every surface that chooses or shows a model or an account says what kind of
// account it is: "API" (an API key, billed per token by the provider),
// "Subscription" (a plan or sign-in, not a pay-per-token key) or "Included"
// (provided with Player One). On mai (2026-09-25) the picker listed the OpenAI API
// group above ChatGPT with the same logo, and an API key was spent by accident.
// The label is one quiet element (AccountKindLabel), and the kind is read off
// the same onboard.status row the pickers rank their groups by. Fixture
// providers and models only.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";

const routing = vi.hoisted(() => ({
  getRouting: vi.fn(async () => ({ table: {}, unavailable: [] })),
  getTable: vi.fn(async () => ({})),
  setModelIgnored: vi.fn(),
}));
vi.mock("@/gateway/routing", () => ({ useRoutingApi: () => routing }));
vi.mock("@/gateway/jobsApi", () => ({
  useProviderAccounts: () => ({ data: null, loading: false, refetch: vi.fn() }),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: vi.fn() }),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { AccountKindLabel } from "@/components/AccountKindLabel";
import { ModelInfoModal } from "@/components/ModelInfoModal";
import { ModelPickerModal } from "@/components/ModelPickerModal";
import { ModelRoutingEditor } from "@/components/ModelRoutingEditor";
import { collapseProviderRows, isSubscriptionServed, providerRow, resolveProviderFamily } from "@/components/modelProviders";
import { RoutingList } from "@/components/routing-list/RoutingList";
import { toRoutingRow } from "@/components/settings/model-lists/kind-rows";
import { impliedBilling } from "@/lib/accountKind";
import { accountKindFor, sharedAccountKind } from "@/lib/providerAccountKind";
import type { ProviderMeta } from "@/monitors/hooks";
import { FIXTURE_CATALOGUE_DIR, fixtureModel, fixtureModels, fixtureProviders, parseJsonc } from "@/test/helpers/models";

// A provider each way the catalogue bills: per token, every account on a plan,
// a sign-in is the plan, an account the operator marks, on a plan unless
// declined, and the platform's own.
const METERED = fixtureModel("api-flagship");
const ALWAYS = fixtureModel("always-default");
const SIGN_IN_PLAN = fixtureModel("oauth-priced").provider;
const INCLUDED = "player-one-fixture-l18";

type Credential = { source?: "profile" | "env"; type?: string; accountPlan?: boolean; accountPlanDeclined?: boolean };

/** An onboard.status row as the gateway sends it: the credential, and its provider's catalogue facts (withCatalogueAccounts). */
function gatewayRow(provider: string, credential: Credential = { source: "profile", type: "api_key" }): ProviderMeta {
  const file = parseJsonc(readFileSync(join(FIXTURE_CATALOGUE_DIR, `${provider}.jsonc`), "utf8")) as {
    account?: Record<string, unknown>;
    billing?: { perToken: boolean; plan: boolean };
    included?: boolean;
  };
  const account = file.account;
  const onPlanUnlessDeclined =
    account?.planUnlessDeclined === true && (credential.source ?? "profile") === "profile" && credential.accountPlanDeclined !== true;
  return {
    provider,
    source: credential.source ?? "profile",
    ...(credential.type ? { type: credential.type } : {}),
    ...(credential.accountPlan || onPlanUnlessDeclined ? { accountPlan: true } : {}),
    ...(credential.accountPlanDeclined ? { accountPlanDeclined: true } : {}),
    ...(account ? { catalogueAccount: account } : {}),
    catalogueBilling: file.billing ?? impliedBilling(account as never),
    ...(file.included ? { catalogueIncluded: true } : {}),
  };
}

const HELD: Credential[] = [
  { source: "profile", type: "api_key" },
  { source: "profile", type: "oauth" },
  { source: "profile", type: "token" },
  { source: "env" },
  { source: "profile", type: "api_key", accountPlan: true },
  { source: "profile", type: "api_key", accountPlanDeclined: true },
];

beforeEach(() => {
  vi.clearAllMocks();
});

describe("the account kind of an onboard.status row", () => {
  it("is Subscription exactly where isSubscriptionServed says a row is plan-billed, on every fixture provider", () => {
    for (const provider of fixtureProviders()) {
      for (const credential of HELD) {
        const row = gatewayRow(provider, credential);
        const kind = accountKindFor(row);
        expect(kind, JSON.stringify(row)).toBeDefined();
        if (kind !== "included") {
          expect(kind === "subscription", JSON.stringify(row)).toBe(isSubscriptionServed(row));
        }
      }
    }
  });

  it("tells an API key from a sign-in on a provider that bills both ways", () => {
    expect(accountKindFor(gatewayRow(SIGN_IN_PLAN, { type: "api_key" }))).toBe("api");
    expect(accountKindFor(gatewayRow(SIGN_IN_PLAN, { type: "oauth" }))).toBe("subscription");
    expect(accountKindFor(gatewayRow(METERED.provider, { type: "oauth" }))).toBe("api");
    expect(accountKindFor(gatewayRow(ALWAYS.provider))).toBe("subscription");
    expect(accountKindFor(gatewayRow(INCLUDED))).toBe("included");
  });

  it("reads the provider's most telling row, so a named sign-in beside an API key makes a Subscription", () => {
    const rows = collapseProviderRows([
      gatewayRow(SIGN_IN_PLAN, { type: "api_key" }),
      gatewayRow(SIGN_IN_PLAN, { type: "oauth" }),
    ]);
    expect(accountKindFor(providerRow(rows, SIGN_IN_PLAN))).toBe("subscription");
  });

  it("calls an API key on a provider the catalogue has no file for API, and says nothing else there", () => {
    // A custom provider the operator added with a key, stored or in the config.
    expect(accountKindFor({ type: "api_key" })).toBe("api");
    expect(accountKindFor({ type: "api_key", source: "config" })).toBe("api");
    // A sign-in or a token says nothing about a plan without a file.
    expect(accountKindFor({ type: "oauth" })).toBeUndefined();
    expect(accountKindFor({ type: "token" })).toBeUndefined();
    // A keyless local endpoint's config row holds no key; an env row states nothing.
    expect(accountKindFor({ type: "api_key", source: "config", keyless: true })).toBeUndefined();
    expect(accountKindFor({ source: "env" })).toBeUndefined();
  });

  it("has no kind for no row, and a group shares a kind only when all agree", () => {
    expect(accountKindFor(undefined)).toBeUndefined();
    expect(sharedAccountKind(["api", "api"])).toBe("api");
    expect(sharedAccountKind(["api", "subscription"])).toBeUndefined();
    expect(sharedAccountKind(["subscription", undefined])).toBeUndefined();
  });

  it("respects runtime accountKind=subscription on virtual api_key rows (e.g. Google Antigravity via CLIProxyAPI)", () => {
    const virtualAg: ProviderMeta = {
      id: "google-antigravity:via:cliproxy:a2",
      provider: "google-antigravity",
      source: "profile",
      type: "api_key",
      accountKind: "subscription",
    };
    expect(accountKindFor(virtualAg)).toBe("subscription");
    expect(isSubscriptionServed(virtualAg)).toBe(true);
    const collapsed = collapseProviderRows([
      { provider: "google-antigravity", source: "profile", type: "api_key", accountKind: "api" },
      virtualAg,
    ]);
    expect(accountKindFor(providerRow(collapsed, "google-antigravity"))).toBe("subscription");

    // Explicit accountKind="api" ranks below subscription even if paired with an OAuth/subscription sibling.
    const apiFirst = collapseProviderRows([
      { provider: "anthropic", source: "profile", type: "oauth", accountKind: "api" },
      { provider: "anthropic", source: "profile", type: "api_key", accountKind: "subscription" },
    ]);
    expect(accountKindFor(providerRow(apiFirst, "anthropic"))).toBe("subscription");
  });
});

describe("AccountKindLabel", () => {
  it("says the word, quietly, with what it means on hover", () => {
    const { container } = render(
      <>
        <AccountKindLabel kind="api" />
        <AccountKindLabel kind="subscription" />
        <AccountKindLabel kind="included" />
        <AccountKindLabel kind={undefined} />
      </>,
    );
    const labels = [...container.querySelectorAll("[data-account-kind]")];
    expect(labels.map((label) => [label.textContent, label.getAttribute("title")])).toEqual([
      ["API", "API: an API key, billed per token by the provider."],
      ["Subscription", "Subscription: a plan or sign-in, not a pay-per-token key."],
      ["Included", "Included: provided with Player One, at no cost to you."],
    ]);
    // One neutral tone for all three: the muted tag the admin model lists use for "Default".
    for (const label of labels) {
      expect(label.className).toContain("bg-muted");
      expect(label.className).toContain("text-muted-foreground");
    }
  });
});

/** The label inside an element, as its word. */
function kindIn(element: Element | null | undefined): string | undefined {
  return element?.querySelector("[data-account-kind]")?.textContent ?? undefined;
}

describe("the full-screen model picker", () => {
  it("labels each provider group and each row with its account's kind", () => {
    render(
      <ModelPickerModal
        models={[...fixtureModels(METERED.provider), ...fixtureModels(ALWAYS.provider)]}
        connectedProviders={[gatewayRow(METERED.provider), gatewayRow(ALWAYS.provider)]}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    const header = (provider: string) =>
      screen.getByRole("heading", { name: resolveProviderFamily(provider).label }).parentElement;
    expect(kindIn(header(METERED.provider))).toBe("API");
    expect(kindIn(header(ALWAYS.provider))).toBe("Subscription");
    // The rows say it too, where the green Subscription pill once sat.
    expect(kindIn(screen.getByRole("button", { name: `Use ${METERED.name}` }))).toBe("API");
    expect(kindIn(screen.getByRole("button", { name: `Use ${ALWAYS.name}` }))).toBe("Subscription");
  });

  it("shows no group label where the group's providers differ, and each row its own", () => {
    // Local Ollama (no catalogue file: no kind) and a plan provider, as one family.
    const local = { ...METERED, provider: "ollama", id: "local-fixture", name: "Local Fixture" };
    const cloud = { ...ALWAYS, provider: "cloud-ollama", id: "cloud-fixture", name: "Cloud Fixture" };
    render(
      <ModelPickerModal
        models={[local, cloud]}
        connectedProviders={[
          { provider: "ollama", source: "config" },
          { ...gatewayRow(ALWAYS.provider), provider: "cloud-ollama" },
        ]}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(kindIn(screen.getByRole("heading", { name: "Ollama" }).parentElement)).toBeUndefined();
    expect(kindIn(screen.getByRole("button", { name: "Use Cloud Fixture" }))).toBe("Subscription");
    expect(kindIn(screen.getByRole("button", { name: "Use Local Fixture" }))).toBeUndefined();
  });
});

describe("the Default list and fallback chain (the routing editor)", () => {
  it("puts the kind beside each entry's provider", () => {
    render(
      <ModelRoutingEditor
        modelList={[`${ALWAYS.provider}/${ALWAYS.id}`, `${METERED.provider}/${METERED.id}[low]`]}
        onChange={vi.fn()}
        connectedModels={[ALWAYS, METERED]}
        connectedProviders={[gatewayRow(ALWAYS.provider), gatewayRow(METERED.provider)]}
      />,
    );
    const row = (name: string) => screen.getByRole("button", { name: `${name}: details` });
    expect(kindIn(row(ALWAYS.name))).toBe("Subscription");
    expect(kindIn(row(METERED.name))).toBe("API");
    expect(within(row(METERED.name)).getByText(resolveProviderFamily(METERED.provider).label)).toBeTruthy();
  });
});

describe("the model info card", () => {
  it("names the provider with its account's kind", () => {
    render(<ModelInfoModal model={METERED} accountKind="api" onClose={vi.fn()} />);
    const line = document.body.querySelector("[data-model-info-provider]");
    expect(line?.textContent).toBe(`${resolveProviderFamily(METERED.provider).label}API`);
  });

  it("shows the kind the caller gives, once", () => {
    render(<ModelInfoModal model={ALWAYS} accountKind="subscription" onClose={vi.fn()} />);
    expect(kindIn(document.body.querySelector("[data-model-info-provider]"))).toBe("Subscription");
    expect(document.body.querySelectorAll("[data-account-kind]")).toHaveLength(1);
  });
});

describe("the kind pages' lists (Voice, Image, Embedding, Decision, Web Search)", () => {
  it("label each row with the kind the runtime gives, and none where it gives none", () => {
    const rows = [
      toRoutingRow({ key: `${INCLUDED}/included-transcribe`, provider: INCLUDED, id: "included-transcribe", name: "Included transcription", label: "Player One Voice", accountKind: "included", usable: true, placed: false }, "routable"),
      toRoutingRow({ key: `${METERED.provider}/fixture-a`, provider: METERED.provider, id: "fixture-a", name: "Fixture A", accountKind: "api", usable: true, placed: false }, "routable"),
      toRoutingRow({ key: "self-hosted/fixture-b", provider: "self-hosted", id: "fixture-b", name: "Fixture B", usable: true, placed: false }, "routable"),
    ];
    render(
      <MemoryRouter>
        <RoutingList rows={rows} onChange={vi.fn()} label="Transcription models" />
      </MemoryRouter>,
    );
    const row = (name: string) => screen.getByText(name).closest('[role="listitem"]');
    expect(kindIn(row("Included transcription"))).toBe("Included");
    expect(kindIn(row("Fixture A"))).toBe("API");
    expect(kindIn(row("Fixture B"))).toBeUndefined();
  });
});
