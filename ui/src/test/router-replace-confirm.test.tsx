/** @vitest-environment jsdom */

import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardOf, renderAddAccount } from "@/test/helpers/add-account";
import { routerConnectedAccountName, shortRouterAddress } from "@/lib/routerReplaceConfirm";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  vaultCreate: vi.fn(),
  vaultDelete: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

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

const CLIPROXY_ROW = {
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
};

const EXISTING_PASTED = {
  provider: "cliproxy",
  existingProfileId: "cliproxy:default",
  existingBaseUrl: "http://127.0.0.1:8317",
  keyLabel: "Router key alpha",
  clientKeyKind: "pasted",
  isMintedKey: false,
  managementKeyLinked: false,
  syncedAccountCount: 2,
  poolNames: ["Default Pool", "Work"],
  chats: { total: 3, helpers: 1, named: [{ sessionKey: "agent:main:a", title: "Budget" }, { sessionKey: "agent:main:b" }] },
  fingerprint: "fp-existing-pasted",
};

const EXISTING_MINTED = {
  provider: "cliproxy",
  existingProfileId: "cliproxy:default",
  existingBaseUrl: "https://router.example.test",
  keyLabel: "Arc-managed key",
  clientKeyKind: "minted",
  isMintedKey: true,
  managementKeyLinked: true,
  syncedAccountCount: 3,
  poolNames: ["Default Pool"],
  fingerprint: "fp-existing-minted",
};

beforeEach(() => {
  window.localStorage.clear();
  mocks.request.mockReset();
  mocks.vaultCreate.mockReset();
  mocks.vaultDelete.mockReset();
  mocks.vaultCreate.mockResolvedValue({
    item: { ref: { source: "vault", provider: "player-one", id: "vault-captured-2" } },
  });
  mocks.vaultDelete.mockResolvedValue({ ok: true });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("CLIProxyAPI same-address rotation & different-address replace confirmation (T-1212)", () => {
  it("formats the connected line with the router address", () => {
    expect(shortRouterAddress("http://127.0.0.1:8317/v1")).toBe("http://127.0.0.1:8317");
    expect(routerConnectedAccountName("CLIProxyAPI", "http://127.0.0.1:8317/v1")).toBe(
      "CLIProxyAPI (http://127.0.0.1:8317)",
    );
    expect(routerConnectedAccountName("CLIProxyAPI", undefined)).toBe("CLIProxyAPI");
  });

  it("rotates in place with no replace confirm when saving a new key for the same router address (incl. /v1 variant)", async () => {
    const connectCalls: Array<Record<string, unknown>> = [];
    mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [CLIPROXY_ROW] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "providers.get") return { ok: true, payload: { replaceConfirm: EXISTING_PASTED } };
      if (method === "providers.connect") {
        connectCalls.push(params);
        return {
          ok: true,
          payload: {
            ok: true,
            rotated: true,
            profileId: "cliproxy:default",
            provider: "cliproxy",
            baseUrl: "http://127.0.0.1:8317/v1",
          },
        };
      }
      if (method === "models.flushCaches") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });

    const onClose = vi.fn();
    renderAddAccount(undefined, { onClose });

    const card = await waitFor(() => cardOf("cliproxy"));
    fireEvent.click(card);

    // Pre-fills existing address and shows same-address rotation notice (no replace confirm!).
    const addressInput = (await waitFor(() =>
      screen.getByPlaceholderText("https://router.example.com"),
    )) as HTMLInputElement;
    expect(addressInput.value).toBe("http://127.0.0.1:8317");
    expect(document.querySelector("[data-router-same-address-rotation]")).not.toBeNull();
    expect(screen.queryByText(/Replace existing CLIProxyAPI connection\?/i)).toBeNull();

    // Equivalent variant with `/v1/` still stays in same-address rotation mode.
    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:8317/v1/" } });
    expect(document.querySelector("[data-router-same-address-rotation]")).not.toBeNull();

    const keyInput = screen.getByPlaceholderText("CLIProxyAPI client key");
    fireEvent.change(keyInput, { target: { value: "cpa-fake-rotated-key" } }); // secret-scan-ok: test input
    const consentBox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!consentBox.checked) fireEvent.click(consentBox);

    const saveBtn = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(connectCalls).toHaveLength(1);
    });
    expect(connectCalls[0]).not.toHaveProperty("acknowledgeReplace");
    expect(screen.queryByText(/Replace existing CLIProxyAPI connection\?/i)).toBeNull();
    await waitFor(
      () => {
        expect(onClose).toHaveBeenCalled();
      },
      { timeout: 4000 },
    );
  });

  it("shows the replace confirm BEFORE capturing a key for a different router address, and Keep existing makes zero writes", async () => {
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [CLIPROXY_ROW] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "providers.get") return { ok: true, payload: { replaceConfirm: EXISTING_PASTED } };
      return { ok: true, payload: {} };
    });

    const onConnectStart = vi.fn();
    renderAddAccount(undefined, { onConnectStart });

    const card = await waitFor(() => cardOf("cliproxy"));
    fireEvent.click(card);

    const addressInput = await waitFor(() => screen.getByPlaceholderText("https://router.example.com"));
    const keyInput = screen.getByPlaceholderText("CLIProxyAPI client key");
    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:9417" } });
    fireEvent.change(keyInput, { target: { value: "cpa-fake-different-router-key" } }); // secret-scan-ok: test input
    const consentBox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!consentBox.checked) fireEvent.click(consentBox);

    const saveBtn = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByText(/Replace existing CLIProxyAPI connection\?/i)).toBeTruthy();
    });
    expect(screen.getByText(/127\.0\.0\.1:8317/)).toBeTruthy();
    expect(screen.getByText("Router key alpha")).toBeTruthy();
    expect(screen.getByText(/Default Pool, Work/)).toBeTruthy();
    expect(screen.getByText(/loses its places and billing settings/i)).toBeTruthy();
    expect(document.querySelector("[data-router-replace-chats]")).toHaveTextContent(
      "3 chats are set to this router's accounts now: “Budget”, “New Chat” and 1 started by another chat.",
    );
    expect(screen.getByText(/Change key/i)).toBeTruthy();
    // Captured NOTHING into Vault before confirm!
    expect(mocks.vaultCreate).not.toHaveBeenCalled();
    expect(onConnectStart).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Keep existing/i }));
    await waitFor(() => {
      expect(cardOf("cliproxy")).toBeTruthy();
    });
    expect(mocks.vaultCreate).not.toHaveBeenCalled();
    expect(onConnectStart).not.toHaveBeenCalled();
    expect(mocks.request.mock.calls.some(([m]) => m === "providers.connect")).toBe(false);
  });

  it("offers one-click Arc-managed rotation on same address and shows the minted rotation hint on different address", async () => {
    const rotateCalls: Array<Record<string, unknown>> = [];
    mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [CLIPROXY_ROW] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "providers.get") return { ok: true, payload: { replaceConfirm: EXISTING_MINTED } };
      if (method === "routers.panel.rotateClientKey") {
        rotateCalls.push(params);
        return {
          ok: true,
          payload: {
            ok: true,
            rotated: true,
            instanceId: "cliproxy",
            profileId: "cliproxy:default",
            oldKeyLine: "then removed the previous key from the router.",
            status: { instanceId: "cliproxy", supported: true, enabled: true, hasBaseUrl: true, routerOriginConfigured: false, managementKeyLinked: true, defaultPinnedSha256: [], ready: false },
          },
        };
      }
      return { ok: true, payload: {} };
    });

    renderAddAccount();
    const card = await waitFor(() => cardOf("cliproxy"));
    fireEvent.click(card);

    const rotateBtn = await waitFor(() => screen.getByRole("button", { name: /Rotate Arc-managed key/i }));
    expect(rotateBtn).toBeTruthy();

    // Switching to a different router hides the inline rotate button and shows the minted hint on confirm.
    const addressInput = screen.getByPlaceholderText("https://router.example.com");
    fireEvent.change(addressInput, { target: { value: "https://other.example.test" } });
    expect(screen.queryByRole("button", { name: /Rotate Arc-managed key/i })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText("CLIProxyAPI client key"), { target: { value: "cpa-other-key" } }); // secret-scan-ok
    const consentBox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!consentBox.checked) fireEvent.click(consentBox);
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    await waitFor(() => {
      expect(screen.getByText("Arc-managed key")).toBeTruthy();
    });
    expect(screen.getByText(/Rotate client key/i)).toBeTruthy();
    expect(screen.getByText(/rotate: true/)).toBeTruthy();
    expect(screen.getByText(/loses its places and billing settings/i)).toBeTruthy();
    expect(rotateCalls).toHaveLength(0);
  });

  it("replaces with acknowledgeReplace on Yes for a different router and names the router on the connected line", async () => {
    const connectCalls: Array<Record<string, unknown>> = [];
    mocks.request.mockImplementation(async (method: string, params: Record<string, unknown> = {}) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [CLIPROXY_ROW] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "providers.get") return { ok: true, payload: { replaceConfirm: EXISTING_PASTED } };
      if (method === "providers.connect") {
        connectCalls.push(params);
        return {
          ok: true,
          payload: {
            ok: true,
            profileId: "cliproxy:default",
            provider: "cliproxy",
            baseUrl: "http://127.0.0.1:9417/v1",
          },
        };
      }
      if (method === "providers.usedFor") {
        return {
          ok: true,
          payload: {
            profileId: "cliproxy:default",
            stepOpen: false,
            rows: [],
            keyUnchecked: true,
          },
        };
      }
      if (method === "models.flushCaches") return { ok: true, payload: { ok: true } };
      return { ok: true, payload: {} };
    });

    const onConnectStart = vi.fn();
    renderAddAccount(undefined, { onConnectStart });

    const card = await waitFor(() => cardOf("cliproxy"));
    fireEvent.click(card);

    const addressInput = await waitFor(() => screen.getByPlaceholderText("https://router.example.com"));
    const keyInput = screen.getByPlaceholderText("CLIProxyAPI client key");
    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:9417" } });
    fireEvent.change(keyInput, { target: { value: "cpa-fake-new-key-9999" } }); // secret-scan-ok: test input
    const consentBox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!consentBox.checked) fireEvent.click(consentBox);

    const saveBtn = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Replace connection/i })).toBeTruthy();
    });
    expect(mocks.vaultCreate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /Replace connection/i }));

    await waitFor(() => {
      expect(connectCalls).toHaveLength(1);
    });
    expect(connectCalls[0]).toMatchObject({
      acknowledgeReplace: "fp-existing-pasted",
    });

    await waitFor(
      () => {
        expect(screen.getByText(/CLIProxyAPI \(http:\/\/127\.0\.0\.1:9417\) is added/i)).toBeTruthy();
      },
      { timeout: 4000 },
    );
    expect(screen.getByText(/^Arc hasn't confirmed yet that this key works\./)).toBeInTheDocument();
  });

  it("discards a captured Vault item and shows the confirm if a connection appeared mid-flow", async () => {
    let connectAttempt = 0;
    mocks.request.mockImplementation(async (method: string) => {
      if (method === "providers.available") return { ok: true, payload: { providers: [CLIPROXY_ROW] } };
      if (method === "onboard.status") return { ok: true, payload: { providers: [] } };
      if (method === "providers.get") return { ok: true, payload: {} };
      if (method === "providers.connect") {
        connectAttempt += 1;
        return {
          ok: false,
          error: {
            message: "Replace existing CLIProxyAPI connection?",
            details: {
              safeToDiscardCredentialRef: true,
              routerReplaceConfirm: EXISTING_PASTED,
            },
          },
        };
      }
      return { ok: true, payload: {} };
    });

    renderAddAccount();
    const card = await waitFor(() => cardOf("cliproxy"));
    fireEvent.click(card);

    const addressInput = await waitFor(() => screen.getByPlaceholderText("https://router.example.com"));
    const keyInput = screen.getByPlaceholderText("CLIProxyAPI client key");
    fireEvent.change(addressInput, { target: { value: "http://127.0.0.1:9417" } });
    fireEvent.change(keyInput, { target: { value: "cpa-fake-raced-key" } }); // secret-scan-ok: test input
    const consentBox = screen.getByRole("checkbox") as HTMLInputElement;
    if (!consentBox.checked) fireEvent.click(consentBox);

    const saveBtn = screen.getByRole("button", { name: "Save provider" });
    await waitFor(() => expect(saveBtn).not.toBeDisabled());
    fireEvent.click(saveBtn);

    await waitFor(() => {
      expect(connectAttempt).toBe(1);
      expect(screen.getByText(/Replace existing CLIProxyAPI connection\?/i)).toBeTruthy();
    });
    expect(mocks.vaultDelete).toHaveBeenCalledWith({
      source: "vault",
      provider: "player-one",
      id: "vault-captured-2",
    });
  });
});
