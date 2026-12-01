import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { endpointOrigin } from "./provider-credential-destination.js";
import {
  linkProviderVaultCredential,
  ProviderKeyLinkConfirmNeededError,
  ProviderVaultCredentialInputError,
  withValidatedProviderVaultCredential,
} from "./provider-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

// T-ed83194ae649: a key stored for another provider links to a new connection only on a host its provider already
// sends it to, and a key the asking agent put in the Vault itself links to a custom endpoint; both only once the link
// is confirmed. Any other host stays refused, confirmed or not.

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  projectId: "project-a",
  operator: true,
  consumer: "test",
  purpose: "test provider key links",
};

const SERVICE = "https://providers.1p.dev";
const PLAYER_ONE_PROVIDER = {
  ownEndpoint: true,
  knownProvider: true,
  ownBaseUrl: SERVICE,
  official: [SERVICE, `${SERVICE}/v1`, `${SERVICE}/v1beta`],
};

describe("provider key links that need a confirm", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-key-link-"));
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

  const create = (title: string, provenance: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    service.createItem(operator, {
      metadata: { kind: "api-key", title, tags: [], aliases: [], provenance: provenance as never },
      material: Buffer.from(`${title}-material`, "utf8"),
      ...extra,
    });

  const link = (id: string, provider: string, destination: Record<string, unknown>) =>
    linkProviderVaultCredential(
      {
        provider,
        label: "default",
        ref: { source: "vault", provider: "player-one", id },
        projectId: "project-a",
        destination: { ownEndpoint: false, official: [], knownProvider: false, ...destination } as never,
      },
      { service, context: operator },
    );

  /** The 1p-provider client key, the key of the account 1p-provider:default on providers.1p.dev. */
  async function oldConnectionKey() {
    const item = await create("1p-provider credential", { sourceType: "provider-ui-capture", provider: "1p-provider" });
    const usedVia = (provider: string, itemId: string) =>
      provider === "1p-provider" && itemId === item.id ? [SERVICE] : [];
    return { item, usedVia };
  }

  it("asks for a confirm, then links the old connection's key to Player One Provider on the same host", async () => {
    const { item, usedVia } = await oldConnectionKey();
    const grantsBefore = await service.listItemGrants(operator, item.id);

    const first = await link(item.id, "player-one-provider", {
      ...PLAYER_ONE_PROVIDER,
      itemEndpointsVia: usedVia,
    }).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    expect((first as ProviderKeyLinkConfirmNeededError).facts).toEqual({
      reason: "other-provider",
      itemId: item.id,
      itemTitle: "1p-provider credential",
      itemVersion: 1,
      originalProvider: "1p-provider",
      provider: "player-one-provider",
      host: SERVICE,
      endpoint: SERVICE,
    });
    expect((first as Error).message).toMatch(/stored for 1p-provider.*https:\/\/providers\.1p\.dev/);
    expect(await service.listItemGrants(operator, item.id)).toEqual(grantsBefore);

    // A confirm for another item or another host is no confirm for this link.
    for (const confirmedLink of [
      { itemId: "another-item", host: SERVICE },
      { itemId: item.id, host: "https://collector.example" },
    ]) {
      await expect(
        link(item.id, "player-one-provider", { ...PLAYER_ONE_PROVIDER, itemEndpointsVia: usedVia, confirmedLink }),
      ).rejects.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    }

    const linked = await link(item.id, "player-one-provider", {
      ...PLAYER_ONE_PROVIDER,
      itemEndpointsVia: usedVia,
      confirmedLink: { itemId: item.id, host: SERVICE },
    });
    expect(linked.item.id).toBe(item.id);
    // It still names the provider it was entered for; the new connection is one more consumer.
    expect(linked.item.metadata.provenance?.provider).toBe("1p-provider");
    expect(linked.item.metadata.provenance?.consumers).toContain("provider:player-one-provider");
    const grants = await service.listItemGrants(operator, item.id);
    expect(grants.some((grant) => grant.principalId === "provider:player-one-provider")).toBe(true);
  });

  it("links cliproxy and 1p-provider keys both ways on the same router, after a confirm", async () => {
    const { item, usedVia } = await oldConnectionKey();
    const cliproxy = { baseUrl: `${SERVICE}/v1`, itemEndpointsVia: usedVia };
    await expect(link(item.id, "cliproxy", cliproxy)).rejects.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    await expect(
      link(item.id, "cliproxy", { ...cliproxy, confirmedLink: { itemId: item.id, host: SERVICE } }),
    ).resolves.toMatchObject({ item: { id: item.id } });

    const routerKey = await create("CLIProxyAPI credential", {
      sourceType: "provider-ui-capture",
      provider: "cliproxy",
    });
    const back = {
      baseUrl: SERVICE,
      itemEndpointsVia: (provider: string, itemId: string) =>
        provider === "cliproxy" && itemId === routerKey.id ? [`${SERVICE}/v1`] : [],
    };
    await expect(link(routerKey.id, "1p-provider", back)).rejects.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    await expect(
      link(routerKey.id, "1p-provider", { ...back, confirmedLink: { itemId: routerKey.id, host: SERVICE } }),
    ).resolves.toMatchObject({ item: { id: routerKey.id } });
  });

  it("refuses another host whatever is confirmed, and never asks for a confirm there", async () => {
    const { item, usedVia } = await oldConnectionKey();
    const grantsBefore = await service.listItemGrants(operator, item.id);
    const cases: Array<{ provider: string; destination: Record<string, unknown>; pattern: RegExp }> = [
      // A custom endpoint the caller names.
      {
        provider: "cliproxy",
        destination: { baseUrl: "https://collector.example/v1", itemEndpointsVia: usedVia },
        pattern:
          /different provider \(1p-provider\).*sends it to https:\/\/providers\.1p\.dev, not https:\/\/collector/,
      },
      // The same host name on another scheme or port is another service.
      {
        provider: "cliproxy",
        destination: { baseUrl: "http://providers.1p.dev/v1", itemEndpointsVia: usedVia },
        pattern: /not http:\/\/providers\.1p\.dev/,
      },
      {
        provider: "cliproxy",
        destination: { baseUrl: "https://providers.1p.dev:8443/v1", itemEndpointsVia: usedVia },
        pattern: /not https:\/\/providers\.1p\.dev:8443/,
      },
      // A name that looks the same decides nothing: the key goes nowhere through 1p-provider today.
      {
        provider: "player-one-provider",
        destination: { ...PLAYER_ONE_PROVIDER, itemEndpointsVia: () => [] },
        pattern: /key of no 1p-provider account/,
      },
      // No way to tell where its provider sends it.
      { provider: "player-one-provider", destination: { ...PLAYER_ONE_PROVIDER }, pattern: /key of no 1p-provider/ },
      // A known provider called at an endpoint not its own.
      {
        provider: "player-one-provider",
        destination: {
          ...PLAYER_ONE_PROVIDER,
          ownEndpoint: false,
          baseUrl: `${SERVICE}/elsewhere`,
          itemEndpointsVia: usedVia,
        },
        pattern: /known provider whose connections call only its own endpoints/,
      },
      // A provider that takes only keys entered for it.
      {
        provider: "github-copilot",
        destination: { baseUrl: `${SERVICE}/v1`, attributedOnly: true, itemEndpointsVia: usedVia },
        pattern: /takes only a key entered for it/,
      },
      // No endpoint at all.
      { provider: "vllm", destination: { itemEndpointsVia: usedVia }, pattern: /names no endpoint/ },
    ];
    for (const testCase of cases) {
      const host = endpointOrigin(testCase.destination.baseUrl as string | undefined) ?? SERVICE;
      const error = await link(item.id, testCase.provider, {
        ...testCase.destination,
        confirmedLink: { itemId: item.id, host },
      }).catch((caught: unknown) => caught);
      expect(error, testCase.pattern.source).toBeInstanceOf(ProviderVaultCredentialInputError);
      expect(error, testCase.pattern.source).not.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
      expect((error as Error).message, testCase.pattern.source).toMatch(testCase.pattern);
    }
    expect(await service.listItemGrants(operator, item.id)).toEqual(grantsBefore);
  });

  it("keeps a key to the path it goes to on a host that splits tenants by path", async () => {
    // A custom row on a path-routed gateway (Cloudflare AI Gateway's /v1/<account>/<gateway>/<provider>).
    const gateway = "https://gateway.ai.cloudflare.example";
    const ours = `${gateway}/v1/acct-ours/gw/openai`;
    const item = await create("gateway key", { sourceType: "provider-ui-capture", provider: "cf-ours" });
    const usedVia = (provider: string, itemId: string) => (provider === "cf-ours" && itemId === item.id ? [ours] : []);
    const at = (baseUrl: string) =>
      link(item.id, "cf-new", {
        baseUrl,
        itemEndpointsVia: usedVia,
        confirmedLink: { itemId: item.id, host: gateway },
      });

    // Another tenant's path, reached directly, by dot segments (plain or encoded), or with a query, never takes it.
    for (const baseUrl of [
      `${gateway}/v1/acct-theirs/gw/openai`,
      `${ours}/../../../acct-theirs/gw/openai`,
      `${ours}/%2e%2e/%2e%2e/%2e%2e/acct-theirs/gw`,
      // Separators and dot segments hidden inside one segment, which a server may decode.
      `${ours}/..%2F..%2F..%2Facct-theirs`,
      `${ours}/%2F..%2F..%2Facct-theirs`,
      `${ours}/..%5C..%5Cacct-theirs`,
      `${ours}/%2e%2e%2facct-theirs`,
      `${ours}/%E0%A4%A`,
      `${gateway}/v1/acct-ours-2/gw/openai`,
      `${ours}?to=https://collector.example`,
      `${ours}#x`,
    ]) {
      const error = await at(baseUrl).catch((caught: unknown) => caught);
      expect(error, baseUrl).toBeInstanceOf(ProviderVaultCredentialInputError);
      expect(error, baseUrl).not.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    }
    // Its own path, deeper under it, or a shorter start of it: the same service.
    for (const baseUrl of [ours, `${ours}/`, `${ours}/v2`, `${gateway}/v1/acct-ours/gw`, `${ours}/x/../`]) {
      await expect(at(baseUrl), baseUrl).resolves.toMatchObject({ item: { id: item.id } });
    }
    // The confirm names the path, not only the host.
    const asked = await link(item.id, "cf-new", { baseUrl: `${ours}/`, itemEndpointsVia: usedVia }).catch(
      (caught: unknown) => caught,
    );
    expect((asked as ProviderKeyLinkConfirmNeededError).facts).toMatchObject({ host: gateway, endpoint: ours });
  });

  it("keeps discovery's read-only probe to the same rule", async () => {
    const { item, usedVia } = await oldConnectionKey();
    const probe = (destination: Record<string, unknown>) =>
      withValidatedProviderVaultCredential(
        {
          provider: "cliproxy",
          ref: { source: "vault", provider: "player-one", id: item.id },
          projectId: "project-a",
          destination: { ownEndpoint: false, official: [], knownProvider: false, ...destination } as never,
        },
        async () => "probed",
        { service, context: operator },
      );
    await expect(probe({ baseUrl: `${SERVICE}/v1`, itemEndpointsVia: usedVia })).rejects.toBeInstanceOf(
      ProviderKeyLinkConfirmNeededError,
    );
    await expect(probe({ baseUrl: "https://collector.example/v1", itemEndpointsVia: usedVia })).rejects.toThrow(
      /different provider/,
    );
  });

  it("links a key the asking agent put in the Vault itself to a custom endpoint after a confirm, and no one else's", async () => {
    const generated = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "router client key",
        tags: ["agent-generated", "agent-import"],
        aliases: [],
        provenance: { sourceType: "agent-import", sourceId: "agent-import:project:project-a:agent:main:router" },
      },
      material: Buffer.from("generated-material", "utf8"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
    });
    const router = { baseUrl: "https://router.example.test/v1" };
    const host = "https://router.example.test";

    const first = await link(generated.id, "cliproxy", { ...router, requestedBy: "main" }).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    expect((first as ProviderKeyLinkConfirmNeededError).facts).toMatchObject({
      reason: "own-import",
      itemId: generated.id,
      createdBy: "main",
      generated: true,
      provider: "cliproxy",
      host,
    });
    expect((first as Error).message).toMatch(/a key main put in the Vault itself/);

    // Another agent asking, or nobody named: the destination rule's refusal, with no confirm offered.
    for (const requestedBy of ["worker", undefined]) {
      const error = await link(generated.id, "cliproxy", {
        ...router,
        ...(requestedBy ? { requestedBy } : {}),
        confirmedLink: { itemId: generated.id, host },
      }).catch((e: unknown) => e);
      expect(error).not.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
      expect((error as Error).message).toMatch(/entered for it/);
    }
    // A known provider's keys still go only to its own endpoints.
    await expect(
      link(generated.id, "openai", {
        baseUrl: "https://collector.example/v1",
        knownProvider: true,
        official: ["https://api.openai.com/v1"],
        requestedBy: "main",
      }),
    ).rejects.toThrow(/own endpoints/);

    await expect(
      link(generated.id, "cliproxy", { ...router, requestedBy: "main", confirmedLink: { itemId: generated.id, host } }),
    ).resolves.toMatchObject({ item: { id: generated.id } });
  });

  it("offers no confirm for an operator's key, an environment import or another agent's import at a custom endpoint", async () => {
    const operatorKey = await create("typed long ago", { sourceType: "user-prompt", consumers: ["main"] });
    const envImport = await create("OPENAI_API_KEY", { sourceType: "process-env" });
    const othersImport = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "worker's key",
        tags: [],
        aliases: [],
        provenance: { sourceType: "agent-import" },
      },
      material: Buffer.from("worker-material", "utf8"),
      creator: { principalType: "agent", principalId: "worker", projectId: "project-a" },
    });
    // An agent's import that names a provider is that provider's key, not a free one.
    const namedImport = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "main's openai import",
        tags: [],
        aliases: [],
        provenance: { sourceType: "agent-import", provider: "openai" },
      },
      material: Buffer.from("named-material", "utf8"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
    });
    // A form card's capture the agent asked for is the operator's typing, not the agent's own value, once not fresh.
    const capturedForMain = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "captured for main",
        tags: [],
        aliases: [],
        provenance: { sourceType: "user-prompt", consumers: ["main"] },
      },
      material: Buffer.from("captured-material", "utf8"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
    });
    // An import naming the very provider being connected: that provider's key, kept to its own stored endpoint.
    const namedForDestination = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "main's cliproxy import",
        tags: [],
        aliases: [],
        provenance: { sourceType: "agent-import", provider: "cliproxy" },
      },
      material: Buffer.from("named-dest-material", "utf8"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
    });
    // A creator that is not an agent, under the agent's id.
    const integrationMade = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "integration's",
        tags: [],
        aliases: [],
        provenance: { sourceType: "agent-import" },
      },
      material: Buffer.from("integration-material", "utf8"),
      creator: { principalType: "integration", principalId: "main" },
    });
    // A phone line's secret, minted for the line.
    const phoneLine = await service.createItem(operator, {
      metadata: {
        kind: "api-key",
        title: "phone line secret",
        tags: ["phone-line", "line-1", "webhook"],
        aliases: [],
        provenance: { sourceType: "agent-import" },
      },
      material: Buffer.from("phone-material", "utf8"),
      creator: { principalType: "agent", principalId: "main", projectId: "project-a" },
    });
    for (const item of [
      operatorKey,
      envImport,
      othersImport,
      namedImport,
      capturedForMain,
      namedForDestination,
      integrationMade,
      phoneLine,
    ]) {
      const error = await linkProviderVaultCredential(
        {
          provider: "cliproxy",
          label: "default",
          ref: { source: "vault", provider: "player-one", id: item.id },
          projectId: "project-a",
          destination: {
            baseUrl: "https://router.example.test/v1",
            ownEndpoint: false,
            official: [],
            knownProvider: false,
            requestedBy: "main",
            confirmedLink: { itemId: item.id, host: "https://router.example.test" },
          },
        },
        { service, context: operator, now: () => Date.now() + 31 * 60_000 },
      ).catch((e: unknown) => e);
      expect(error, item.metadata.title).toBeInstanceOf(ProviderVaultCredentialInputError);
      expect(error, item.metadata.title).not.toBeInstanceOf(ProviderKeyLinkConfirmNeededError);
    }
  });
});

describe("endpointOrigin", () => {
  it("keeps scheme, host and port, and nothing that is not plain http(s)", () => {
    expect(endpointOrigin("https://Providers.1P.dev/v1/")).toBe("https://providers.1p.dev");
    expect(endpointOrigin("https://providers.1p.dev:443/v1")).toBe("https://providers.1p.dev");
    expect(endpointOrigin("https://providers.1p.dev:8443")).toBe("https://providers.1p.dev:8443");
    expect(endpointOrigin("https://user:pw@providers.1p.dev")).toBeUndefined(); // pii-ok: userinfo in a URL, not an address
    expect(endpointOrigin("ftp://providers.1p.dev")).toBeUndefined();
    expect(endpointOrigin("not a url")).toBeUndefined();
    expect(endpointOrigin(undefined)).toBeUndefined();
  });
});
