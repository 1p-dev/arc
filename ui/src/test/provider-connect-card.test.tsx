/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderDetailModal, providerStatusUrl } from "@/components/ProviderDetailModal";
import { ProviderDataTermsConsent } from "@/components/setup/ProviderDataTermsConsent";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import { invalidateProviderAccounts, loadProviderAccounts } from "@/gateway/providerAccounts";
import type { GatewayClient } from "@/gateway/client";
import { isSubscriptionServed } from "@/components/modelProviders";
import { parseAccountNotes, parseConnectableProviders } from "@/lib/providerConnectCards";
import { dataTermsLinks, parseProviderLinks } from "@/lib/provider-links";
import { fixtureModel, fixtureProviderAccount, fixtureProviderLinks } from "@/test/helpers/models";
import { renderAddAccount } from "@/test/helpers/add-account";

/**
 * The generic connect card (C3): a provider with no hand-written card is
 * connected from the card its `providers.available` row describes, and the
 * catalogue's account notes show on the card and on the provider panel as
 * plain text. The providers are the fixture's, and their account blocks are
 * the fixture files' own.
 */

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  rows: [] as unknown[],
  accounts: [] as unknown[] | undefined,
  connected: { ok: true } as Record<string, unknown>,
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("sonner", () => ({ toast: mocks.toast }));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

const VAULT_REF = { source: "vault", provider: "player-one", id: "captured-item" };

vi.mock("@/gateway/vaultApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/vaultApi")>()),
  createVaultApi: () => ({
    create: async () => ({ item: { ref: VAULT_REF } }),
    delete: async () => {},
  }),
}));

const plan = fixtureModel("plan-default").provider;
const notes = fixtureModel("notes-default").provider;
const api = fixtureModel("api-flagship").provider;
const linked = fixtureModel("links-default").provider;
/** player-one-fixture-l9's page links, as the gateway sends them (never the models endpoint). */
const linkedPages = fixtureProviderLinks(linked) as Record<string, string>;
const planAccount = fixtureProviderAccount(plan) as { termsNote: string; billingNote: string };
const notesAccount = fixtureProviderAccount(notes) as { termsNote: string; billingNote: string };

const REGION_ONE = "https://plan.fixture.invalid/v1";
const REGION_TWO = "https://plan-two.fixture.invalid/v1";

/** A card as the gateway sends it; each test overrides what it is about. */
const card = (overrides: Record<string, unknown> = {}) => ({
  auth: "api_key",
  description: "A fixture provider",
  keyPlaceholder: "fixture-...",
  keyHelp: { url: "https://fixture.invalid/keys", linkText: "Create a fixture key" },
  ...overrides,
});

/** The providers.available rows: two card-bearing fixture providers, one without a card. */
function fixtureRows(): unknown[] {
  return [
    {
      id: plan,
      label: "Fixture Plan",
      authKinds: ["api_key"],
      baseUrl: REGION_ONE,
      card: card({
        description: "The fixture's plan-billed provider",
        // The provider's own endpoint is listed second, so starting on it is
        // the card's choice and not the list's order.
        endpoints: [
          { label: "Region two", baseUrl: REGION_TWO },
          { label: "Region one", baseUrl: REGION_ONE },
        ],
      }),
      account: fixtureProviderAccount(plan),
    },
    {
      id: notes,
      label: "Fixture Notes",
      authKinds: ["api_key"],
      baseUrl: "https://notes.fixture.invalid/v1",
      card: card({
        description: "The fixture's provider with account notes",
        keyPlaceholder: "fixture-notes-...",
        docsUrl: "https://notes.fixture.invalid/docs",
        logo: "player-one-fixture-l5.svg",
      }),
      account: fixtureProviderAccount(notes),
    },
    { id: api, label: "Fixture API", authKinds: ["api_key"] },
    {
      id: linked,
      label: "Fixture Links",
      authKinds: ["api_key"],
      // The card's own key link and docs link are the ones the catalogue's links replace.
      card: card({ description: "The fixture's provider with page links", docsUrl: "https://links.fixture.invalid/docs" }),
      links: linkedPages,
    },
  ];
}

beforeEach(() => {
  window.localStorage.clear();
  mocks.rows = fixtureRows();
  mocks.accounts = [];
  mocks.connected = { ok: true };
  mocks.toast.success.mockReset();
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers: mocks.rows } };
    if (method === "providers.connect") return { ok: true, payload: mocks.connected };
    if (method === "models.flushCaches") return { ok: true, payload: {} };
    if (method === "onboard.status") {
      return mocks.accounts ? { ok: true, payload: { providers: mocks.accounts } } : { ok: false, error: { message: "no" } };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

/** The Add an account dialog's chooser, every provider in view. */
async function openChooser() {
  renderAddAccount();
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.available", {}));
}

async function openCard(name: RegExp) {
  await openChooser();
  fireEvent.click(await screen.findByRole("button", { name }));
  await screen.findByRole("button", { name: "Save provider" });
}

function typeKeyAndConsent() {
  fireEvent.change(document.querySelector("input[type=password]") as HTMLInputElement, {
    target: { value: "fixture-key" },
  });
  fireEvent.click(screen.getByRole("checkbox"));
}

function connectParams(): Record<string, unknown> {
  const call = mocks.request.mock.calls.find(([method]) => method === "providers.connect");
  return (call?.[1] ?? {}) as Record<string, unknown>;
}

describe("reading the connectable list", () => {
  it("keeps a whole card, and drops one missing its copy, a logo that is a path, and a lone endpoint", () => {
    const [whole, partial, pathLogo] = parseConnectableProviders({
      providers: [
        { id: "Player-One-Fixture-A", label: "A", card: card({ logo: "a.svg", docsUrl: "https://a.invalid" }) },
        { id: "player-one-fixture-b", label: "B", card: { auth: "api_key", description: "no key copy" } },
        {
          id: "player-one-fixture-c",
          label: "C",
          card: card({ logo: "../../secret.svg", endpoints: [{ label: "Only", baseUrl: REGION_ONE }] }),
        },
      ],
    });
    expect(whole).toMatchObject({ id: "player-one-fixture-a", card: { logo: "a.svg", docsUrl: "https://a.invalid" } });
    expect(partial).not.toHaveProperty("card");
    expect(pathLogo.card).not.toHaveProperty("logo");
    expect(pathLogo.card).not.toHaveProperty("endpoints");
  });

  it("reads an account block with nothing to show or ask as none", () => {
    expect(parseAccountNotes({ termsNote: "  ", accountPlan: false })).toBeUndefined();
    expect(parseAccountNotes(fixtureProviderAccount(plan))).toEqual({ ...planAccount, accountPlan: true });
  });
});

describe("the generic connect card", () => {
  it("is offered for each provider whose row carries a card, and for no other", async () => {
    await openChooser();
    expect(await screen.findByRole("button", { name: /Fixture Plan/ })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Fixture Notes/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Fixture API/ })).not.toBeInTheDocument();
    expect(document.querySelector('img[src="/provider-logos/player-one-fixture-l5.svg"]')).not.toBeNull();
  });

  it("never doubles a provider that has a hand-written card", async () => {
    mocks.rows = [...fixtureRows(), { id: "zai", label: "Z.AI generic", authKinds: ["api_key"], card: card() }];
    await openChooser();
    await screen.findByRole("button", { name: /Fixture Plan/ });
    expect(screen.queryByRole("button", { name: /Z\.AI generic/ })).not.toBeInTheDocument();
  });

  it("shows the terms and billing notes as plain text beside the form, and asks nothing about a plan the catalogue does not offer", async () => {
    await openCard(/Fixture Notes/);
    const aside = document.querySelector("[data-connect-aside]") as HTMLElement;
    expect(aside).toHaveTextContent(`Its terms${notesAccount.termsNote}`);
    expect(aside).toHaveTextContent(notesAccount.billingNote);
    expect(screen.queryByRole("switch")).not.toBeInTheDocument();
    expect(screen.queryByRole("radio")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Create a fixture key" })).toHaveAttribute("href", "https://fixture.invalid/keys");
    expect(screen.getByRole("link", { name: /Fixture Notes API reference/i })).toHaveAttribute(
      "href",
      "https://notes.fixture.invalid/docs",
    );
    expect(document.querySelector("input[type=password]")).toHaveAttribute("placeholder", "fixture-notes-...");
  });

  it("renders a note's Markdown characters as they are", async () => {
    mocks.rows = [
      {
        id: notes,
        label: "Fixture Notes",
        card: card(),
        account: { termsNote: "Use it **only** for [evaluation](https://x.invalid)." },
      },
    ];
    await openCard(/Fixture Notes/);
    expect(screen.getByText("Use it **only** for [evaluation](https://x.invalid).")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "evaluation" })).not.toBeInTheDocument();
  });

  it("connects with the key alone for a provider that asks nothing more", async () => {
    await openCard(/Fixture Notes/);
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(connectParams()).toMatchObject({ credentialRef: VAULT_REF }));
    expect(connectParams().provider).toEqual({ id: notes, type: notes });
    expect(connectParams()).not.toHaveProperty("accountPlan");
  });
});

describe("a provider on a plan unless declined (Ollama Cloud's shape)", () => {
  const declinable = fixtureModel("declinable-default").provider;
  const declinableAccount = fixtureProviderAccount(declinable);
  const declinableRow = () => ({
    id: declinable,
    label: "Fixture Declinable",
    authKinds: ["api_key"],
    card: card({ description: "The fixture's provider on a plan unless declined" }),
    account: declinableAccount,
  });

  it("reads the default as a switch the card asks, starting on", () => {
    expect(parseAccountNotes(declinableAccount)).toMatchObject({ accountPlan: true, planUnlessDeclined: true });
    // Without plan "always" the default means nothing, so it is not read.
    expect(parseAccountNotes({ planUnlessDeclined: true })).toBeUndefined();
  });

  it("starts the switch on, and sends yes unless the operator unticks it", async () => {
    mocks.rows = [declinableRow()];
    await openCard(/Fixture Declinable/);
    const onPlan = screen.getByRole("switch", { name: "This account is on a plan" });
    expect(onPlan).toHaveAttribute("aria-checked", "true");
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(connectParams()).toMatchObject({ accountPlan: true }));
  });

  const reconnect = async () => {
    mocks.rows = [declinableRow()];
    render(<ProviderSetupScreen initialProviderId={declinable} initialProfileId={`${declinable}:shop`} recheck={() => {}} />);
    return screen.findByRole("switch", { name: "This account is on a plan" });
  };
  const save = () => {
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
  };

  it("starts at the answer saved for the account when it is connected again, and keeps it", async () => {
    mocks.accounts = [
      { id: `${declinable}:default`, provider: declinable, accountPlan: true },
      { id: `${declinable}:shop`, provider: declinable, accountPlanDeclined: true },
    ];
    const onPlan = await reconnect();
    await waitFor(() => expect(onPlan).toHaveAttribute("aria-checked", "false"));
    save();
    await waitFor(() => expect(connectParams()).toMatchObject({ profileLabel: "shop", accountPlan: false }));
  });

  it("says which models a corrected answer switched off", async () => {
    mocks.accounts = [{ id: `${declinable}:shop`, provider: declinable, accountPlanDeclined: true }];
    mocks.connected = { ok: true, clearedAllowed: [`${declinable}/one`, `${declinable}/two`] };
    const onPlan = await reconnect();
    await waitFor(() => expect(onPlan).toHaveAttribute("aria-checked", "false"));
    fireEvent.click(onPlan);
    save();
    await waitFor(() => expect(connectParams()).toMatchObject({ accountPlan: true }));
    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith("For the uses that are off now, Arc no longer uses the 2 models you allowed one by one on Fixture Declinable by itself."),
    );
  });

  const UNREAD = "Arc couldn't read the saved answer, so it stays as it is unless you move this switch.";

  it("says so when the saved answer could not be read, and sends none of its own", async () => {
    mocks.accounts = undefined;
    await reconnect();
    expect(await screen.findByText(UNREAD)).toBeInTheDocument();
    save();
    await waitFor(() => expect(connectParams()).toMatchObject({ profileLabel: "shop" }));
    expect(connectParams()).not.toHaveProperty("accountPlan");
  });

  it("says so too when the account to connect again isn't among those it read", async () => {
    mocks.accounts = [{ id: `${declinable}:default`, provider: declinable, accountPlan: true }];
    await reconnect();
    expect(await screen.findByText(UNREAD)).toBeInTheDocument();
    save();
    await waitFor(() => expect(connectParams()).toMatchObject({ profileLabel: "shop" }));
    expect(connectParams()).not.toHaveProperty("accountPlan");
  });

  it("sends the person's own answer whether or not the saved one could be read", async () => {
    mocks.accounts = undefined;
    const onPlan = await reconnect();
    await screen.findByText(UNREAD);
    fireEvent.click(onPlan);
    expect(screen.queryByText(UNREAD)).toBeNull();
    save();
    await waitFor(() => expect(connectParams()).toMatchObject({ accountPlan: false }));
  });

  it("says nothing of a saved answer for a new account, nor where it was read", async () => {
    mocks.accounts = undefined;
    mocks.rows = [declinableRow()];
    await openCard(/Fixture Declinable/);
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("onboard.status", {}));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(screen.queryByText(UNREAD)).toBeNull();
    cleanup();

    mocks.accounts = [{ id: `${declinable}:shop`, provider: declinable, accountPlanDeclined: true }];
    const onPlan = await reconnect();
    await waitFor(() => expect(onPlan).toHaveAttribute("aria-checked", "false"));
    expect(screen.queryByText(UNREAD)).toBeNull();
  });

  it("asks in the provider's own words where its catalogue entry has them", async () => {
    const planWords = {
      label: "This account has a fixture plan",
      on: "The plan pays first.",
      off: "Each use is charged.",
      fact: "Fixture plan",
      answeredOn: "on a fixture plan",
      answeredOff: "no fixture plan",
    };
    mocks.rows = [{ ...declinableRow(), account: { ...declinableAccount, planWords } }];
    await openCard(/Fixture Declinable/);
    const onPlan = screen.getByRole("switch", { name: planWords.label });
    expect(onPlan).toHaveAccessibleDescription(planWords.on);
    fireEvent.click(onPlan);
    expect(onPlan).toHaveAccessibleDescription(planWords.off);
    expect(screen.queryByText(/paid by a flat fee/)).toBeNull();
  });

  it("sends a no when the operator unticks it", async () => {
    mocks.rows = [declinableRow()];
    await openCard(/Fixture Declinable/);
    fireEvent.click(screen.getByRole("switch", { name: "This account is on a plan" }));
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(connectParams()).toMatchObject({ accountPlan: false }));
  });

  it("is subscription-served unless the account declined, and for an env key", () => {
    expect(isSubscriptionServed({ type: "api_key", accountPlan: true, catalogueAccount: declinableAccount })).toBe(true);
    expect(isSubscriptionServed({ catalogueAccount: declinableAccount })).toBe(true);
    expect(isSubscriptionServed({ type: "api_key", accountPlanDeclined: true, catalogueAccount: declinableAccount })).toBe(
      false,
    );
  });
});

describe("a card whose catalogue offers the plan switch, with regional endpoints", () => {
  it("starts on the provider's own endpoint, with the plan switch off", async () => {
    await openCard(/Fixture Plan/);
    expect(screen.getByRole("radio", { name: /Region one/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Region two/ })).not.toBeChecked();
    expect(screen.getByRole("switch", { name: "This account is on a plan" })).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText(planAccount.termsNote)).toBeInTheDocument();
  });

  it("sends the chosen region and the operator's answer", async () => {
    await openCard(/Fixture Plan/);
    fireEvent.click(screen.getByRole("radio", { name: /Region two/ }));
    fireEvent.click(screen.getByRole("switch", { name: "This account is on a plan" }));
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    await waitFor(() => expect(connectParams()).toMatchObject({ accountPlan: true }));
    expect(connectParams().provider).toEqual({ id: plan, type: plan, baseUrl: REGION_TWO });
  });

  it("sends a no when the switch is left off, since the catalogue asked", async () => {
    await openCard(/Fixture Plan/);
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    await waitFor(() => expect(connectParams()).toMatchObject({ accountPlan: false }));
    expect(connectParams().provider).toEqual({ id: plan, type: plan, baseUrl: REGION_ONE });
  });
});

describe("a hand-written card", () => {
  it("shows its provider's catalogue notes, found by the id it connects as", async () => {
    mocks.rows = [{ id: "zai", label: "Z.AI", account: { billingNote: "Billed by the fixture." } }];
    render(<ProviderSetupScreen initialProviderId="zai" recheck={() => {}} />);
    expect(await screen.findByText("Billed by the fixture.")).toBeInTheDocument();
  });

  it("takes its key link and the data-terms links from its provider's catalogue links", async () => {
    mocks.rows = [{ id: "zai", label: "Z.AI", links: linkedPages }];
    render(<ProviderSetupScreen initialProviderId="zai" recheck={() => {}} />);
    expect(await screen.findByRole("link", { name: "Open your Z.AI API keys" })).toHaveAttribute(
      "href",
      linkedPages.keys,
    );
    expect(screen.getByRole("link", { name: "Read Z.AI (GLM)'s terms" })).toHaveAttribute("href", linkedPages.terms);
  });

  it("keeps its own key link where its provider's catalogue declares none", async () => {
    mocks.rows = [{ id: "zai", label: "Z.AI" }];
    render(<ProviderSetupScreen initialProviderId="zai" recheck={() => {}} />);
    expect(await screen.findByRole("link", { name: "Open your Z.AI API keys" })).toHaveAttribute("href", "https://z.ai");
    expect(document.querySelector("[data-provider-data-terms-links]")).toBeNull();
  });
});

describe("a hand-written card whose provider's registry entry names regions (Kimi Code)", () => {
  const OVERSEAS = "https://api.kimi.ai/coding/";
  const CHINA = "https://api.kimi.com/coding/";
  const kimiRow = () => ({
    id: "kimi",
    label: "Kimi Code",
    authKinds: ["api_key"],
    baseUrl: OVERSEAS,
    card: card({
      endpoints: [
        { label: "Overseas", baseUrl: OVERSEAS, keysUrl: "https://www.kimi.ai/code/console" },
        { label: "China", baseUrl: CHINA, keysUrl: "https://www.kimi.com/code/console" },
      ],
    }),
  });

  it("starts on the Overseas service, with that service's key console", async () => {
    mocks.rows = [kimiRow()];
    render(<ProviderSetupScreen initialProviderId="kimi" recheck={() => {}} />);
    expect(await screen.findByRole("radio", { name: /Overseas/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /China/ })).not.toBeChecked();
    expect(screen.getByRole("link", { name: "Create a Kimi Code API key" })).toHaveAttribute(
      "href",
      "https://www.kimi.ai/code/console",
    );
  });

  it("moves the key link with the region, and connects to the region chosen", async () => {
    mocks.rows = [kimiRow()];
    render(<ProviderSetupScreen initialProviderId="kimi" recheck={() => {}} />);
    fireEvent.click(await screen.findByRole("radio", { name: /China/ }));
    expect(screen.getByRole("link", { name: "Create a Kimi Code API key" })).toHaveAttribute(
      "href",
      "https://www.kimi.com/code/console",
    );
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(connectParams().provider).toMatchObject({ id: "kimi", baseUrl: CHINA }));
  });

  it("sends the Overseas service when the operator keeps the default", async () => {
    mocks.rows = [kimiRow()];
    render(<ProviderSetupScreen initialProviderId="kimi" recheck={() => {}} />);
    await screen.findByRole("radio", { name: /Overseas/ });
    typeKeyAndConsent();
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    await waitFor(() => expect(connectParams().provider).toMatchObject({ id: "kimi", baseUrl: OVERSEAS }));
  });
});

describe("a card whose catalogue file links the provider's pages", () => {
  it("links the catalogue's key page, pricing and API reference, not the card's own", async () => {
    await openCard(/Fixture Links/);
    expect(screen.getByRole("link", { name: "Create a fixture key" })).toHaveAttribute("href", linkedPages.keys);
    expect(screen.getByRole("link", { name: /Fixture Links pricing/i })).toHaveAttribute("href", linkedPages.pricing);
    expect(screen.getByRole("link", { name: /Fixture Links API reference/i })).toHaveAttribute("href", linkedPages.docs);
    // One API reference: the catalogue's, never the card's own docs page beside it.
    expect(screen.getAllByRole("link", { name: /API reference/i })).toHaveLength(1);
  });

  it("links the provider's API terms and data-use page from the data-terms box, opening each in a new tab", async () => {
    await openCard(/Fixture Links/);
    const terms = screen.getByRole("link", { name: "Read Fixture Links's terms" });
    const dataUse = screen.getByRole("link", { name: "How Fixture Links uses your data" });
    expect(terms).toHaveAttribute("href", linkedPages.terms);
    expect(dataUse).toHaveAttribute("href", linkedPages.dataUse);
    for (const link of [terms, dataUse]) {
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("shows no link a row carries that is not an https URL", () => {
    const [row] = parseConnectableProviders({
      providers: [{ id: linked, label: "L", links: { ...linkedPages, terms: "javascript:alert(1)" } }],
    });
    expect(row.links).not.toHaveProperty("terms");
    expect(row.links?.status).toBe(linkedPages.status);
  });
});

describe("what each card says it is for", () => {
  it("is the groups of what a new account would serve: a key's for a key card, a sign-in's for a sign-in card", async () => {
    mocks.rows = [
      ...fixtureRows().map((row) =>
        (row as { id: string }).id === notes
          ? { ...(row as object), newAccount: { key: { serves: ["chat", "embedding"], phrase: "pay_per_use" } } }
          : row,
      ),
      {
        id: "openai-codex",
        label: "ChatGPT",
        authKinds: ["oauth"],
        newAccount: {
          key: { serves: ["chat", "transcription"], phrase: "pay_per_use" },
          signIn: { serves: ["chat", "image-generation", "image-description"], phrase: "in_your_plan" },
        },
      },
    ];
    await openChooser();
    const groupsOf = (name: RegExp) => {
      const list = screen.getByRole("button", { name }).querySelector("[data-provider-capabilities]");
      return list ? [...list.querySelectorAll("[data-capability]")].map((chip) => chip.textContent).join(", ") : null;
    };
    await waitFor(() => expect(groupsOf(/Fixture Notes/)).toBe("Chat, Memory search"));
    // The ChatGPT card is the sign-in: what a sign-in serves, never what a key would.
    expect(groupsOf(/ChatGPT Subscription/)).toBe("Chat, Images");
    expect(screen.getByRole("button", { name: /ChatGPT Subscription/ }).querySelector("[data-billing]")).toHaveAttribute(
      "data-billing",
      "in_your_plan",
    );
    // A provider the runtime said nothing about shows no groups and no billing.
    expect(groupsOf(/Fixture Plan/)).toBeNull();
    expect(screen.getByRole("button", { name: /Fixture Plan/ }).querySelector("[data-billing]")).toBeNull();
  });

  it("reads a row's kinds as the page can name them", () => {
    const [row] = parseConnectableProviders({
      providers: [{ id: "voyage", label: "Voyage AI", kinds: ["embedding", "bogus"] }],
    });
    expect(row.kinds).toEqual(["embedding"]);
    expect(parseConnectableProviders({ providers: [{ id: "x", label: "X", kinds: [] }] })[0]).not.toHaveProperty("kinds");
  });
});

describe("the data-terms box's links", () => {
  const box = (kind: "api_key" | "subscription" | "custom_endpoint") =>
    render(
      <ProviderDataTermsConsent
        providerName="Fixture Links"
        kind={kind}
        checked={false}
        onChange={() => {}}
        links={dataTermsLinks(parseProviderLinks(linkedPages), kind)}
      />,
    );

  it("are the subscription's own pages for a sign-in", () => {
    box("subscription");
    expect(screen.getByRole("link", { name: "Read Fixture Links's terms" })).toHaveAttribute(
      "href",
      linkedPages.subscriptionTerms,
    );
    expect(screen.getByRole("link", { name: "How Fixture Links uses your data" })).toHaveAttribute(
      "href",
      linkedPages.subscriptionDataUse,
    );
  });

  it("are none for a custom endpoint, which has no catalogue provider", () => {
    box("custom_endpoint");
    expect(document.querySelector("[data-provider-data-terms-links]")).toBeNull();
  });
});

describe("the provider panel", () => {
  const panel = (props: {
    catalogueAccount?: ReturnType<typeof parseAccountNotes>;
    onPlan?: boolean;
    accountKind?: "api" | "subscription" | "included";
    uses?: Array<{ kind: "chat"; phrase: "pay_per_use" | "included" }>;
  }) =>
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId={plan}
        title="Fixture Plan"
        credential={{ authType: "API key", keyPreview: "fixt...-key", source: "Saved profile" }}
        {...props}
      />,
    );

  /** The value the billing card gives a fact, by its label. */
  const billingFact = (label: string) => {
    const card = document.querySelector("[data-provider-billing]") as HTMLElement;
    const term = Array.from(card.querySelectorAll("dt")).find((dt) => dt.textContent === label);
    return term?.nextElementSibling?.textContent;
  };

  it("shows the notes as plain text, and whether this account is on a plan", () => {
    panel({ catalogueAccount: parseAccountNotes(fixtureProviderAccount(plan)), onPlan: true });
    expect(screen.getByText(planAccount.termsNote).textContent).toBe(`Terms: ${planAccount.termsNote}`);
    // With no phrase for the account, the catalogue's billing note leads the Billing card.
    expect(screen.getByText(planAccount.billingNote).closest("[data-provider-billing]")).not.toBeNull();
    expect(billingFact("On a plan")).toBe("Yes");
  });

  it("answers no for an account left off the plan, and says nothing of a plan the provider does not offer", () => {
    panel({ catalogueAccount: parseAccountNotes(fixtureProviderAccount(plan)), onPlan: false });
    expect(billingFact("On a plan")).toBe("No");
    cleanup();

    panel({ catalogueAccount: parseAccountNotes(fixtureProviderAccount(notes)), onPlan: false });
    expect(screen.getByText(notesAccount.termsNote)).toBeInTheDocument();
    expect(screen.queryByText(/On a plan/)).not.toBeInTheDocument();
  });

  it("omits On a plan on an included plan account even when the provider asks for operator keys", () => {
    panel({
      catalogueAccount: parseAccountNotes(fixtureProviderAccount(plan)),
      accountKind: "included",
      onPlan: false,
      uses: [{ kind: "chat", phrase: "included" }],
    });
    const card = document.querySelector("[data-provider-billing]") as HTMLElement;
    expect(card.querySelector('[data-billing="included"]')?.textContent).toBe("Included");
    expect(screen.queryByText(/On a plan/)).not.toBeInTheDocument();
  });

  it("puts the shared billing chip in place of the note when the account's phrase is known", () => {
    panel({ catalogueAccount: parseAccountNotes(fixtureProviderAccount(plan)), uses: [{ kind: "chat", phrase: "pay_per_use" }] });
    const card = document.querySelector("[data-provider-billing]") as HTMLElement;
    expect(card.querySelector('[data-billing="pay_per_use"]')?.textContent).toBe("Pay per use");
    expect(screen.queryByText(planAccount.billingNote)).not.toBeInTheDocument();
  });

  it("shows nothing extra for a provider whose catalogue declares no notes", () => {
    panel({});
    expect(document.querySelector("[data-provider-billing]")).toBeNull();
    expect(document.querySelector("[data-provider-terms]")).toBeNull();
    expect(document.querySelector("[data-provider-links]")).toBeNull();
  });

  it("links the provider's own pages, and its status page from the catalogue", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId={linked}
        title="Fixture Links"
        catalogueLinks={parseProviderLinks(linkedPages)}
      />,
    );
    const links = document.querySelector("[data-provider-links]") as HTMLElement;
    expect(links).not.toBeNull();
    for (const [label, key] of [
      ["Models", "models"],
      ["Pricing", "pricing"],
      ["Model retirements", "deprecations"],
      ["API keys", "keys"],
      ["Terms", "terms"],
      ["How your data is used", "dataUse"],
      ["Subscription terms", "subscriptionTerms"],
    ] as const) {
      expect(screen.getByRole("link", { name: label }), label).toHaveAttribute("href", linkedPages[key]);
    }
    expect(screen.getByRole("link", { name: /Service status/ })).toHaveAttribute("href", linkedPages.status);
  });

  it("ends the About card with the status row under the pages, each page's icon bound to its last word", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId={linked}
        title="Fixture Links"
        catalogueLinks={parseProviderLinks(linkedPages)}
      />,
    );
    const links = document.querySelector("[data-provider-links]") as HTMLElement;
    const status = screen.getByRole("link", { name: /Service status/ });
    // The status row spans the card under the grid of pages, its last row.
    expect(links.nextElementSibling).toBe(status);
    expect(links.parentElement?.lastElementChild).toBe(status);
    // A long label wraps in its column, but the icon never starts a line alone.
    const lastWord = screen.getByRole("link", { name: "How your data is used" }).querySelector("[data-link-last-word]");
    expect(lastWord?.textContent).toBe("used");
    expect(lastWord?.querySelector("svg")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Models" }).querySelector("[data-link-last-word]")?.textContent).toBe("Models");
  });

  it("puts the About card in one row across both columns, under them, with the sync time last", () => {
    render(
      <ProviderDetailModal
        open
        onOpenChange={() => {}}
        providerId={linked}
        title="Fixture Links"
        catalogueLinks={parseProviderLinks(linkedPages)}
        account={{ provider: linked, profileId: `${linked}:default`, profileSource: "oauth", email: "owner@example.com", fetchedAt: 1 }}
        uses={[{ kind: "chat", phrase: "in_your_plan" }]}
      />,
    );
    const [use, facts] = Array.from(document.querySelectorAll<HTMLElement>("[data-provider-detail-column]"));
    const row = document.querySelector('[data-provider-detail-row="about"]') as HTMLElement;
    // The grid's last child, spanning it, after both columns: neither column holds the provider's pages.
    expect(row.parentElement).toBe(use.parentElement);
    expect(row.parentElement?.lastElementChild).toBe(row);
    expect(row).toHaveClass("col-span-full");
    expect(row.querySelector("[data-provider-links]")).not.toBeNull();
    expect(use.querySelector("[data-provider-links]")).toBeNull();
    expect(facts.querySelector("[data-provider-links]")).toBeNull();
    expect(row.lastElementChild).toHaveTextContent(/^Account details last synced/);
    // What it can do still closes the left column.
    expect(use.lastElementChild).toHaveTextContent(/^What it can do/);
  });
});

describe("a provider's status page", () => {
  const onboardStatus = (providers: unknown[]) =>
    ({
      status: "connected",
      request: async (method: string) =>
        method === "onboard.status" ? { ok: true, payload: { providers } } : { ok: false },
    }) as unknown as GatewayClient;

  afterEach(() => invalidateProviderAccounts());

  it("comes from the catalogue's links, as the shared provider-accounts cache holds them", async () => {
    invalidateProviderAccounts();
    await loadProviderAccounts(
      onboardStatus([{ id: `${linked}:default`, provider: linked, source: "profile", catalogueLinks: linkedPages }]),
      { force: true },
    );
    expect(providerStatusUrl(linked)).toBe(linkedPages.status);
    expect(providerStatusUrl(` ${linked.toUpperCase()} `)).toBe(linkedPages.status);
  });

  it("is none for a provider whose catalogue links no status page: the UI keeps no table of its own", async () => {
    invalidateProviderAccounts();
    await loadProviderAccounts(onboardStatus([{ id: "zai:default", provider: "zai", source: "profile" }]), {
      force: true,
    });
    for (const provider of ["zai", "anthropic", "openai", "google", "mistral"]) {
      expect(providerStatusUrl(provider), provider).toBeUndefined();
    }
  });
});
