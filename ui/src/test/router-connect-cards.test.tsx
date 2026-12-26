/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConnectableProviders } from "@/lib/providerConnectCards";
import { providerChoices } from "@/components/add-account/catalogue";
import { genericProviderDefs, setupIdForProvider } from "@/components/setup/provider-defs";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";
import { reconnectProfileLabel } from "@/lib/reconnectProfileLabel";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  vaultCreate: vi.fn(),
  vaultDelete: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

// The Player One Provider card reads the plan account's usage; no usage here (player-one-plans-card.test.tsx has it).
vi.mock("@/gateway/jobsApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/jobsApi")>()),
  useProviderUsage: () => ({ data: null, loading: false, refreshing: false, error: null, refetch: () => {} }),
}));

vi.mock("@/gateway/vaultApi", () => ({
  createVaultApi: () => ({
    create: mocks.vaultCreate,
    delete: mocks.vaultDelete,
  }),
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

const ROWS = [
  {
    id: "cliproxy",
    label: "CLIProxyAPI",
    authKinds: ["api_key"],
    connectableByAgent: true,
    card: {
      auth: "api_key",
      description: "Connect your own CLIProxyAPI router with its address and client key",
      keyPlaceholder: "CLIProxyAPI client key",
      logo: "cliproxy.png",
      baseUrlField: {
        label: "Router address",
        placeholder: "https://router.example.com",
        hint: "Your CLIProxyAPI router URL (with or without /v1).",
      },
    },
    newAccount: {
      key: { serves: ["chat", "image-generation"], phrase: "pay_per_use" },
      signIn: { serves: ["chat"], phrase: "in_your_plan" },
    },
  },
  {
    id: "player-one-provider",
    label: "Player One",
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
    account: {
      billingNote: "Billed through Player One. Plans and usage windows apply per key.",
      accountPlan: true,
    },
    newAccount: {
      key: { serves: ["chat", "image-description", "pdf-reading"], phrase: "pay_per_use" },
      signIn: { serves: ["chat"], phrase: "in_your_plan" },
    },
  },
];

beforeEach(() => {
  window.localStorage.clear();
  mocks.request.mockReset();
  mocks.vaultCreate.mockReset();
  mocks.vaultDelete.mockReset();
  mocks.vaultCreate.mockResolvedValue({
    item: { ref: { source: "vault", provider: "player-one", id: "vault-captured-1" } },
  });
  mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === "providers.available") {
      return { ok: true, payload: { providers: ROWS } };
    }
    if (method === "onboard.status") {
      return { ok: true, payload: { providers: [] } };
    }
    if (method === "providers.connect") {
      const provider = (params.provider as { id?: string } | undefined)?.id ?? "unknown";
      return { ok: true, payload: { ok: true, profileId: `${provider}:default`, provider } };
    }
    if (method === "providers.plans.check") {
      // A self-hosted install: no plan source, so the Player One Provider card offers its key form.
      return { ok: true, payload: { status: "no-source" } };
    }
    if (method === "models.flushCaches") {
      return { ok: true, payload: { ok: true } };
    }
    return { ok: true, payload: {} };
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CLIProxyAPI and Player One Provider connect cards", () => {
  it("parses both cards into genericProviderDefs and offers both in providerChoices", () => {
    const parsed = parseConnectableProviders({ providers: ROWS });
    const defs = genericProviderDefs(parsed);
    const cliproxy = defs.find((d) => d.id === "cliproxy");
    const p1 = defs.find((d) => d.id === "player-one-provider");
    expect(cliproxy).toMatchObject({
      id: "cliproxy",
      name: "CLIProxyAPI",
      auth: "api-key",
      logoSrc: "/provider-logos/cliproxy.png",
      connect: { type: "cliproxy" },
      baseUrlField: {
        label: "Router address",
        placeholder: "https://router.example.com",
      },
    });
    expect(p1).toMatchObject({
      id: "player-one-provider",
      name: "Player One",
      auth: "api-key",
      connect: { type: "player-one-provider" },
      account: { accountPlan: true },
    });
    expect(cliproxy?.hiddenFromAdd).toBeUndefined();
    expect(p1?.hiddenFromAdd).toBeUndefined();

    expect(providerChoices(parsed).some((c) => c.id === "cliproxy")).toBe(true);
    expect(providerChoices(parsed).some((c) => c.id === "player-one-provider")).toBe(true);
  });

  it("offers CLIProxyAPI in Add an account beside Player One Provider", async () => {
    renderAddAccount();
    await screen.findByRole("dialog", { name: "Add an account" });
    await waitFor(() => {
      expect(hasCard("player-one-provider")).toBe(true);
    });
    expect(hasCard("cliproxy")).toBe(true);
    expect(cardOf("cliproxy")).toHaveTextContent("CLIProxyAPI");
    expect(cardOf("cliproxy")).toHaveTextContent("Address and key");

    // Searching for CLIProxyAPI in the chooser finds it.
    const search = screen.getByPlaceholderText("Search providers or what you need");
    fireEvent.change(search, { target: { value: "cliproxy" } });
    expect(hasCard("cliproxy")).toBe(true);

    fireEvent.change(search, { target: { value: "" } });
    const p1Card = cardOf("player-one-provider")!;
    expect(p1Card).toHaveTextContent("Player One");
    // It comes with the Player One plan: "Included", and no billing chip of its own (A-1201-11).
    expect(p1Card).toHaveTextContent("Included");
    expect(p1Card).not.toHaveTextContent("API key");
    expect(p1Card.querySelector("[data-billing]")).toBeNull();
    expect(p1Card.querySelector("img")?.getAttribute("src")).toBe("/icon-192.png");
  });

  it("still renders and edits an existing cliproxy account when opened for reconnect", async () => {
    expect(setupIdForProvider({ provider: "cliproxy", type: "api_key" })).toBe("cliproxy");

    renderAddAccount({
      step: "connect",
      providerId: "cliproxy",
      profileId: "cliproxy:providers-1p-dev",
    });
    const dialog = await screen.findByRole("dialog");
    const addressInput = await screen.findByLabelText("Router address");
    expect(dialog).toHaveTextContent("CLIProxyAPI");
    expect(dialog).toHaveTextContent("Address and key");
    expect(dialog.querySelector("img")?.getAttribute("src")).toBe("/provider-logos/cliproxy.png");

    const keyInput = screen.getByLabelText("API key");
    const saveButton = screen.getByRole("button", { name: "Save provider" });
    expect(saveButton).toBeDisabled();

    // Invalid address keeps Save disabled.
    fireEvent.change(addressInput, { target: { value: "ftp://router.example.com" } });
    fireEvent.change(keyInput, { target: { value: "cpa-client-key" } });
    fireEvent.click(screen.getByRole("checkbox"));
    expect(saveButton).toBeDisabled();

    // Valid https address enables Save and sends baseUrl + discovery:true to providers.connect.
    fireEvent.change(addressInput, { target: { value: "https://router.example.com" } });
    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!checkbox.checked) {
      fireEvent.click(checkbox);
    }
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "providers.connect",
        expect.objectContaining({
          provider: {
            id: "cliproxy",
            type: "cliproxy",
            baseUrl: "https://router.example.com",
            discovery: true,
          },
          credentialRef: { source: "vault", provider: "player-one", id: "vault-captured-1" },
          projectId: "test-project",
          holdBillingUses: true,
        }),
      ),
    );
  });

  it("connects Player One Provider with its API key and plan switch", async () => {
    renderAddAccount();
    await screen.findByRole("dialog", { name: "Add an account" });
    await waitFor(() => expect(hasCard("player-one-provider")).toBe(true));

    fireEvent.click(cardOf("player-one-provider")!);
    fireEvent.click(await screen.findByRole("button", { name: "Connect with a key" }));
    const keyInput = await screen.findByLabelText("API key");
    expect(screen.getByRole("link", { name: /Open your Player One Provider account/ })).toHaveAttribute(
      "href",
      "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/ui#account",
    );
    fireEvent.change(keyInput, { target: { value: "p1-client-key" } });
    fireEvent.click(screen.getByRole("switch", { name: "This account is on a plan" }));
    fireEvent.click(screen.getByRole("checkbox"));

    const saveButton = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(mocks.request).toHaveBeenCalledWith(
        "providers.connect",
        expect.objectContaining({
          provider: {
            id: "player-one-provider",
            type: "player-one-provider",
          },
          credentialRef: { source: "vault", provider: "player-one", id: "vault-captured-1" },
          projectId: "test-project",
          accountPlan: true,
          holdBillingUses: true,
        }),
      ),
    );
  });

  it("changes a router's address on the same account: its label goes with the key, never a second cliproxy:default", async () => {
    renderAddAccount({
      step: "connect",
      providerId: "cliproxy",
      profileId: "cliproxy:providers-1p-dev",
      address: { current: "https://providers.1p.dev/v1" },
    });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Change CLIProxyAPI's address");
    const addressInput = (await screen.findByLabelText("Router address")) as HTMLInputElement;
    // The field starts from the address the router has.
    expect(addressInput.value).toBe("https://providers.1p.dev/v1");

    fireEvent.change(addressInput, { target: { value: "https://router.example.com/team" } });
    // The key is asked for again: it reaches the new address only when retyped.
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "cpa-client-key" } });
    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!checkbox.checked) fireEvent.click(checkbox);
    const saveButton = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.connect", expect.anything()));
    const connects = mocks.request.mock.calls.filter(([method]) => method === "providers.connect");
    expect(connects).toHaveLength(1);
    expect(connects[0][1]).toMatchObject({
      provider: { id: "cliproxy", type: "cliproxy", baseUrl: "https://router.example.com/team", discovery: true },
      profileLabel: "providers-1p-dev",
    });
    // The captured key is filed under the same account.
    expect(mocks.vaultCreate.mock.calls[0][0]).toMatchObject({
      aliases: ["cliproxy", "cliproxy:providers-1p-dev"],
    });
  });

  it("says which chats are set to the router's accounts once the address differs", async () => {
    const answer = mocks.request.getMockImplementation();
    mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) =>
      method === "providers.get"
        ? {
            ok: true,
            payload: {
              replaceConfirm: {
                provider: "cliproxy",
                existingProfileId: "cliproxy:default",
                existingBaseUrl: "https://router.example.com",
                keyLabel: "Router key",
                isMintedKey: false,
                managementKeyLinked: false,
                syncedAccountCount: 1,
                poolNames: [],
                chats: { total: 1, helpers: 0, named: [{ sessionKey: "agent:main:a", title: "Budget" }] },
                fingerprint: "fp-1",
              },
            },
          }
        : answer?.(method, params),
    );
    renderAddAccount({
      step: "connect",
      providerId: "cliproxy",
      profileId: "cliproxy:default",
      address: { current: "https://router.example.com/v1" },
    });
    const addressInput = await screen.findByLabelText("Router address");
    expect(document.querySelector("[data-address-chats]")).toBeNull();
    fireEvent.change(addressInput, { target: { value: "https://other.example.com/v1" } });
    await waitFor(() =>
      expect(document.querySelector("[data-address-chats]")).toHaveTextContent(
        "1 chat is set to this router's accounts now: “Budget”.",
      ),
    );
  });

  it("names what else a new address moves and notes the management key is unlinked, saving only once ticked", async () => {
    renderAddAccount({
      step: "connect",
      providerId: "cliproxy",
      profileId: "cliproxy:providers-1p-dev",
      address: { current: "https://providers.1p.dev/v1", alsoMoves: { accounts: ["Work router"], managementKey: true } },
    });
    const addressInput = (await screen.findByLabelText("Router address")) as HTMLInputElement;
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: "cpa-client-key" } });
    // The data terms may already be ticked from the card's last use: tick them only when they are not.
    const terms = screen.getByRole("checkbox", { name: /I understand/ }) as HTMLInputElement;
    if (!terms.checked) fireEvent.click(terms);
    const saveButton = screen.getByRole("button", { name: "Save provider" });

    // The same address moves nothing: no question, Save is ready.
    expect(document.querySelector("[data-address-also-moves]")).toBeNull();
    await waitFor(() => expect(saveButton).not.toBeDisabled());

    // Bare root of the same router matches the server's root normalisation: still no question.
    fireEvent.change(addressInput, { target: { value: "https://providers.1p.dev" } });
    expect(document.querySelector("[data-address-also-moves]")).toBeNull();

    // A new address sends the router's other account's key there and unlinks the old management key.
    fireEvent.change(addressInput, { target: { value: "https://other.example.com/v1" } });
    // The data terms are the endpoint's, so a new address asks them again.
    const newTerms = screen.getByRole("checkbox", { name: /I understand/ }) as HTMLInputElement;
    if (!newTerms.checked) fireEvent.click(newTerms);
    const notice = document.querySelector("[data-address-also-moves]") as HTMLElement;
    expect(notice).toHaveTextContent("Work router");
    expect(notice).toHaveTextContent(/sends the key of its other account \(Work router\) to the new address/i);
    expect(notice).toHaveTextContent(/management key is unlinked/i);
    expect(notice).not.toHaveTextContent(/sends[^.]*management key/i);
    expect(notice).not.toHaveTextContent(/Move them/i);
    expect(saveButton).toBeDisabled();
    fireEvent.click(
      screen.getByRole("checkbox", {
        name: "Also send the key of the 1 other account behind this router to the new address and unlink the old management key",
      }),
    );
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.connect", expect.anything()));
    const connects = mocks.request.mock.calls.filter(([method]) => method === "providers.connect");
    expect(connects).toHaveLength(1);
    expect(connects[0][1]).toMatchObject({
      provider: { baseUrl: "https://other.example.com/v1" },
      profileLabel: "providers-1p-dev",
    });
  });

  it("explains management-key unlink cleanly when no other accounts share the router", async () => {
    renderAddAccount({
      step: "connect",
      providerId: "cliproxy",
      profileId: "cliproxy:providers-1p-dev",
      address: { current: "https://providers.1p.dev/v1", alsoMoves: { accounts: [], managementKey: true } },
    });
    const addressInput = (await screen.findByLabelText("Router address")) as HTMLInputElement;
    fireEvent.change(addressInput, { target: { value: "https://other.example.com/v1" } });
    const notice = document.querySelector("[data-address-also-moves]") as HTMLElement;
    expect(notice).toHaveTextContent(/unlinks the router's management key/i);
    expect(notice).not.toHaveTextContent(/Move them/i);
    expect(
      screen.getByRole("checkbox", { name: "Unlink the old management key and save this address" }),
    ).toBeInTheDocument();
  });

  it("does not start the field from a shown address with a hidden segment, and states unlink conditionally", async () => {
    renderAddAccount({
      step: "connect",
      providerId: "cliproxy",
      profileId: "cliproxy:providers-1p-dev",
      address: { current: "https://router.example.com/***/v1", alsoMoves: { accounts: [], managementKey: true } },
    });
    const addressInput = (await screen.findByLabelText("Router address")) as HTMLInputElement;
    expect(addressInput.value).toBe("");
    fireEvent.change(addressInput, { target: { value: "https://router.example.com/team/v1" } });
    // Whatever is typed, the stored address is unknown here, so the notice states the unlink conditionally.
    const notice = document.querySelector("[data-address-also-moves]") as HTMLElement;
    expect(notice).not.toBeNull();
    expect(notice).toHaveTextContent(/If the address is different, saving it unlinks the router's management key/i);
    expect(
      screen.getByRole("checkbox", { name: "Unlink the old management key if this address is different, and save" }),
    ).toBeInTheDocument();
  });

  it("titles an address-less router's card Set, starting from an empty field", async () => {
    renderAddAccount({ step: "connect", providerId: "cliproxy", profileId: "cliproxy:providers-1p-dev", address: {} });
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("Set CLIProxyAPI's address");
    expect(((await screen.findByLabelText("Router address")) as HTMLInputElement).value).toBe("");
  });

  it("reconnecting a non-default key account keeps its id: no second <provider>:default (#485)", async () => {
    renderAddAccount({ step: "connect", providerId: "player-one-provider", profileId: "player-one-provider:work" });
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "p1-client-key" } });
    fireEvent.click(screen.getByRole("checkbox"));
    const saveButton = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.connect", expect.anything()));
    const connect = mocks.request.mock.calls.find(([method]) => method === "providers.connect")?.[1];
    expect(connect).toMatchObject({ provider: { id: "player-one-provider" }, profileLabel: "work" });
  });

  it("a new account (no reconnect) still sends no label, so the runtime names it default", async () => {
    renderAddAccount({ step: "connect", providerId: "player-one-provider" });
    fireEvent.click(await screen.findByRole("button", { name: "Connect with a key" }));
    fireEvent.change(await screen.findByLabelText("API key"), { target: { value: "p1-client-key" } });
    fireEvent.click(screen.getByRole("checkbox"));
    const saveButton = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveButton).not.toBeDisabled());
    fireEvent.click(saveButton);

    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.connect", expect.anything()));
    const connect = mocks.request.mock.calls.find(([method]) => method === "providers.connect")?.[1];
    expect(connect).not.toHaveProperty("profileLabel");
  });
});

describe("reconnectProfileLabel", () => {
  it("takes the label only from an account of the provider being connected", () => {
    expect(reconnectProfileLabel("cliproxy:providers-1p-dev", "cliproxy")).toBe("providers-1p-dev");
    expect(reconnectProfileLabel("cliproxy:default", "cliproxy")).toBe("default");
    expect(reconnectProfileLabel(undefined, "cliproxy")).toBeUndefined();
    // Another provider's account, a prefix lookalike, or an empty label give nothing.
    expect(reconnectProfileLabel("openai:work", "cliproxy")).toBeUndefined();
    expect(reconnectProfileLabel("cliproxy-2:work", "cliproxy")).toBeUndefined();
    expect(reconnectProfileLabel("cliproxy:", "cliproxy")).toBeUndefined();
  });
});
