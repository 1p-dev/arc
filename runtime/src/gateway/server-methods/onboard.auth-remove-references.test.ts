// onboard.auth.remove of a provider's last account disconnects it, so it checks what still names the provider first
// (T-763d03a052cd): with anything left it removes nothing and answers the list; one of several accounts, or an
// acknowledged list, is removed as before.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import {
  closeProvidersStore,
  getProvider,
  setProvidersDbPathForTests,
  upsertProvider,
} from "../../agents/providers/store.js";
import { DEFAULT_ACCOUNT_POOL_ID, writeAccountPool } from "../../agents/routing/pools-store.js";
import { closeRoutingStore, setRoutingDbPathForTests } from "../../agents/routing/store.js";
import { ADMIN_SCOPE } from "../method-scopes.js";
import { GATEWAY_CLIENT_IDS } from "../protocol/client-info.js";
import type { GatewayClient } from "./types.js";

const remove = vi.hoisted(() => ({
  handleOnboardAuthRemove: vi.fn(async () => ({ ok: true as const })),
  readProviderConfigEntries: vi.fn(async () => ({
    entries: [] as string[],
    modelsProviderKeys: [] as string[],
    authProfileKeys: [] as string[],
    authOrderKeys: [] as string[],
  })),
  removeProviderConfigEntries: vi.fn(async () => ({
    removedEntries: [] as string[],
    skippedEntries: [] as string[],
    removedModelsProvider: false,
    failed: false,
  })),
}));
const refs = vi.hoisted(() => ({
  lastAccountProvider: vi.fn((_profileId: string): string | undefined => undefined),
  disconnectGate: vi.fn(async (_from: string, _ack: unknown): Promise<unknown> => ({ go: true })),
  leavesNoAccount: vi.fn((_going: Iterable<string>) => false),
  accountDependentsGate: vi.fn(async (_ids: readonly string[], _ack: unknown): Promise<unknown> => ({ go: true })),
}));
const authStoreMock = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  loadError: undefined as { path: string; code: string; message: string } | undefined,
  deleteProviderError: undefined as Error | undefined,
}));

vi.mock("../../agents/auth-profiles/auth-remove.js", () => remove);
vi.mock("./disconnect-references.js", () => refs);
vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/auth-profiles/store.js")>();
  return {
    ...actual,
    loadAuthProfileStore: vi.fn(() => authStoreMock.store),
    getAuthStoreLoadError: vi.fn(() => authStoreMock.loadError),
  };
});
vi.mock("../../agents/providers/store.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agents/providers/store.js")>();
  return {
    ...actual,
    deleteProvider: vi.fn((id: string) => {
      if (authStoreMock.deleteProviderError) {
        throw authStoreMock.deleteProviderError;
      }
      return actual.deleteProvider(id);
    }),
  };
});

const { onboardHandlers } = await import("./onboard.js");

function makeOperatorClient(): GatewayClient {
  return {
    connect: {
      role: "operator",
      scopes: [ADMIN_SCOPE],
      client: { id: GATEWAY_CLIENT_IDS.WEBCHAT_UI, displayName: "Arc Web UI" },
    },
  } as unknown as GatewayClient;
}

async function removeAccount(params: Record<string, unknown>, client: GatewayClient | null = makeOperatorClient()) {
  const respond = vi.fn();
  const broadcast = vi.fn();
  const warn = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn }, broadcast } as never,
    client,
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return {
    call: respond.mock.calls[0] as [boolean, unknown?, unknown?],
    broadcast,
    warn,
  };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "onboard-auth-remove-"));
  closeRoutingStore();
  setProvidersDbPathForTests(path.join(tmpDir, "providers.db"));
  setRoutingDbPathForTests(path.join(tmpDir, "routing.db"));
  remove.handleOnboardAuthRemove.mockReset().mockResolvedValue({ ok: true as const });
  remove.readProviderConfigEntries.mockClear();
  remove.removeProviderConfigEntries.mockClear();
  refs.lastAccountProvider.mockReset().mockReturnValue(undefined);
  refs.disconnectGate.mockReset().mockResolvedValue({ go: true });
  refs.accountDependentsGate.mockReset().mockResolvedValue({ go: true });
  authStoreMock.store = { version: 1, profiles: {} };
  authStoreMock.loadError = undefined;
  authStoreMock.deleteProviderError = undefined;
});

afterEach(() => {
  closeProvidersStore();
  closeRoutingStore();
  setProvidersDbPathForTests(null);
  setRoutingDbPathForTests(null);
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("onboard.auth.remove and the disconnect check", () => {
  it("removes nothing while the account check answers, and passes the answer's acknowledgement on", async () => {
    const payload = { error: "account_dependents_left", refuses: true, message: "m", check: {} };
    refs.accountDependentsGate.mockResolvedValue({ go: false, payload });
    const {
      call: [ok, answered],
    } = await removeAccount({ profileId: "anthropic:a", acknowledgeDependents: "fp" });
    expect(ok).toBe(false);
    expect(answered).toEqual(payload);
    expect(refs.accountDependentsGate).toHaveBeenCalledWith(["anthropic:a"], "fp");
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
  });

  it("checks a router account together with the synced accounts that go with it", async () => {
    authStoreMock.store = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" }, // secret-scan-ok -- inert test fixture
        "anthropic:via:cliproxy:a2": {
          type: "api_key",
          provider: "anthropic",
          keyRef: { source: "vault", provider: "player-one", id: "item" },
          via: { adapter: "cliproxy", connectionProfileId: "cliproxy:default", prefix: "a2", ref: "r", label: "A2" },
        },
      },
    } as unknown as AuthProfileStore;
    await removeAccount({ profileId: "cliproxy:default" });
    expect(refs.accountDependentsGate).toHaveBeenCalledWith(
      ["cliproxy:default", "anthropic:via:cliproxy:a2"],
      undefined,
    );
  });

  it("checks what depends on one of several accounts, and not the provider", async () => {
    const {
      call: [ok],
    } = await removeAccount({ profileId: "anthropic:a" });
    expect(ok).toBe(true);
    expect(refs.accountDependentsGate).toHaveBeenCalledWith(["anthropic:a"], undefined);
    expect(refs.disconnectGate).not.toHaveBeenCalled();
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });

  it("removes nothing from a provider's last account while things still name it, and answers the list", async () => {
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    const payload = { error: "references_left", message: "2 chats still name cliproxy.", check: { fingerprint: "fp" } };
    refs.disconnectGate.mockResolvedValueOnce({ go: false, payload });
    const {
      call: [ok, body],
    } = await removeAccount({ profileId: "cliproxy:default" });
    expect(refs.disconnectGate).toHaveBeenCalledWith("cliproxy", undefined, { noAccountLeft: false });
    expect(ok).toBe(false);
    expect(body).toEqual(payload);
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
  });

  it("removes it once the list is acknowledged", async () => {
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    const {
      call: [ok],
    } = await removeAccount({ profileId: "cliproxy:default", acknowledgeReferences: "fp" });
    expect(refs.disconnectGate).toHaveBeenCalledWith("cliproxy", "fp", { noAccountLeft: false });
    expect(ok).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });

  it("refuses a non-owner caller outright on onboard.auth.remove without touching the account or router row (T-1208)", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://providers.1p.dev/v1",
        enabled: true,
        discovery: true,
        meta: { routerPanel: { managementKeyVaultItemId: "vault-mgmt-1" } },
      },
      "operator",
    );
    refs.lastAccountProvider.mockReturnValue("cliproxy");

    // Non-owner is refused outright (neither account nor linked router row is removed).
    const nonOp = await removeAccount({ profileId: "cliproxy:default", acknowledgeReferences: "fp" }, null);
    expect(nonOp.call[0]).toBe(false);
    expect(nonOp.call[2]).toMatchObject({ details: { code: "owner_only" } });
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
    expect(nonOp.broadcast).not.toHaveBeenCalled();
    expect(getProvider("cliproxy")).toBeDefined();

    // Authoritative operator removing the router's last account removes the account and deletes the providers.db row.
    const op = await removeAccount(
      { profileId: "cliproxy:default", acknowledgeReferences: "fp" },
      makeOperatorClient(),
    );
    expect(op.call[0]).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
    expect(op.broadcast).toHaveBeenCalledTimes(1);
    expect(getProvider("cliproxy")).toBeUndefined();
  });

  it("keeps the router row if another account connects while remove is in flight (P3-2)", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://providers.1p.dev/v1",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    remove.handleOnboardAuthRemove.mockImplementationOnce(async () => {
      // Simulate a concurrent connect writing a new account during the await.
      authStoreMock.store = {
        version: 1,
        profiles: {
          "cliproxy:fresh": { type: "api_key", provider: "cliproxy", key: "k" },
        },
      };
      return { ok: true as const };
    });

    const res = await removeAccount({ profileId: "cliproxy:default" }, makeOperatorClient());
    expect(res.call[0]).toBe(true);
    expect(res.broadcast).toHaveBeenCalledTimes(1);
    expect(getProvider("cliproxy")).toBeDefined();
    expect(remove.removeProviderConfigEntries).not.toHaveBeenCalled();
  });

  it("still broadcasts and answers ok if router row cleanup throws after the account is removed (P3-3)", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://providers.1p.dev/v1",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    authStoreMock.deleteProviderError = new Error("providers.db locked");

    const res = await removeAccount({ profileId: "cliproxy:default" }, makeOperatorClient());
    expect(res.call[0]).toBe(true);
    expect(res.broadcast).toHaveBeenCalledTimes(1);
    expect(res.warn).toHaveBeenCalledWith(expect.stringContaining("providers.db locked"));
  });

  it("keeps the router's provider row when another account remains on the router", async () => {
    upsertProvider(
      {
        id: "cliproxy",
        type: "cliproxy",
        baseUrl: "https://providers.1p.dev/v1",
        enabled: true,
        discovery: true,
      },
      "operator",
    );
    refs.lastAccountProvider.mockReturnValue(undefined);
    const {
      call: [ok],
    } = await removeAccount({ profileId: "cliproxy:work" }, makeOperatorClient());
    expect(ok).toBe(true);
    expect(getProvider("cliproxy")).toBeDefined();
  });

  it("refuses disconnecting a pooled account without matching confirmPoolIds, and allows unpooled accounts", async () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });

    // Unpooled account needs no confirm.
    const unpooled = await removeAccount({ profileId: "openai:unpooled" });
    expect(unpooled.call[0]).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);

    // Pooled account without confirmPoolIds is refused.
    const noConfirm = await removeAccount({ profileId: "anthropic:a" });
    expect(noConfirm.call[0]).toBe(false);
    expect(noConfirm.call[2]).toMatchObject({
      code: "pool_disconnect_confirm",
      details: {
        pools: [
          { id: DEFAULT_ACCOUNT_POOL_ID, name: "Default Pool" },
          { id: "g1", name: "G1" },
        ],
      },
    });
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);

    // Stale confirmPoolIds (missing G1) is refused.
    const staleConfirm = await removeAccount({ profileId: "anthropic:a", confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID] });
    expect(staleConfirm.call[0]).toBe(false);
    expect(staleConfirm.call[2]).toMatchObject({ code: "pool_disconnect_confirm" });
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);

    // Exact matching set (any order) succeeds.
    const confirmed = await removeAccount({
      profileId: "anthropic:a",
      confirmPoolIds: ["g1", DEFAULT_ACCOUNT_POOL_ID],
    });
    expect(confirmed.call[0]).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(2);
  });

  it("refuses disconnecting a router connection whose derived copy sits in G1 until G1 is confirmed (P2-2)", async () => {
    authStoreMock.store = {
      version: 1,
      profiles: {
        "cliproxy:default": { type: "api_key", provider: "cliproxy", key: "k" },
        "anthropic:via:cliproxy:a1": {
          type: "api_key",
          provider: "anthropic",
          key: "k",
          accountKind: "subscription",
          servedModels: ["claude-sonnet-4-6"],
          servedKinds: ["chat"],
          via: {
            adapter: "cliproxy",
            connectionProfileId: "cliproxy:default",
            prefix: "a1",
            ref: "ref-1",
            label: "CLIProxy",
          },
        },
      },
    };
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: [],
      strategy: { kind: "inherit" },
    });
    writeAccountPool({
      id: "g1",
      name: "G1",
      isDefault: false,
      accountOrder: ["anthropic:via:cliproxy:a1"],
      strategy: { kind: "inherit" },
    });

    const refused = await removeAccount({ profileId: "cliproxy:default" });
    expect(refused.call[0]).toBe(false);
    expect(refused.call[2]).toMatchObject({
      code: "pool_disconnect_confirm",
      details: { pools: [{ id: "g1", name: "G1" }] },
    });
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();

    const confirmed = await removeAccount({ profileId: "cliproxy:default", confirmPoolIds: ["g1"] });
    expect(confirmed.call[0]).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });

  it("reads live pools after disconnectGate so a concurrent pool edit during the scan is caught (P3-1)", async () => {
    writeAccountPool({
      id: DEFAULT_ACCOUNT_POOL_ID,
      name: "Default Pool",
      isDefault: true,
      accountOrder: ["anthropic:a"],
      strategy: { kind: "inherit" },
    });
    refs.lastAccountProvider.mockReturnValue("anthropic");
    refs.disconnectGate.mockImplementationOnce(async () => {
      writeAccountPool({
        id: "g1",
        name: "G1",
        isDefault: false,
        accountOrder: ["anthropic:a"],
        strategy: { kind: "inherit" },
      });
      return { go: true };
    });

    const stale = await removeAccount({
      profileId: "anthropic:a",
      acknowledgeReferences: "fp",
      confirmPoolIds: [DEFAULT_ACCOUNT_POOL_ID],
    });
    expect(stale.call[0]).toBe(false);
    expect(stale.call[2]).toMatchObject({
      code: "pool_disconnect_confirm",
      details: {
        pools: [
          { id: DEFAULT_ACCOUNT_POOL_ID, name: "Default Pool" },
          { id: "g1", name: "G1" },
        ],
      },
    });
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
  });
});
