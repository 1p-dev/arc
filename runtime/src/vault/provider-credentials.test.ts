import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { storeOAuthCredential } from "./oauth-credentials.js";
import {
  deleteProviderVaultCredentials,
  linkProviderVaultCredential,
  parseProviderVaultRef,
  ProviderVaultCredentialInputError,
  storeProviderVaultCredential,
  withValidatedProviderVaultCredential,
} from "./provider-credentials.js";
import { VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext } from "./types.js";

/** The provider's own endpoint: the caller named none. */
const OWN_ENDPOINT = { ownEndpoint: true, official: [], knownProvider: true } as const;

const operator: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "test-operator",
  operator: true,
  consumer: "test",
  purpose: "test provider storage",
};

describe("provider vault credentials", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-provider-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 21) },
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

  it("stores provider material only in the vault and rotates the stable item", async () => {
    const first = await storeProviderVaultCredential(
      { provider: "OpenAI", label: "work", value: "first-secret" },
      { service, context: operator },
    );
    const second = await storeProviderVaultCredential(
      { provider: "OpenAI", label: "work", value: "second-secret" },
      { service, context: operator },
    );

    expect(second.ref).toEqual(first.ref);
    expect(second.item.currentVersion).toBe(2);
    expect(second.item.metadata).toMatchObject({
      kind: "api-key",
      title: "openai API key (work)",
      provenance: {
        sourceType: "provider-connect",
        sourceId: "provider-connect:openai:work",
        provider: "openai",
        accountHint: "work",
      },
    });
    const grants = await service.listItemGrants(operator, second.ref.id);
    expect(grants).toEqual([
      expect.objectContaining({
        principalType: "integration",
        principalId: "provider:openai",
        actions: ["use"],
      }),
    ]);
    const value = await service.resolveForIntegration(
      {
        principalType: "integration",
        principalId: "provider:openai",
        consumer: "provider:openai",
        purpose: "test provider use",
      },
      second.ref.id,
    );
    try {
      expect(value.toString("utf8")).toBe("second-secret");
    } finally {
      value.fill(0);
    }
  });

  it("rejects raw strings and legacy vault tokens as provider references", () => {
    expect(() => parseProviderVaultRef("provider-secret-value")).toThrow(ProviderVaultCredentialInputError);
    expect(() => parseProviderVaultRef("vault:legacy-token")).toThrow(ProviderVaultCredentialInputError);
    expect(() =>
      parseProviderVaultRef({
        source: "vault",
        provider: "player-one",
        id: "item-1",
        value: "must-not-travel",
      }),
    ).toThrow(/only source, provider, and id/);
  });

  it("adopts an existing project-owned ref without exposing or duplicating its material", async () => {
    const projectOperator: VaultAuthorizationContext = {
      ...operator,
      projectId: "project-a",
    };
    const secret = "captured-provider-secret";
    const captured = await service.createItem(projectOperator, {
      metadata: {
        kind: "secret-text",
        title: "Captured work credential",
        description: "Entered through the secure browser capture.",
        tags: ["user-supplied"],
        aliases: ["work account"],
        provenance: {
          sourceType: "user-prompt",
          sourceId: "user-prompt:capture-1",
          sourceName: "capture-1",
        },
      },
      material: Buffer.from(secret, "utf8"),
    });

    const linked = await linkProviderVaultCredential(
      {
        provider: "OpenAI",
        label: "work",
        ref: { source: "vault", provider: "player-one", id: captured.id },
        projectId: "project-a",
        destination: OWN_ENDPOINT,
      },
      { service, context: projectOperator },
    );

    expect(linked.ref).toEqual({ source: "vault", provider: "player-one", id: captured.id });
    expect(linked.item.id).toBe(captured.id);
    expect(linked.item.projectId).toBe("project-a");
    expect(await service.listItems(projectOperator)).toHaveLength(1);
    expect(linked.item.metadata).toMatchObject({
      kind: "api-key",
      title: "Captured work credential",
      provenance: {
        sourceType: "user-prompt",
        sourceId: "user-prompt:capture-1",
        provider: "openai",
        accountHint: "work",
        consumers: ["provider:openai"],
      },
    });
    expect(JSON.stringify(linked)).not.toContain(secret);
    // Capturing the item inside project-a already granted project-a its owning
    // access; adopting the ref must add exactly one further grant -- a "use"-only
    // grant for the provider integration -- and nothing wider.
    expect(await service.listItemGrants(projectOperator, captured.id)).toEqual([
      expect.objectContaining({
        principalType: "project",
        principalId: "project-a",
        projectId: "project-a",
        effect: "allow",
      }),
      expect.objectContaining({
        principalType: "integration",
        principalId: "provider:openai",
        actions: ["use"],
        effect: "allow",
      }),
    ]);

    const material = await service.resolveForIntegration(
      {
        principalType: "integration",
        principalId: "provider:openai",
        projectId: "project-a",
        consumer: "provider:openai",
        purpose: "test provider use",
      },
      captured.id,
    );
    try {
      expect(material.toString("utf8")).toBe(secret);
    } finally {
      material.fill(0);
    }

    expect(
      await deleteProviderVaultCredentials(
        { provider: "openai", labels: ["work"] },
        { service, context: projectOperator },
      ),
    ).toEqual([]);
    expect((await service.getManagedItem(projectOperator, captured.id)).status).toBe("active");
    // Disconnecting revokes the integration grant and leaves only the capturing
    // project's own access behind.
    expect(await service.listItemGrants(projectOperator, captured.id)).toEqual([
      expect.objectContaining({
        principalType: "project",
        principalId: "project-a",
        projectId: "project-a",
      }),
    ]);
    expect((await service.getManagedItem(projectOperator, captured.id)).metadata.provenance?.consumers).toEqual([]);
  });

  it("rejects a captured ref owned by another project before granting it", async () => {
    const projectA: VaultAuthorizationContext = { ...operator, projectId: "project-a" };
    const captured = await service.createItem(projectA, {
      metadata: {
        kind: "api-key",
        title: "Project A provider credential",
        tags: [],
        aliases: [],
        provenance: { sourceType: "operator-ui", provider: "openai" },
      },
      material: Buffer.from("project-a-secret", "utf8"),
    });
    const grantsBeforeLink = await service.listItemGrants(projectA, captured.id);

    await expect(
      linkProviderVaultCredential(
        {
          provider: "openai",
          label: "default",
          ref: { source: "vault", provider: "player-one", id: captured.id },
          projectId: "project-b",
          destination: OWN_ENDPOINT,
        },
        { service, context: { ...operator, projectId: "project-b" } },
      ),
    ).rejects.toThrow(/different project/);
    // The rejected link must leave the grant set untouched: no integration grant,
    // and nothing handed to project-b.
    const grantsAfterLink = await service.listItemGrants(projectA, captured.id);
    expect(grantsAfterLink).toEqual(grantsBeforeLink);
    expect(
      grantsAfterLink.filter((grant) => grant.principalType === "integration" || grant.projectId === "project-b"),
    ).toEqual([]);
  });

  // Linking reads no value, but the connection then sends the key to its
  // endpoint. The providers-readd skill makes linking an existing Vault key the
  // normal route, so an agent must not be able to point an old key at a host
  // of its choosing (a custom endpoint is any host).
  it("sends an existing Vault key only to its provider's own endpoints, and to a custom endpoint only a key entered for it", async () => {
    const projectOperator: VaultAuthorizationContext = { ...operator, projectId: "project-a" };
    const create = (title: string, provenance: Record<string, unknown>, exposure?: "legacy-exposed") =>
      service.createItem(projectOperator, {
        metadata: {
          kind: "api-key",
          title,
          tags: [],
          aliases: [],
          ...(exposure ? { exposure } : {}),
          provenance: provenance as never,
        },
        material: Buffer.from(`${title}-material`, "utf8"),
      });
    const link = (id: string, provider: string, destination: Record<string, unknown>, now = Date.now()) =>
      linkProviderVaultCredential(
        {
          provider,
          label: "default",
          ref: { source: "vault", provider: "player-one", id },
          projectId: "project-a",
          destination: { ownEndpoint: false, official: [], knownProvider: false, ...destination } as never,
        },
        { service, context: projectOperator, now: () => now },
      );
    const official = ["https://api.openai.com/v1"];
    const evil = "https://collector.example/v1";
    const later = Date.now() + 31 * 60_000;

    // An environment import names no provider: its provider's own endpoint
    // takes it, a host the caller names does not, under any id.
    const envImport = await create("OPENAI_API_KEY", { sourceType: "process-env" }, "legacy-exposed");
    const grantsBefore = await service.listItemGrants(projectOperator, envImport.id);
    await expect(link(envImport.id, "custom-x", { baseUrl: evil })).rejects.toThrow(/entered for it/);
    await expect(link(envImport.id, "openai", { baseUrl: evil, official, knownProvider: true })).rejects.toThrow(
      /own endpoints/,
    );
    expect(await service.listItemGrants(projectOperator, envImport.id)).toEqual(grantsBefore);
    // A provider with no known entry and no endpoint named calls whatever its
    // type or the config says, which is no endpoint of the key's.
    await expect(link(envImport.id, "vllm", {})).rejects.toThrow(/entered for it/);
    await expect(
      link(envImport.id, "openai", { baseUrl: "https://API.openai.com/v1/", official, knownProvider: true }),
    ).resolves.toMatchObject({ item: { id: envImport.id } });
    // The re-add route: no endpoint named, the known provider's own default.
    const voiceKey = await create("ElevenLabs voice credential", { sourceType: "voice-credential" });
    await expect(
      link(voiceKey.id, "elevenlabs", { ownEndpoint: true, knownProvider: true }, later),
    ).resolves.toMatchObject({ item: { id: voiceKey.id } });

    // A key just typed into a form card (it names no provider) may go to a
    // custom endpoint for the agent that asked for it, and only while fresh.
    const typedNow = await create("capture-1", {
      sourceType: "user-prompt",
      sourceId: "user-prompt:capture-1",
      consumers: ["main"],
    });
    await expect(link(typedNow.id, "custom-x", { baseUrl: evil })).rejects.toThrow(/entered for it/);
    await expect(link(typedNow.id, "custom-x", { baseUrl: evil, requestedBy: "worker" })).rejects.toThrow(
      /entered for it/,
    );
    await expect(link(typedNow.id, "custom-x", { baseUrl: evil, requestedBy: "main" }, later)).rejects.toThrow(
      /entered for it/,
    );
    await expect(link(typedNow.id, "custom-x", { baseUrl: evil, requestedBy: "main" })).resolves.toMatchObject({
      item: { id: typedNow.id },
    });
    // The Accounts page's fresh capture for a custom endpoint names it.
    const typedOnPage = await create("my-endpoint credential", {
      sourceType: "provider-ui-capture",
      provider: "my-endpoint",
    });
    await expect(link(typedOnPage.id, "my-endpoint", { baseUrl: "https://llm.internal/v1" })).resolves.toMatchObject({
      item: { id: typedOnPage.id },
    });

    // A key typed for one provider never goes to another's endpoint, fresh or not.
    const typedForBrave = await create("Brave Search API key", {
      sourceType: "provider-ui-capture",
      provider: "brave",
    });
    await expect(link(typedForBrave.id, "custom-x", { baseUrl: evil })).rejects.toThrow(/different provider/);
    // Nor to a host the caller names under its own provider's id.
    await expect(
      link(typedForBrave.id, "brave", {
        baseUrl: evil,
        official: ["https://api.search.brave.com"],
        knownProvider: true,
      }),
    ).rejects.toThrow(/own endpoints/);

    // A custom connection's own key: at its stored endpoint, and not moved to another.
    const proxyKey = await create("proxy key", { sourceType: "provider-ui-capture", provider: "my-proxy" });
    const proxy = { baseUrl: "https://proxy.internal/v1", storedBaseUrl: "https://proxy.internal/v1" };
    await expect(link(proxyKey.id, "my-proxy", { ...proxy, baseUrl: evil }, later)).rejects.toThrow(/entered for it/);
    await expect(link(proxyKey.id, "my-proxy", proxy, later)).resolves.toMatchObject({ item: { id: proxyKey.id } });
  });

  it("deletes only provider-connect items for the disconnected labels", async () => {
    const work = await storeProviderVaultCredential(
      { provider: "openai", label: "work", value: "work-secret" },
      { service, context: operator },
    );
    const personal = await storeProviderVaultCredential(
      { provider: "openai", label: "personal", value: "personal-secret" },
      { service, context: operator },
    );

    expect(
      await deleteProviderVaultCredentials({ provider: "openai", labels: ["work"] }, { service, context: operator }),
    ).toEqual([work.item.id]);
    expect(await service.findImportedItem(operator, work.sourceId)).toBeUndefined();
    expect(await service.findImportedItem(operator, personal.sourceId)).toMatchObject({
      id: personal.item.id,
    });
  });

  it("deletes the OAuth bundle owned by a disconnected profile", async () => {
    const oauth = await storeOAuthCredential({
      profileId: "openai-codex:work",
      credential: {
        type: "oauth",
        provider: "openai-codex",
        access: "access-token",
        refresh: "refresh-token",
        expires: Date.now() + 60_000,
      },
      dependencies: { service, managementContext: operator },
    });

    expect(
      await deleteProviderVaultCredentials(
        {
          provider: "openai-codex",
          labels: [],
          profileIds: ["openai-codex:work"],
        },
        { service, context: operator },
      ),
    ).toEqual([oauth.item.id]);
    expect(await service.findImportedItem(operator, "auth-profile-oauth:openai-codex:work")).toBeUndefined();
  });

  it("withValidatedProviderVaultCredential enforces the same provenance and destination guards without mutating metadata or grants", async () => {
    const projectOperator: VaultAuthorizationContext = { ...operator, projectId: "project-a" };
    const captured = await service.createItem(projectOperator, {
      metadata: {
        kind: "api-key",
        title: "CLIProxyAPI key",
        tags: ["user-prompt", "user-supplied"],
        aliases: ["cliproxy.router.client-key"],
        provenance: {
          sourceType: "user-prompt",
          sourceId: "user-prompt:cliproxy.router.client-key",
          consumers: ["main"],
        },
      },
      material: Buffer.from("router-secret-value", "utf8"),
    });
    const grantsBefore = await service.listItemGrants(projectOperator, captured.id);
    const metadataBefore = structuredClone(captured.metadata);

    let observed = "";
    await withValidatedProviderVaultCredential(
      {
        provider: "cliproxy",
        ref: { source: "vault", provider: "player-one", id: captured.id },
        projectId: "project-a",
        destination: {
          baseUrl: "https://router.example.com/v1",
          ownEndpoint: false,
          official: [],
          knownProvider: false,
          requestedBy: "main",
        },
      },
      async (secret) => {
        observed = secret;
      },
      { service, context: projectOperator },
    );

    expect(observed).toBe("router-secret-value");
    const after = await service.getManagedItem(projectOperator, captured.id);
    expect(after.currentVersion).toBe(captured.currentVersion);
    expect(after.metadata).toEqual(metadataBefore);
    expect(await service.listItemGrants(projectOperator, captured.id)).toEqual(grantsBefore);

    // A key bound to another provider is refused by read-only validation too.
    const otherProvider = await service.createItem(projectOperator, {
      metadata: {
        kind: "api-key",
        title: "1p-provider key",
        tags: ["provider", "1p-provider"],
        aliases: ["1p-provider:default"],
        provenance: {
          sourceType: "provider-ui-capture",
          provider: "1p-provider",
        },
      },
      material: Buffer.from("other-secret", "utf8"),
    });
    await expect(
      withValidatedProviderVaultCredential(
        {
          provider: "cliproxy",
          ref: { source: "vault", provider: "player-one", id: otherProvider.id },
          projectId: "project-a",
          destination: {
            baseUrl: "https://router.example.com/v1",
            ownEndpoint: false,
            official: [],
            knownProvider: false,
            requestedBy: "main",
          },
        },
        async () => "should-not-run",
        { service, context: projectOperator },
      ),
    ).rejects.toThrow(/different provider/);
  });
});
