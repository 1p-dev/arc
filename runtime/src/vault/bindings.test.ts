import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "./key-provider.js";
import { VaultStore } from "./store.js";
import type { VaultHttpUsePolicy } from "./types.js";

const provider = () =>
  new StaticVaultKeyProvider({
    activeKeyId: "key-1",
    keys: { "key-1": Buffer.alloc(32, 1) },
    protection: "memory",
  });

const httpPolicy: VaultHttpUsePolicy = {
  protocol: "http",
  transport: "structured",
  scheme: "https",
  host: "api.example.test",
  port: 443,
  methods: ["GET", "POST"],
  pathPrefixes: ["/v1/charges"],
  injection: { type: "bearer" },
  envAliases: ["EXAMPLE_API_KEY"],
  allowPrivateNetwork: false,
  allowSameOriginRedirects: false,
  maxRequestBytes: 1_048_576,
  maxResponseBytes: 4_194_304,
  responseMode: "full",
};

describe("vault use bindings", () => {
  let root: string;
  let dbPath: string;
  const stores: VaultStore[] = [];

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "player-one-vault-binding-"));
    dbPath = path.join(root, "vault.db");
  });

  afterEach(() => {
    for (const store of stores.splice(0)) {
      store.close();
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  function open(): VaultStore {
    const store = new VaultStore({ dbPath, keyProvider: provider(), now: () => 10_000 });
    stores.push(store);
    return store;
  }

  it("persists destination-scoped bindings without storing credential material", async () => {
    const first = open();
    const item = await first.createItem({
      projectId: "project-1",
      metadata: { kind: "api-key", title: "Example API", tags: [], aliases: [] },
      material: Buffer.from("not-a-real-secret"), // secret-scan-ok
    });
    const binding = first.addUseBinding({
      itemId: item.id,
      projectId: "project-1",
      principalType: "agent",
      principalId: "agent-1",
      consumer: "player-one-use",
      purpose: "read charges",
      policy: httpPolicy,
      expiresAt: 20_000,
    });
    expect(binding).toMatchObject({
      policyEpoch: 2,
      revision: 1,
      limits: { maxConcurrentRequests: 1 },
      idleTimeoutMs: 300_000,
      absoluteTimeoutMs: 900_000,
    });
    await expect(first.getItem(item.id)).resolves.toMatchObject({ policyEpoch: 2 });
    first.close();

    const second = open();
    expect(second.getUseBinding(binding.id)).toEqual(binding);
    expect(second.listUseBindings({ itemId: item.id, activeOnly: true })).toEqual([binding]);
    expect(fs.readFileSync(dbPath).toString("utf8")).not.toContain("not-a-real-secret");
  });

  it("records revocation and excludes revoked bindings from active queries", async () => {
    const store = open();
    const item = await store.createItem({
      metadata: { kind: "api-key", title: "Example API", tags: [], aliases: [] },
      material: Buffer.from("not-a-real-secret"), // secret-scan-ok
    });
    const binding = store.addUseBinding({
      itemId: item.id,
      principalType: "trusted-agents",
      consumer: "player-one-use",
      purpose: "read status",
      policy: { ...httpPolicy, methods: ["GET"], pathPrefixes: ["/v1/status"] },
    });

    expect(store.revokeUseBinding(binding.id)).toMatchObject({
      revision: binding.revision + 1,
      revokedAt: 10_000,
    });
    await expect(store.getItem(item.id)).resolves.toMatchObject({ policyEpoch: 3 });
    expect(store.listUseBindings({ itemId: item.id, activeOnly: true })).toEqual([]);
    expect(store.listUseBindings({ itemId: item.id })).toEqual([
      { ...binding, revision: binding.revision + 1, revokedAt: 10_000 },
    ]);
  });
});
