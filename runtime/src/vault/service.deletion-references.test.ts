import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultItemInUseError, VaultService } from "./service.js";
import { VaultStore } from "./store.js";
import type { VaultAuthorizationContext, VaultStoredItem } from "./types.js";

const context: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  projectId: "project-a",
  consumer: "oc_vault_manage",
  purpose: "vault deletion",
  mainAgent: true,
};

const workerContext: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "worker-a",
  agentId: "worker-a",
  projectId: "project-a",
  sessionKey: "worker-session",
  runtimeIdentity: "uid:22001",
  consumer: "provider:example",
  purpose: "call the example API",
};

const examplePolicy = {
  protocol: "http" as const,
  transport: "structured" as const,
  scheme: "https" as const,
  host: "api.example.test",
  port: 443,
  methods: ["GET"],
  pathPrefixes: ["/v1/"],
  injection: { type: "bearer" as const },
  envAliases: ["EXAMPLE_API_KEY"],
  allowPrivateNetwork: false,
  allowSameOriginRedirects: false,
  maxRequestBytes: 1024,
  maxResponseBytes: 1024,
  responseMode: "metadata" as const,
};

describe("binding-aware vault deletion", () => {
  let root: string;
  let store: VaultStore;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-delete-bindings-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 19) },
        protection: "memory",
      }),
    });
  });

  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function createItem(service: VaultService): Promise<VaultStoredItem> {
    await service.initialize();
    return service.createItem(context, {
      metadata: { kind: "api-key", title: "Example", tags: [], aliases: [] },
      material: Buffer.from("not-a-real-secret"), // secret-scan-ok
    });
  }

  it("blocks ordinary deletion while a native reference exists and permits explicit force", async () => {
    const service = new VaultService({
      store,
      referenceResolver: async (item) => [
        {
          referenceId: `config:${item.id}`,
          kind: "native-ref",
          source: "gateway-config",
          location: "talk.apiKey",
          consumer: "talk",
        },
      ],
    });
    const item = await createItem(service);

    await expect(service.listItemReferences(context, item.id)).resolves.toEqual([
      expect.objectContaining({ location: "talk.apiKey" }),
    ]);
    await expect(service.deleteItem(context, item.id)).rejects.toMatchObject({
      name: "VaultItemInUseError",
      itemId: item.id,
      references: [expect.objectContaining({ source: "gateway-config" })],
    } satisfies Partial<VaultItemInUseError>);
    await expect(store.getItem(item.id)).resolves.toMatchObject({ status: "active" });

    await expect(service.deleteItem(context, item.id, { force: true })).resolves.toBeUndefined();
    await expect(store.getItem(item.id)).resolves.toBeUndefined();
  });

  it("checks retired UUID aliases before deleting their canonical item", async () => {
    let retiredId = "";
    const service = new VaultService({
      store,
      referenceResolver: async (item) =>
        item.id === retiredId
          ? [
              {
                referenceId: `config:${item.id}`,
                kind: "native-ref",
                source: "gateway-config",
                location: "models.providers.example.apiKey",
              },
            ]
          : [],
    });
    const canonical = await createItem(service);
    const duplicate = await createItem(service);
    retiredId = duplicate.id;
    expect(store.mergeItemInto(duplicate.id, canonical.id)).toBe(true);

    await expect(service.listItemReferences(context, canonical.id)).resolves.toEqual([
      expect.objectContaining({ referenceId: `config:${duplicate.id}` }),
    ]);
    await expect(service.deleteItem(context, canonical.id)).rejects.toBeInstanceOf(VaultItemInUseError);
  });

  it("treats active broker permissions as bindings and allows deletion after revocation", async () => {
    const service = new VaultService({ store });
    const item = await createItem(service);
    const binding = await service.createUseBinding(context, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      consumer: "provider:example",
      purpose: "call the example API",
      policy: examplePolicy,
    });

    await expect(service.deleteItem(context, item.id)).rejects.toBeInstanceOf(VaultItemInUseError);
    await service.revokeUseBinding(context, binding.id);
    await expect(service.deleteItem(context, item.id)).resolves.toBeUndefined();
  });
});

/**
 * The 0.3.206 integration-3 probe, abnormality 2.
 *
 * Two mediated commands had finished, `{"action":"sessions"}` answered
 * `{"sessions":[]}` -- nothing was leaking -- and `{"action":"delete"}` still
 * refused `item_in_use` naming two bare `use-binding:<uuid>` ids. Both bindings
 * carried a 5-minute idle and a 15-minute absolute timeout, so a caller who
 * trusts the session ledger waits a quarter of an hour for a delete that will
 * not come, with nothing in the refusal to say so. It took two `binding_revoke`
 * calls by hand.
 */
describe("the use-binding delete refusal", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-delete-binding-refusal-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "test-key",
        keys: { "test-key": Buffer.alloc(32, 23) },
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

  async function itemWithBinding() {
    const item = await service.createItem(context, {
      metadata: { kind: "api-key", title: "Example", tags: [], aliases: [] },
      material: Buffer.from("not-a-real-secret"), // secret-scan-ok
    });
    const binding = await service.createUseBinding(context, {
      itemId: item.id,
      projectId: "project-a",
      principalType: "agent",
      principalId: "worker-a",
      consumer: "provider:example",
      purpose: "call the example API",
      policy: examplePolicy,
    });
    return { item, binding };
  }

  it("names each binding's two clocks and the call that clears it", async () => {
    const { item, binding } = await itemWithBinding();
    const idleExpiresAt = binding.createdAt + binding.idleTimeoutMs;
    const absoluteExpiresAt = binding.createdAt + binding.absoluteTimeoutMs;

    const error = await service.deleteItem(context, item.id).then(
      () => undefined,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(VaultItemInUseError);
    expect((error as VaultItemInUseError).references).toEqual([
      expect.objectContaining({
        referenceId: `use-binding:${binding.id}`,
        idleExpiresAt,
        absoluteExpiresAt,
        clearedBy: `oc_vault_manage {"action":"binding_revoke","bindingId":"${binding.id}"}`,
      }),
    ]);
    const message = (error as VaultItemInUseError).message;
    expect(message).toContain(new Date(idleExpiresAt).toISOString());
    expect(message).toContain(new Date(absoluteExpiresAt).toISOString());
    expect(message).toContain(`"action":"binding_revoke","bindingId":"${binding.id}"`);
    expect(message).toContain("revokeBindings");
  });

  it("revokes the idle bindings so the delete goes through in one step", async () => {
    const { item, binding } = await itemWithBinding();

    const outcome = await service.revokeIdleUseBindings(context, item.id);

    expect(outcome.revoked.map((entry) => entry.id)).toEqual([binding.id]);
    expect(outcome.keptForLiveSessions).toEqual([]);
    await expect(service.deleteItem(context, item.id)).resolves.toBeUndefined();
  });

  it("never revokes a binding a live use session is holding", async () => {
    const { item, binding } = await itemWithBinding();
    await service.grantItem(context, {
      itemId: item.id,
      principalType: "agent",
      principalId: "worker-a",
      actions: ["discover", "use"],
    });
    await service.openUseSession(workerContext, { bindingId: binding.id });

    const outcome = await service.revokeIdleUseBindings(context, item.id);

    expect(outcome.revoked).toEqual([]);
    expect(outcome.keptForLiveSessions.map((entry) => entry.id)).toEqual([binding.id]);
    // The credential is still under a running command, so the delete must still
    // refuse -- and it now says which binding and how long it has left.
    await expect(service.deleteItem(context, item.id)).rejects.toBeInstanceOf(VaultItemInUseError);
  });
});
