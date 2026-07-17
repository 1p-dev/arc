import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createOrPromoteManualFoldSource,
} from "../../easyclaw/src/context-sources/store.js";
import { closeEasyDb, setEasyDbPathForTests } from "../../easyclaw/src/easy-db/database.js";
import { StaticVaultKeyProvider } from "../../easyclaw/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  setVaultRuntimeOptionsForTests,
} from "../../easyclaw/src/vault/runtime.js";
import {
  clearFoldSourceClientCache,
  getClientForSource,
  getSource,
  listSources,
} from "../../plugin/src/context-sources.js";
import { closeDb, setDbPathForTests } from "../../plugin/src/db.js";
import {
  resetFoldSourceCredentialStoreForTests,
  setFoldSourceCredential,
} from "../../plugin/src/fold-source-credentials.js";
import { getFoldSourcesService } from "../../plugin/src/fold-sources/default-service.js";
import { setStateDir } from "../../plugin/src/openclaw-paths.js";
import { createProject } from "../../plugin/src/projects.js";

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "fold-source-client-cache-"));
  setStateDir(directory);
  setEasyDbPathForTests(join(directory, "easy.db"));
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
  clearFoldSourceClientCache("manual-fold:cache-test");
  resetFoldSourceCredentialStoreForTests();
  closeVaultRuntimeForTests();
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

describe("manual Fold source client cache", () => {
  it("invalidates the per-source client after a metadata-only source update", async () => {
    const project = createProject({ name: "Fold cache" });
    listSources();
    createOrPromoteManualFoldSource({
      id: "manual-fold:cache-test",
      name: "Before",
      endpointUrl: "https://fold.example.test",
      foldProjectId: "33333333-3333-4333-8333-333333333333",
      config: { slug: "cache-test" },
    }, { projectId: project.id });
    await setFoldSourceCredential("manual-fold:cache-test", "test-key");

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
    const after = await getClientForSource(afterSource!);
    expect(after).not.toBe(before);
  });
});
