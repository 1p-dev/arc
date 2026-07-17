import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../key-provider.js";
import { VaultService } from "../service.js";
import { VaultStore } from "../store.js";
import type { VaultAuthorizationContext } from "../types.js";
import { importProviderEnvironmentMigration, scanProviderEnvironmentMigration } from "./import.js";

const mainContext: VaultAuthorizationContext = {
  principalType: "agent",
  principalId: "main",
  agentId: "main",
  sessionKey: "agent:main:test:migration",
  consumer: "vault-migration",
  purpose: "provider environment migration",
  mainAgent: true,
};

describe("provider environment migration import", () => {
  let root: string;
  let store: VaultStore;
  let service: VaultService;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "vault-migration-"));
    store = new VaultStore({
      dbPath: path.join(root, "vault.db"),
      keyProvider: new StaticVaultKeyProvider({
        activeKeyId: "migration-key",
        keys: { "migration-key": Buffer.alloc(32, 23) },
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

  it("imports idempotently, preserves collisions and grants provider use", async () => {
    const env = {
      OPENAI_API_KEY: "first-openai-value", // secret-scan-ok
      GEMINI_API_KEY: "shared-google-value", // secret-scan-ok
      GOOGLE_API_KEY: "shared-google-value", // secret-scan-ok
    };
    const authStore = { version: 1, profiles: {} };
    const runtime = { service, context: mainContext, env, authStore };
    const scan = await scanProviderEnvironmentMigration(runtime);
    expect(scan.summary).toMatchObject({ ready: 3, duplicates: 1 });
    expect(JSON.stringify(scan)).not.toContain("first-openai-value");
    expect(JSON.stringify(scan)).not.toContain("shared-google-value");

    const first = await importProviderEnvironmentMigration(runtime);
    expect(first.summary).toMatchObject({ imported: 3, failed: 0 });
    expect(JSON.stringify(first)).not.toContain("first-openai-value");
    const openai = first.records.find((record) => record.sourceName === "OPENAI_API_KEY");
    expect(openai?.ref).toBeDefined();
    const googleDuplicate = first.records.find((record) => record.sourceName === "GOOGLE_API_KEY");
    expect(googleDuplicate?.duplicateOf).toBeDefined();

    await expect(
      service.resolveForIntegration(
        {
          principalType: "integration",
          principalId: "provider:openai",
          consumer: "provider:openai",
          purpose: "provider authentication",
        },
        openai!.ref!.id,
      ),
    ).resolves.toEqual(Buffer.from("first-openai-value"));

    const workerSearch = await service.search(
      {
        principalType: "agent",
        principalId: "worker-a",
        agentId: "worker-a",
        sessionKey: "agent:worker-a:test:migration",
        consumer: "oc_vault",
        purpose: "discover secure items",
      },
      { query: "OPENAI_API_KEY" },
    );
    expect(workerSearch).toEqual([expect.objectContaining({ id: openai!.ref!.id })]);

    const second = await importProviderEnvironmentMigration(runtime);
    expect(second.summary).toMatchObject({ "already-imported": 3, imported: 0, failed: 0 });
    expect(store.countItems()).toBe(3);

    const rotated = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env: { ...env, OPENAI_API_KEY: "rotated-openai-value" }, // secret-scan-ok
      authStore,
    });
    expect(rotated.records.find((record) => record.sourceName === "OPENAI_API_KEY")?.status).toBe(
      "rotated",
    );
    expect(store.countItems()).toBe(3);
    await expect(store.getMaterial(openai!.ref!.id, 1)).resolves.toEqual(
      Buffer.from("first-openai-value"),
    );
    await expect(store.getMaterial(openai!.ref!.id)).resolves.toEqual(
      Buffer.from("rotated-openai-value"),
    );
  });

  it("imports every key from list and numbered rotation variables", async () => {
    const values = ["rotation-one", "rotation-two", "rotation-three"];
    const result = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env: {
        OPENAI_API_KEYS: `${values[0]},${values[1]}`, // secret-scan-ok
        OPENAI_API_KEY_3: values[2],
      },
      authStore: { version: 1, profiles: {} },
    });

    expect(result.summary).toMatchObject({ imported: 3, failed: 0 });
    expect(result.records.map((record) => record.sourceName)).toEqual([
      "OPENAI_API_KEYS[1]",
      "OPENAI_API_KEYS[2]",
      "OPENAI_API_KEY_3",
    ]);
    expect(result.records.every((record) => record.conflictGroupId)).toBe(true);
    for (const [index, record] of result.records.entries()) {
      await expect(
        service.resolveForIntegration(
          {
            principalType: "integration",
            principalId: "provider:openai",
            consumer: "provider:openai",
            purpose: "test migrated rotation key",
          },
          record.ref!.id,
        ),
      ).resolves.toEqual(Buffer.from(values[index]!));
    }
    expect(JSON.stringify(result)).not.toContain(values[0]);
    expect(JSON.stringify(result)).not.toContain(values[1]);
    expect(JSON.stringify(result)).not.toContain(values[2]);
  });
});
