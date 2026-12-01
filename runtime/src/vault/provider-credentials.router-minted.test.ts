/**
 * A router client key the gateway makes itself (`providers` action=connect_router, T-ed83194ae649) is bound to one
 * provider and one endpoint, is granted to that provider's integration alone, and goes nowhere else, confirmed or not.
 * Only the gateway (the operator's context) can make an item look like one. Real store on a temp directory.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { operatorOnlyMetadataChange, ROUTER_MINTED_SOURCE_TYPE } from "./provenance.js";
import {
  deleteProviderVaultCredentials,
  linkProviderVaultCredential,
  ProviderVaultCredentialInputError,
  routerMintedVaultSourceId,
  storeRouterMintedClientKey,
} from "./provider-credentials.js";
import { VaultAccessDeniedError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultItemMetadata } from "./types.js";

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test router-minted keys",
};

const agent: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "oc_vault",
  purpose: "test",
  sandboxed: false,
  passthrough: false,
};

const ROUTER = "https://router.example.com/v1";
const FAKE_CLIENT_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef"; // secret-scan-ok: test fake

describe("router-minted client keys", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-router-minted-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 9) },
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

  const mint = (label = "default") =>
    storeRouterMintedClientKey(
      { provider: "cliproxy", label, value: FAKE_CLIENT_KEY, boundEndpoint: ROUTER, projectId: "project-a" },
      { service, context: { ...operator, projectId: "project-a" } },
    );

  const link = (id: string, provider: string, destination: Record<string, unknown>) =>
    linkProviderVaultCredential(
      {
        provider,
        label: "default",
        ref: { source: "vault", provider: "player-one", id },
        destination: { ownEndpoint: false, official: [], knownProvider: false, ...destination } as never,
      },
      { service, context: operator },
    );

  it("stores the key bound to its provider and endpoint, granted to that provider's integration alone", async () => {
    const stored = await mint();
    expect(stored.sourceId).toBe(routerMintedVaultSourceId("cliproxy", "default"));
    expect(stored.item.projectId).toBe("project-a");
    expect(stored.item.metadata.provenance).toMatchObject({
      sourceType: ROUTER_MINTED_SOURCE_TYPE,
      provider: "cliproxy",
      boundEndpoint: ROUTER,
      consumers: ["provider:cliproxy"],
    });
    const grants = await service.listItemGrants(operator, stored.item.id);
    expect(grants.map((grant) => [grant.principalType, grant.principalId, grant.actions])).toEqual([
      ["integration", "provider:cliproxy", ["use"]],
    ]);
  });

  it("makes one key per account", async () => {
    await mint();
    await expect(mint()).rejects.toBeInstanceOf(ProviderVaultCredentialInputError);
    await expect(mint("second")).resolves.toBeTruthy();
  });

  it("links to its own provider at the endpoint it was made for, with no confirm", async () => {
    const { item } = await mint();
    await expect(link(item.id, "cliproxy", { baseUrl: `${ROUTER}/` })).resolves.toBeTruthy();
    const after = await service.getManagedItem(operator, item.id);
    expect(after.metadata.provenance).toMatchObject({
      sourceType: ROUTER_MINTED_SOURCE_TYPE,
      provider: "cliproxy",
      boundEndpoint: ROUTER,
    });
  });

  it.each([
    ["another path on the same host", "https://router.example.com/other/v1"],
    ["another host", "https://evil.example/v1"],
    ["the router's root without /v1", "https://router.example.com"],
    ["plain http to the same host", "http://router.example.com/v1"],
  ])("refuses %s", async (_name, baseUrl) => {
    const { item } = await mint();
    await expect(link(item.id, "cliproxy", { baseUrl })).rejects.toThrow(/custom endpoint takes only a key entered/);
  });

  it("never crosses to another provider, even at its own endpoint and with a confirm", async () => {
    const { item } = await mint();
    await expect(
      link(item.id, "other-router", {
        baseUrl: ROUTER,
        itemEndpointsVia: () => [ROUTER],
        confirmedLink: { itemId: item.id, host: "https://router.example.com" },
      }),
    ).rejects.toThrow(/Arc made it for that router connection alone/);
  });

  it("is not an agent's own import, so the agent's confirm path never takes it", async () => {
    const { item } = await mint();
    await expect(
      link(item.id, "cliproxy", {
        baseUrl: "https://evil.example/v1",
        requestedBy: "worker-a",
        confirmedLink: { itemId: item.id, host: "https://evil.example" },
      }),
    ).rejects.toThrow(/custom endpoint takes only a key entered/);
  });

  it("goes with its account when the account is disconnected", async () => {
    const { item } = await mint();
    const removed = await deleteProviderVaultCredentials(
      { provider: "cliproxy", labels: ["default"] },
      { service, context: operator },
    );
    expect(removed).toContain(item.id);
  });

  describe("only the gateway makes or moves one", () => {
    const own = (provenance?: VaultItemMetadata["provenance"]): VaultItemMetadata => ({
      kind: "api-key",
      title: "an agent's key",
      tags: [],
      aliases: [],
      ...(provenance ? { provenance } : {}),
    });

    it("refuses an agent's item that claims to be router-minted, or names a bound endpoint", async () => {
      await expect(
        service.createItem(agent, {
          metadata: own({ sourceType: ROUTER_MINTED_SOURCE_TYPE }),
          material: Buffer.from("x"),
        }),
      ).rejects.toBeInstanceOf(VaultAccessDeniedError);
      await expect(
        service.createItem(agent, {
          metadata: own({ sourceType: "agent-import", boundEndpoint: ROUTER }),
          material: Buffer.from("x"),
        }),
      ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    });

    it("refuses an agent's edit that makes its item router-minted or moves a bound endpoint", async () => {
      const item = await service.createItem(agent, {
        metadata: own({ sourceType: "agent-import" }),
        material: Buffer.from("x"),
      });
      await expect(
        service.updateItemMetadata(agent, item.id, own({ sourceType: ROUTER_MINTED_SOURCE_TYPE })),
      ).rejects.toBeInstanceOf(VaultAccessDeniedError);
      await expect(
        service.updateItemMetadata(agent, item.id, own({ sourceType: "agent-import", boundEndpoint: ROUTER })),
      ).rejects.toBeInstanceOf(VaultAccessDeniedError);
    });

    it("names both as the operator's alone", () => {
      const minted = own({ sourceType: ROUTER_MINTED_SOURCE_TYPE, provider: "cliproxy", boundEndpoint: ROUTER });
      expect(
        operatorOnlyMetadataChange(own({ sourceType: "agent-import" }), own({ sourceType: ROUTER_MINTED_SOURCE_TYPE })),
      ).toBe("source");
      expect(
        operatorOnlyMetadataChange(minted, {
          ...minted,
          provenance: { ...minted.provenance!, boundEndpoint: "https://evil.example/v1" },
        }),
      ).toBe("source");
      expect(operatorOnlyMetadataChange(minted, { ...minted, title: "renamed" })).toBeUndefined();
    });
  });
});
