/**
 * Which keys the bound-credential guard knows as a router's (T-1206): a key the Vault made for a router, bound to its
 * `boundEndpoint` as it is handed out, and every router key a runtime store resolved, bound to its connection's address.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { findBoundCredentialViolation, resetBoundCredentialsForTests } from "../../infra/net/bound-credential-guard.js";
import { StaticVaultKeyProvider } from "../../vault/key-provider.js";
import { storeRouterMintedClientKey } from "../../vault/provider-credentials.js";
import { VaultService } from "../../vault/service.js";
import { VaultStore } from "../../vault/store.js";
import type { VaultAuthorizationContext } from "../../vault/types.js";
import type { AuthProfileStore } from "../auth-profiles/types.js";
import {
  bindRouterCredentialOfProfile,
  bindRouterCredentialsOfStore,
  routerConnectionOf,
} from "./router-credential-binding.js";

const providerRows = vi.hoisted(() => new Map<string, { baseUrl?: string }>());
vi.mock("./store.js", () => ({
  getProvider: (id: string) => providerRows.get(id),
}));

const ROUTER = "http://127.0.0.1:8317/v1";
const ROUTER_KEY = "router-client-key-fixture-0001"; // secret-scan-ok: test fixture, not a credential
const DIRECT_KEY = "direct-provider-key-fixture-0002"; // secret-scan-ok: test fixture, not a credential
const ANTHROPIC = "https://api.anthropic.com/v1/messages";

function routerStore(): AuthProfileStore {
  return {
    version: 1,
    profiles: {
      "cliproxy:default": { type: "api_key", provider: "cliproxy", key: ROUTER_KEY },
      "anthropic:via:cliproxy:a5": {
        type: "api_key",
        provider: "anthropic",
        key: ROUTER_KEY,
        via: {
          adapter: "cliproxy",
          connectionProfileId: "cliproxy:default",
          prefix: "a5",
          ref: "a5",
          label: "cliproxy",
        },
        servedKinds: ["chat"],
        servedModels: [],
      },
      "anthropic:default": { type: "api_key", provider: "anthropic", key: DIRECT_KEY },
    },
  } as unknown as AuthProfileStore;
}

beforeEach(() => {
  providerRows.clear();
  providerRows.set("cliproxy", { baseUrl: ROUTER });
});

afterEach(() => {
  resetBoundCredentialsForTests();
});

describe("router keys in a runtime store", () => {
  it("binds a router account's key and its connection's to the connection's address", () => {
    bindRouterCredentialsOfStore(routerStore());
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": ROUTER_KEY })).toMatchObject({
      host: "https://api.anthropic.com",
    });
    expect(findBoundCredentialViolation(`${ROUTER}/messages`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": DIRECT_KEY })).toBe(undefined);
  });

  it("follows the connection's address when it moves", () => {
    bindRouterCredentialsOfStore(routerStore());
    providerRows.set("cliproxy", { baseUrl: "http://10.0.0.5:8317/v1" });
    expect(findBoundCredentialViolation("http://10.0.0.5:8317/v1/messages", { "x-api-key": ROUTER_KEY })).toBe(
      undefined,
    );
    expect(findBoundCredentialViolation(`${ROUTER}/messages`, { "x-api-key": ROUTER_KEY })).toBeDefined();
  });

  it("binds a key resolved for a router account or its connection, and no other", () => {
    const store = routerStore();
    expect(routerConnectionOf(store, "anthropic:via:cliproxy:a5")).toBe("cliproxy:default");
    expect(routerConnectionOf(store, "cliproxy:default")).toBe("cliproxy:default");
    expect(routerConnectionOf(store, "anthropic:default")).toBe(undefined);
    bindRouterCredentialOfProfile({ store, profileId: "anthropic:default", value: DIRECT_KEY });
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": DIRECT_KEY })).toBe(undefined);
    bindRouterCredentialOfProfile({ store, profileId: "cliproxy:default", value: ROUTER_KEY });
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": ROUTER_KEY })).toMatchObject({
      label: "cliproxy:default",
    });
  });
});

describe("a key two router connections share", () => {
  it("may go to either connection's address, and nowhere else", () => {
    providerRows.set("cliproxy-remote", { baseUrl: "http://10.0.0.9:8317/v1" });
    const store = routerStore();
    store.profiles["cliproxy-remote:default"] = { type: "api_key", provider: "cliproxy-remote", key: ROUTER_KEY };
    store.profiles["anthropic:via:cliproxy-remote:a1"] = {
      type: "api_key",
      provider: "anthropic",
      key: ROUTER_KEY,
      via: {
        adapter: "cliproxy",
        connectionProfileId: "cliproxy-remote:default",
        prefix: "a1",
        ref: "a1",
        label: "cliproxy",
      },
      servedKinds: ["chat"],
      servedModels: [],
    } as unknown as AuthProfileStore["profiles"][string];
    bindRouterCredentialsOfStore(store);
    bindRouterCredentialsOfStore(store);
    expect(findBoundCredentialViolation(`${ROUTER}/messages`, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    expect(findBoundCredentialViolation("http://10.0.0.9:8317/v1/messages", { "x-api-key": ROUTER_KEY })).toBe(
      undefined,
    );
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": ROUTER_KEY })).toBeDefined();
  });
});

describe("a key the Vault made for a router", () => {
  const operator: VaultAuthorizationContext = {
    principalType: "operator",
    principalId: "test-operator",
    operator: true,
    consumer: "test",
    purpose: "test router-minted keys",
    projectId: "project-a",
  };
  const integration: VaultAuthorizationContext = {
    principalType: "integration",
    principalId: "provider:cliproxy",
    projectId: "project-a",
    consumer: "provider:cliproxy",
    purpose: "provider credential use",
  };
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-bound-credential-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 7) },
        protection: "memory",
      }),
    });
    service = new VaultService({ store });
    await service.initialize();
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("is bound to its boundEndpoint when it is handed out, and a connection's word does not widen it", async () => {
    const stored = await storeRouterMintedClientKey(
      { provider: "cliproxy", label: "default", value: ROUTER_KEY, boundEndpoint: ROUTER, projectId: "project-a" },
      { service, context: operator },
    );
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": ROUTER_KEY })).toBe(undefined);
    const value = await service.resolveForIntegration(integration, stored.item.id);
    expect(value.toString("utf8")).toBe(ROUTER_KEY);
    expect(findBoundCredentialViolation(ANTHROPIC, { "x-api-key": ROUTER_KEY })).toMatchObject({
      label: `Vault item ${stored.item.id}`,
    });
    expect(findBoundCredentialViolation(`${ROUTER}/messages`, { "x-api-key": ROUTER_KEY })).toBe(undefined);

    providerRows.set("cliproxy", { baseUrl: "https://elsewhere.example.com/v1" });
    bindRouterCredentialsOfStore(routerStore());
    expect(
      findBoundCredentialViolation("https://elsewhere.example.com/v1/messages", { "x-api-key": ROUTER_KEY }),
    ).toMatchObject({ label: "anthropic:via:cliproxy:a5" });
  });
});
