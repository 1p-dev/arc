import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { StaticVaultKeyProvider } from "../key-provider.js";
import { VaultService } from "../service.js";
import { VaultStore } from "../store.js";
import type { VaultAuthorizationContext } from "../types.js";
import {
  importProviderEnvironmentMigration,
  scanProviderEnvironmentMigration,
} from "./import.js";

const mainContext: VaultAuthorizationContext = {
  principalType: "operator",
  principalId: "system:test-migration",
  consumer: "vault-migration",
  purpose: "provider environment migration",
  operator: true,
  projectId: "migration-project",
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
    const config = { env: { vars: { OPENAI_API_KEY: "first-openai-value" } } }; // secret-scan-ok
    const runtime = { service, context: mainContext, env, config, authStore };
    const scan = await scanProviderEnvironmentMigration(runtime);
    expect(scan.summary).toMatchObject({ ready: 4, duplicates: 2 });
    expect(JSON.stringify(scan)).not.toContain("first-openai-value");
    expect(JSON.stringify(scan)).not.toContain("shared-google-value");

    const first = await importProviderEnvironmentMigration(runtime);
    expect(first.summary).toMatchObject({ imported: 4, failed: 0 });
    expect(JSON.stringify(first)).not.toContain("first-openai-value");
    const openaiRecords = first.records.filter((record) => record.sourceName === "OPENAI_API_KEY");
    expect(openaiRecords).toHaveLength(2);
    expect(new Set(openaiRecords.map((record) => record.ref?.id))).toHaveProperty("size", 1);
    const openai = openaiRecords[0];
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
        projectId: "another-project",
        sessionKey: "agent:worker-a:test:migration",
        runtimeIdentity: "uid:test-worker-a",
        consumer: "oc_vault",
        purpose: "discover secure items",
      },
      { query: "OPENAI_API_KEY" },
    );
    expect(workerSearch).toEqual([expect.objectContaining({ id: openai!.ref!.id })]);
    const grants = await service.listItemGrants(mainContext, openai!.ref!.id);
    expect(grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          principalType: "trusted-agents",
          projectId: undefined,
          actions: expect.arrayContaining(["discover", "use"]),
        }),
        expect.objectContaining({
          principalType: "integration",
          principalId: "provider:openai",
          projectId: undefined,
          actions: expect.arrayContaining(["use"]),
        }),
      ]),
    );

    const second = await importProviderEnvironmentMigration(runtime);
    expect(second.summary).toMatchObject({ "already-imported": 4, imported: 0, failed: 0 });
    expect(store.countItems()).toBe(3);

    const rotated = await importProviderEnvironmentMigration({
      service,
      context: mainContext,
      env: { ...env, OPENAI_API_KEY: "rotated-openai-value" }, // secret-scan-ok
      config: { env: { vars: { OPENAI_API_KEY: "rotated-openai-value" } } }, // secret-scan-ok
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
