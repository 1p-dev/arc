import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createOrPromoteManualFoldSource,
} from "../../runtime/src/context-sources/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";
import {
  clearFoldSourceClientCache,
  getClientForSource,
  getSource,
  listSources,
} from "../../runtime/src/context-sources/service.js";
import { closeOrchestrationDb as closeDb, setOrchestrationDbPathForTests as setDbPathForTests } from "../../runtime/src/player-one-db/orchestration-store.js";
import {
  linkFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
} from "../../runtime/src/knowledge/fold-source-credentials.js";
import { getFoldSourcesService } from "../../runtime/src/knowledge/fold-sources/default-service.js";
import { createProject } from "player-one/plugin-sdk/projects";

let directory: string;
let savedStateDir: string | undefined;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "fold-source-client-cache-"));
  savedStateDir = process.env.PLAYER_ONE_STATE_DIR;
  process.env.PLAYER_ONE_STATE_DIR = directory;
  setPlayerOneDbPathForTests(join(directory, "1p.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  resetFoldSourceCredentialStoreForTests();
  setVaultRuntimeOptionsForTests({
    dbPath: join(directory, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "fold-cache-test",
      keys: { "fold-cache-test": Buffer.alloc(32, 23) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.PLAYER_ONE_STATE_DIR;
  else process.env.PLAYER_ONE_STATE_DIR = savedStateDir;
  clearFoldSourceClientCache("manual-fold:cache-test");
  resetFoldSourceCredentialStoreForTests();
  closeVaultRuntimeForTests();
  closeDb();
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("manual Fold source client cache", () => {
  it("invalidates the per-source client after a metadata-only source update", async () => {
    const project = createProject({ name: "Fold cache" });
    const vaultService = await getVaultService();
    const material = Buffer.from("test-key", "utf8");
    const item = await vaultService.createItem({
      principalType: "operator",
      principalId: "fold-cache-test",
      projectId: project.id,
      operator: true,
      consumer: "fold-cache-test",
      purpose: "test Fold client cache",
    }, {
      // The project comes from the context above; createItem's input has no
      // projectId of its own.
      metadata: {
        kind: "api-key",
        title: "Fold cache key",
        tags: [],
        aliases: [],
      },
      material,
    });
    material.fill(0);
    const credentialRef = { source: "vault" as const, provider: "player-one" as const, id: item.id };
    listSources();
    createOrPromoteManualFoldSource({
      id: "manual-fold:cache-test",
      name: "Before",
      endpointUrl: "https://fold.example.test",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
      config: { slug: "cache-test", credentialRef },
    }, { projectId: project.id });
    await linkFoldSourceCredential("manual-fold:cache-test", credentialRef, project.id);

    const beforeSource = getSource("manual-fold:cache-test");
    expect(beforeSource).not.toBeNull();
    const before = await getClientForSource(beforeSource!);

    const service = await getFoldSourcesService();
    await service.update({
      project: project.id,
      id: "manual-fold:cache-test",
      displayName: "After",
    }, { actor: "test" });

    const afterSource = getSource("manual-fold:cache-test");
    expect(afterSource?.name).toBe("After");
    expect((afterSource?.config as Record<string, unknown>).credentialRef).toEqual(credentialRef);
    expect(JSON.stringify(afterSource?.config)).not.toContain("test-key");
    const after = await getClientForSource(afterSource!);
    expect(after).not.toBe(before);
  });
});
