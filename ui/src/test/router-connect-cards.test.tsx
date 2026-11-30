/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConnectableProviders } from "@/lib/providerConnectCards";
import { genericProviderDefs } from "@/components/setup/provider-defs";
import { cardOf, hasCard, renderAddAccount } from "@/test/helpers/add-account";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  vaultCreate: vi.fn(),
  vaultDelete: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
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
      description: "Hosted multi-model router billed through Player One (Claude, GPT, Gemini, Grok)",
      keyPlaceholder: "Player One Provider client key",
      keyHelp: {
        url: "https://providers.1p.dev/v0/resource/plugins/cpa-key-billing/ui#account",
        linkText: "Open your Player One Provider account",
        hint: "— paste your client key here. Plan limits apply per key.",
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
  it("parses both cards into genericProviderDefs without dropping cliproxy's baseUrlField", () => {
    const parsed = parseConnectableProviders({ providers: ROWS });
    const defs = genericProviderDefs(parsed);
    const cliproxy = defs.find((d) => d.id === "cliproxy");
    const p1 = defs.find((d) => d.id === "player-one-provider");
    expect(cliproxy).toMatchObject({
      id: "cliproxy",
      name: "CLIProxyAPI",
      auth: "api-key",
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
  });

  it("shows CLIProxyAPI and Player One Provider in Add an account and submits cliproxy with address, key, and discovery:true", async () => {
    renderAddAccount();
    await screen.findByRole("dialog", { name: "Add an account" });
    await waitFor(() => {
      expect(hasCard("cliproxy")).toBe(true);
      expect(hasCard("player-one-provider")).toBe(true);
    });

    const cliproxyCard = cardOf("cliproxy")!;
    expect(cliproxyCard).toHaveTextContent("CLIProxyAPI");
    expect(cliproxyCard).toHaveTextContent("Address and key");
    // Self-hosted router must not claim a fixed Pay per use chip.
    expect(cliproxyCard.querySelector("[data-billing]")).toBeNull();

    const p1Card = cardOf("player-one-provider")!;
    expect(p1Card).toHaveTextContent("Player One");
    expect(p1Card).toHaveTextContent("API key");
    expect(p1Card.querySelector("img")?.getAttribute("src")).toBe("/icon-192.png");

    // Open CLIProxyAPI connect step.
    fireEvent.click(cliproxyCard);
    const addressInput = await screen.findByLabelText("Router address");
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
    // Host changed -> re-confirm data terms for the new host.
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
});
