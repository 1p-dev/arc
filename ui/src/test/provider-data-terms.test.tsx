/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import {
  PROVIDER_DATA_TERMS_STORAGE_KEY,
  customEndpointProviderId,
  isProviderDataTermsConfirmed,
  JUDGEMENT_DATA_SENTENCE,
  providerDataTermsCopy,
  providerDataTermsId,
  setProviderDataTermsConfirmed,
} from "@/lib/provider-data-terms";
import { fixtureModel, fixtureProviderAccount } from "@/test/helpers/models";
import { cardIds, cardOf, renderAddAccount } from "@/test/helpers/add-account";

const mocks = vi.hoisted(() => ({ request: vi.fn(), vaultCreate: vi.fn() }));

vi.mock("@/gateway/vaultApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/vaultApi")>()),
  createVaultApi: () => ({ create: mocks.vaultCreate, delete: async () => {} }),
}));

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

// Two generic catalogue cards, as `providers.available` sends them for fixture
// providers: one with a region choice (`endpoints`), one with key help and a
// docs link but no endpoints. Their account blocks are the fixture files' own.
const REGION_PROVIDER = fixtureModel("plan-default").provider;
const HELP_PROVIDER = fixtureModel("notes-default").provider;
const REGION_ONE = "https://plan.fixture.invalid/v1";
const genericCard = (overrides: Record<string, unknown>) => ({
  auth: "api_key",
  description: "A fixture provider",
  keyPlaceholder: "fixture-...",
  keyHelp: { url: "https://fixture.invalid/keys", linkText: "Create a fixture key" },
  ...overrides,
});
const CONNECTABLE = [
  {
    id: REGION_PROVIDER,
    label: "Fixture Region",
    authKinds: ["api_key"],
    baseUrl: REGION_ONE,
    card: genericCard({
      endpoints: [
        { label: "Region one", baseUrl: REGION_ONE },
        { label: "Region two", baseUrl: "https://plan-two.fixture.invalid/v1" },
      ],
    }),
    account: fixtureProviderAccount(REGION_PROVIDER),
  },
  {
    id: HELP_PROVIDER,
    label: "Fixture Help",
    authKinds: ["api_key"],
    baseUrl: "https://notes.fixture.invalid/v1",
    card: genericCard({ docsUrl: "https://notes.fixture.invalid/docs" }),
    account: fixtureProviderAccount(HELP_PROVIDER),
  },
];

beforeEach(() => {
  window.localStorage.clear();
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") return { ok: true, payload: { providers: CONNECTABLE } };
    if (method === "onboard.oauth.start") {
      return { ok: true, payload: { authUrl: "https://auth.example.test/sign-in", sessionId: "s", flowType: "redirect" } };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const consentBox = () => screen.getByRole("checkbox") as HTMLInputElement;
/** The key field has no label of its own; it is the one input that is not the consent box. */
const keyField = async () => {
  await screen.findByRole("button", { name: "Save provider" });
  return document.querySelector("input:not([type=checkbox])") as HTMLInputElement;
};

describe("the provider data terms memory", () => {
  it("remembers one tick per provider AND per kind of connection", () => {
    const subscription = providerDataTermsId("anthropic", "subscription");
    const api = providerDataTermsId("anthropic", "api_key");
    expect(subscription).not.toBe(api);

    setProviderDataTermsConfirmed(subscription, true);
    expect(isProviderDataTermsConfirmed(subscription)).toBe(true);
    // The same company's API account is a different set of terms: not confirmed.
    expect(isProviderDataTermsConfirmed(api)).toBe(false);
    expect(isProviderDataTermsConfirmed(providerDataTermsId("openai", "subscription"))).toBe(false);

    // Unticking a box that arrived ticked forgets it.
    setProviderDataTermsConfirmed(subscription, false);
    expect(isProviderDataTermsConfirmed(subscription)).toBe(false);
  });

  it("asks each time, and never throws, when the browser refuses storage", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const id = providerDataTermsId("openai", "api_key");
    expect(() => setProviderDataTermsConfirmed(id, true)).not.toThrow();
    expect(isProviderDataTermsConfirmed(id)).toBe(false);
  });

  it("treats a custom endpoint's host as its provider, and an unparseable one as nobody yet", () => {
    expect(customEndpointProviderId("https://LLM.example.com:11434/v1")).toBe("llm.example.com:11434");
    expect(customEndpointProviderId("llm.example.com/v1")).toBe("llm.example.com");
    expect(customEndpointProviderId("   ")).toBeNull();
    expect(isProviderDataTermsConfirmed(null)).toBe(false);
  });

  it("says whose terms apply, by name, and keeps another company's terms general", () => {
    const subscription = providerDataTermsCopy("Anthropic", "subscription");
    expect(subscription.label).toContain("Anthropic handles my data under its own terms, not Player One's");
    expect(subscription.detail).toContain("may use your chats for training");
    expect(providerDataTermsCopy("Anthropic", "api_key").detail).toContain("API accounts usually have their own commercial terms");
    expect(providerDataTermsCopy("", "custom_endpoint").label).toContain("whoever runs this endpoint");
    // A decision model provider is also sent browser pages (private-repo/1p/plans/browser-locate/); a chat provider's copy says nothing of it.
    expect(providerDataTermsCopy("TypeSafe", "api_key", { judgement: true }).detail).toContain(JUDGEMENT_DATA_SENTENCE);
    expect(providerDataTermsCopy("Anthropic", "api_key").detail).not.toContain(JUDGEMENT_DATA_SENTENCE);
  });
});

describe("connecting a provider waits for the data terms tick", () => {
  it("keeps Save disabled with a key typed until the box is ticked, then remembers it for that provider and kind only", async () => {
    const first = render(<ProviderSetupScreen initialProviderId="anthropic-api" recheck={() => {}} />);
    fireEvent.change(await keyField(), { target: { value: "sk-test-key" } });

    const save = screen.getByRole("button", { name: "Save provider" });
    expect(consentBox().checked).toBe(false);
    expect(save).toBeDisabled();

    fireEvent.click(consentBox());
    expect(save).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["anthropic-api:api_key"]);
    first.unmount();

    // The same provider and kind again: the box arrives ticked, still visible.
    const again = render(<ProviderSetupScreen initialProviderId="anthropic-api" recheck={() => {}} />);
    await keyField();
    // Wait for ProviderSetupScreen's dataTermsId effect to sync the saved localStorage confirmation after auto-select.
    await waitFor(() => expect(consentBox().checked).toBe(true));
    again.unmount();

    // Another provider's API account was never confirmed.
    render(<ProviderSetupScreen initialProviderId="openai-api" recheck={() => {}} />);
    await keyField();
    expect(consentBox().checked).toBe(false);
    expect(screen.getByRole("button", { name: "Save provider" })).toBeDisabled();
  });

  it("does not let a subscription sign-in start until the box is ticked", async () => {
    render(<ProviderSetupScreen initialProviderId="codex" recheck={() => {}} />);
    const signIn = await screen.findByRole("button", { name: "Sign in with ChatGPT" });
    expect(signIn).toBeDisabled();
    expect(screen.getByRole("checkbox")).toHaveAccessibleName(/handles my data under its own terms, not Player One's/);

    fireEvent.click(consentBox());
    expect(screen.getByRole("button", { name: "Sign in with ChatGPT" })).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["codex:subscription"]);
  });
});

/** The Add an account dialog's chooser, every provider in view, with the connectable rows loaded. */
async function openChooser() {
  renderAddAccount();
  await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.available", {}));
  // The generic cards land with the connectable rows.
  await waitFor(() => expect(document.querySelector(`[data-provider-card="${HELP_PROVIDER}"]`)).not.toBeNull());
}

/** The key field itself: on a card with a region choice the first input is a radio. */
const passwordField = async () => {
  await screen.findByRole("button", { name: "Save provider" });
  return document.querySelector("input[type=password]") as HTMLInputElement;
};

const consentOnPage = () =>
  document.querySelector<HTMLInputElement>("[data-provider-data-terms] input[type=checkbox]");

describe("a custom endpoint's tick made before its address", () => {
  it("stays while the address is typed, is remembered for its host, and is asked again for another", async () => {
    await openChooser();
    fireEvent.click(cardOf("custom"));
    const address = (await screen.findByLabelText("Base URL")) as HTMLInputElement;
    fireEvent.click(consentBox());
    for (const typed of ["h", "https://llm", "https://llm.example.com"]) {
      fireEvent.change(address, { target: { value: typed } });
      expect(consentBox().checked, typed).toBe(true);
    }
    // Nothing is remembered for a half-typed host.
    expect(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY)).toBeNull();
    fireEvent.blur(address);
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual(["llm.example.com:custom_endpoint"]);
    expect(consentBox().checked).toBe(true);

    fireEvent.change(address, { target: { value: "https://other.example.com" } });
    expect(consentBox().checked).toBe(false);
  });

  it("goes when it is unticked before the address is left", async () => {
    await openChooser();
    fireEvent.click(cardOf("custom"));
    const address = (await screen.findByLabelText("Base URL")) as HTMLInputElement;
    fireEvent.click(consentBox());
    fireEvent.change(address, { target: { value: "https://llm.example.com" } });
    fireEvent.click(consentBox());
    fireEvent.blur(address);
    expect(consentBox().checked).toBe(false);
    expect(isProviderDataTermsConfirmed("llm.example.com:custom_endpoint")).toBe(false);
  });
});

describe("a generic catalogue card asks too", () => {
  it("names that provider, holds Save with a key typed until the box is ticked, and remembers only its own api_key tick", async () => {
    await openChooser();
    fireEvent.click(cardOf(HELP_PROVIDER));
    fireEvent.change(await passwordField(), { target: { value: "fixture-key" } });

    expect(consentBox()).toHaveAccessibleName(/Fixture Help handles my data under its own terms, not Player One's/);
    const save = screen.getByRole("button", { name: "Save provider" });
    expect(consentBox().checked).toBe(false);
    expect(save).toBeDisabled();

    fireEvent.click(consentBox());
    expect(save).toBeEnabled();
    const stored = JSON.parse(window.localStorage.getItem(PROVIDER_DATA_TERMS_STORAGE_KEY) ?? "{}");
    expect(Object.keys(stored)).toEqual([`${HELP_PROVIDER}:api_key`]);
    // Another generic provider's terms are its own: not confirmed by this tick.
    expect(isProviderDataTermsConfirmed(providerDataTermsId(REGION_PROVIDER, "api_key"))).toBe(false);
  });

  it("asks on the card a region choice adds, and on the card with key help and no regions", async () => {
    for (const [provider, name] of [
      [REGION_PROVIDER, "Fixture Region"],
      [HELP_PROVIDER, "Fixture Help"],
    ] as const) {
      await openChooser();
      fireEvent.click(cardOf(provider));
      await passwordField();
      if (provider === REGION_PROVIDER) expect(screen.getByRole("group", { name: "Region" })).toBeInTheDocument();
      else expect(screen.getByRole("link", { name: /Create a fixture key/ })).toBeInTheDocument();
      expect(consentBox()).toHaveAccessibleName(new RegExp(`${name} handles my data under its own terms`));
      expect(screen.getByRole("button", { name: "Save provider" })).toBeDisabled();
      cleanup();
    }
  });

  it("asks when the Accounts page opens the card directly, as its quick picks and sign in again do", async () => {
    // The dialog's connect step mounts this screen with the card's id as initialProviderId;
    // a generic card's id resolves once the connectable rows have loaded.
    render(<ProviderSetupScreen initialProviderId={REGION_PROVIDER} recheck={() => {}} />);
    fireEvent.change(await passwordField(), { target: { value: "fixture-key" } });
    expect(consentBox()).toHaveAccessibleName(/Fixture Region handles my data under its own terms/);
    expect(screen.getByRole("button", { name: "Save provider" })).toBeDisabled();
    fireEvent.click(consentBox());
    expect(screen.getByRole("button", { name: "Save provider" })).toBeEnabled();
  });
});

/**
 * The guard: no connect phase may offer a connect action without the data
 * terms box, and no connect action may be live before it is ticked. It walks
 * every card the chooser offers -- hand-written, generic (with and without a
 * region choice) and the custom endpoint -- fills every field the phase shows, and
 * checks the actions before and after the tick. The one phase with no connect
 * action (a sign-in on the host's command line) must carry the written notice.
 */
const CONNECT_ACTION = /^(Save provider|Save and connect|Complete setup|Sign in with .+)$/;

function fillEveryField() {
  for (const input of document.querySelectorAll<HTMLInputElement>("input")) {
    if (["checkbox", "radio", "hidden"].includes(input.type) || input.disabled) continue;
    fireEvent.change(input, { target: { value: "https://fixture.invalid/v1" } });
  }
}

// The walk renders every card afresh: about 2.5 s on an idle box, and past
// vitest's 5 s default on a loaded one (seen at 5.4 s in a batch). The budget
// is for that, not for a hang: every wait inside has its own timeout.
const WALK_TIMEOUT_MS = 30_000;

describe("no connect phase renders a connect action without the data terms box", () => {
  it("holds for every card the chooser offers", { timeout: WALK_TIMEOUT_MS }, async () => {
    const walked: string[] = [];
    await openChooser();
    const ids = cardIds();
    cleanup();
    expect(ids.length, "the chooser offered no cards").toBeGreaterThan(0);

    for (const id of ids) {
      window.localStorage.clear();
      await openChooser();
      fireEvent.click(cardOf(id));
      const actions = () => screen.queryAllByRole("button", { name: CONNECT_ACTION });
      const cliNotice = () => document.querySelector("[data-provider-data-terms-note]");
      await waitFor(() => expect(actions().length + (cliNotice() ? 1 : 0), `${id} never settled`).toBeGreaterThan(0));

      if (actions().length === 0) {
        expect(cliNotice(), `${id}: no connect action and no data terms notice`).not.toBeNull();
      } else {
        const box = consentOnPage();
        expect(box, `${id}: a connect action with no data terms box`).not.toBeNull();
        fillEveryField();
        expect(box?.checked, `${id}: the box arrived ticked on a clean browser`).toBe(false);
        for (const action of actions()) {
          expect(action, `${id}: "${action.textContent}" is live before the tick`).toBeDisabled();
        }
        fireEvent.click(box as HTMLInputElement);
        const live =
          actions().some((action) => !action.hasAttribute("disabled")) ||
          screen.queryAllByRole("link", { name: CONNECT_ACTION }).length > 0;
        expect(live, `${id}: nothing to connect with after the tick`).toBe(true);
      }
      walked.push(id);
      cleanup();
    }
    // Both generic shapes and the custom endpoint were among the cards walked.
    expect(walked).toEqual(expect.arrayContaining([REGION_PROVIDER, HELP_PROVIDER, "custom"]));
  });
});

describe("platform-covered providers (connectCards[].coveredByPlatformTerms)", () => {
  const PLATFORM_OWN_PROVIDER = "platform-own-fixture";
  const CUSTOM_URL_PROVIDER = "self-hosted-router-fixture";
  const THIRD_PARTY_PROVIDER = "third-party-fixture";

  beforeEach(() => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") {
        return {
          ok: true,
          payload: {
            providers: [
              {
                id: PLATFORM_OWN_PROVIDER,
                label: "Platform Own",
                authKinds: ["api_key"],
                connectCards: [
                  {
                    cardId: PLATFORM_OWN_PROVIDER,
                    provider: PLATFORM_OWN_PROVIDER,
                    title: "Platform Own",
                    auth: "api_key",
                    coveredByPlatformTerms: true,
                  },
                ],
                card: genericCard({}),
              },
              {
                id: THIRD_PARTY_PROVIDER,
                label: "Third Party",
                authKinds: ["api_key"],
                connectCards: [
                  {
                    cardId: THIRD_PARTY_PROVIDER,
                    provider: THIRD_PARTY_PROVIDER,
                    title: "Third Party",
                    auth: "api_key",
                  },
                ],
                card: genericCard({}),
              },
              {
                id: CUSTOM_URL_PROVIDER,
                label: "Self-Hosted Router",
                authKinds: ["api_key"],
                connectCards: [
                  {
                    cardId: CUSTOM_URL_PROVIDER,
                    provider: CUSTOM_URL_PROVIDER,
                    title: "Self-Hosted Router",
                    auth: "api_key",
                    // Custom/self-hosted endpoints must always keep the third-party terms box even if flagged.
                    coveredByPlatformTerms: true,
                  },
                ],
                card: genericCard({
                  baseUrlField: { label: "Router URL", placeholder: "https://router.example/v1" },
                }),
              },
            ],
          },
        };
      }
      throw new Error(`Unexpected request: ${method}`);
    });
  });

  it("hides the third-party data-terms box and enables Save without a tick when coveredByPlatformTerms is true", async () => {
    render(<ProviderSetupScreen initialProviderId={PLATFORM_OWN_PROVIDER} recheck={() => {}} />);
    const input = await keyField();
    expect(document.querySelector("[data-provider-data-terms]")).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    const save = screen.getByRole("button", { name: "Save provider" });
    expect(save).toBeDisabled();
    fireEvent.change(input, { target: { value: "p1-live-key" } });
    expect(save).toBeEnabled();
  });

  it("still shows the third-party data-terms box and requires its tick for every other provider", async () => {
    render(<ProviderSetupScreen initialProviderId={THIRD_PARTY_PROVIDER} recheck={() => {}} />);
    const input = await keyField();
    expect(document.querySelector("[data-provider-data-terms]")).not.toBeNull();

    const save = screen.getByRole("button", { name: "Save provider" });
    fireEvent.change(input, { target: { value: "ext-live-key" } });
    expect(save).toBeDisabled();

    fireEvent.click(consentBox());
    expect(save).toBeEnabled();
  });

  it("always keeps the third-party data-terms box for custom/self-hosted endpoints with a baseUrlField", async () => {
    render(<ProviderSetupScreen initialProviderId={CUSTOM_URL_PROVIDER} recheck={() => {}} />);
    await screen.findByRole("button", { name: "Save provider" });
    expect(document.querySelector("[data-provider-data-terms]")).not.toBeNull();
    fillEveryField();
    const save = screen.getByRole("button", { name: "Save provider" });
    expect(save).toBeDisabled();

    fireEvent.click(consentBox());
    expect(save).toBeEnabled();
  });

  it("asks again for a second address after a save with Enter from the first one failed", async () => {
    mocks.vaultCreate.mockReset().mockRejectedValue(new Error("The key was not saved."));
    render(<ProviderSetupScreen initialProviderId={CUSTOM_URL_PROVIDER} recheck={() => {}} />);
    await screen.findByRole("button", { name: "Save provider" });
    fireEvent.click(consentBox());
    const address = () => document.querySelector("input[type=url]") as HTMLInputElement;
    fireEvent.change(document.querySelector("input[type=password]") as HTMLInputElement, { target: { value: "router-key" } });
    fireEvent.change(address(), { target: { value: "https://first.example.com" } });
    // Enter saves while the address field still has the focus.
    fireEvent.keyDown(address(), { key: "Enter" });
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

    await screen.findByRole("button", { name: "Save provider" });
    expect(consentBox().checked).toBe(true);
    fireEvent.change(address(), { target: { value: "https://second.example.com" } });
    expect(consentBox().checked).toBe(false);
    expect(screen.getByRole("button", { name: "Save provider" })).toBeDisabled();
    expect(isProviderDataTermsConfirmed("first.example.com:custom_endpoint")).toBe(true);
    expect(isProviderDataTermsConfirmed("second.example.com:custom_endpoint")).toBe(false);
  });
});
