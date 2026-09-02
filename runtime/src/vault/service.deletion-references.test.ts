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
    await expect(service.deleteItem(context, canonical.id)).rejects.toBeInstanceOf(
      VaultItemInUseError,
    );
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
      policy: {
        protocol: "http",
        transport: "structured",
        scheme: "https",
        host: "api.example.test",
        port: 443,
        methods: ["GET"],
        pathPrefixes: ["/v1/"],
        injection: { type: "bearer" },
        envAliases: ["EXAMPLE_API_KEY"],
        allowPrivateNetwork: false,
        allowSameOriginRedirects: false,
        maxRequestBytes: 1024,
        maxResponseBytes: 1024,
        responseMode: "metadata",
      },
    });

    await expect(service.deleteItem(context, item.id)).rejects.toBeInstanceOf(VaultItemInUseError);
    await service.revokeUseBinding(context, binding.id);
    await expect(service.deleteItem(context, item.id)).resolves.toBeUndefined();
  });
});
