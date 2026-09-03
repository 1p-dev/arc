/**
 * Custom Fold sources that point at one of THIS instance's own Fold endpoints.
 *
 * The instance already registers its endpoints and holds their tokens
 * (`fold-endpoint-credentials.ts`), and a non-manual catalogue row resolves its
 * credential from that registry. A hand-added ("manual") source does not: it
 * resolves only a captured vault item, and with none it opens the endpoint with
 * an EMPTY bearer token. Against a foreign Fold that is correct -- there is
 * nothing else to try. Against our own sidecar it is the failure the trigger
 * chat hit: `fold_sources create` answered "Easy could not open that Fold
 * project" for a project sitting on the very endpoint the instance is holding a
 * token for.
 *
 * These cases pin what the bearer token actually IS on the wire, per source, so
 * the fallback that follows can be read as a change of that one fact and
 * nothing else.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProject } from "easy/plugin-sdk/projects";
import { getClientForSource, getSource, listSources } from "../../runtime/src/context-sources/service.js";
import { createOrPromoteManualFoldSource } from "../../runtime/src/context-sources/store.js";
import { closeEasyDb, setEasyDbPathForTests } from "../../runtime/src/easy-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/easy-db/orchestration-store.js";
import { resetFoldClientStateForTests } from "../../runtime/src/knowledge/fold-client.js";
import { resetFoldEndpointCredentialsForTests } from "../../runtime/src/knowledge/fold-endpoint-credentials.js";
import {
  linkFoldSourceCredential,
  resetFoldSourceCredentialStoreForTests,
} from "../../runtime/src/knowledge/fold-source-credentials.js";
import { StaticVaultKeyProvider } from "../../runtime/src/vault/key-provider.js";
import {
  closeVaultRuntimeForTests,
  getVaultService,
  setVaultRuntimeOptionsForTests,
} from "../../runtime/src/vault/runtime.js";

const INSTANCE_URL = "https://fold.instance.test";
const FOREIGN_URL = "https://fold.elsewhere.test";
const INSTANCE_TOKEN = "instance-fold-token"; // secret-scan-ok: test fixture
const CAPTURED_TOKEN = "captured-fold-token"; // secret-scan-ok: test fixture

const ENV_NAMES = [
  "EASY_STATE_DIR",
  "EASY_CONFIG_PATH",
  "EASY_VAULT_INSTALLATION_PROFILE",
  "FOLD_URL",
  "FOLD_TOKEN",
  "FOLD_ENDPOINTS",
] as const;

let directory: string;
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "fold-instance-endpoint-"));
  for (const name of ENV_NAMES) {
    savedEnv[name] = process.env[name];
  }
  const configPath = join(directory, "openclaw.json");
  writeFileSync(configPath, `${JSON.stringify({ fold: { url: INSTANCE_URL } }, null, 2)}\n`, "utf8");
  process.env.EASY_STATE_DIR = directory;
  process.env.EASY_CONFIG_PATH = configPath;
  process.env.EASY_VAULT_INSTALLATION_PROFILE = "vault-native";
  process.env.FOLD_URL = INSTANCE_URL;
  process.env.FOLD_TOKEN = INSTANCE_TOKEN; // secret-scan-ok: test fixture
  delete process.env.FOLD_ENDPOINTS;

  setEasyDbPathForTests(join(directory, "easy.db"));
  setDbPathForTests(join(directory, "orchestration.db"));
  resetFoldClientStateForTests();
  resetFoldEndpointCredentialsForTests();
  resetFoldSourceCredentialStoreForTests();
  setVaultRuntimeOptionsForTests({
    dbPath: join(directory, "vault.db"),
    keyProvider: new StaticVaultKeyProvider({
      activeKeyId: "fold-instance-endpoint",
      keys: { "fold-instance-endpoint": Buffer.alloc(32, 29) },
      protection: "memory",
    }),
  });
});

afterEach(() => {
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = savedEnv[name];
    }
  }
  vi.restoreAllMocks();
  resetFoldClientStateForTests();
  resetFoldEndpointCredentialsForTests();
  resetFoldSourceCredentialStoreForTests();
  closeVaultRuntimeForTests();
  closeDb();
  closeEasyDb();
  setDbPathForTests(null);
  setEasyDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

/** The bearer the source's client actually puts on the wire. */
async function bearerFor(sourceId: string): Promise<string | null> {
  const source = getSource(sourceId);
  expect(source).not.toBeNull();
  const client = await getClientForSource(source!);
  expect(client).not.toBeNull();
  let authorization: string | null = null;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    authorization = headers.Authorization ?? null;
    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  await client!.health();
  return authorization;
}

function addManualSource(input: { id: string; endpointUrl: string; projectId: string; credentialRef?: unknown }): void {
  // Settle the one-shot legacy import while the destination is still empty:
  // it refuses to run against a table that already holds rows.
  listSources();
  createOrPromoteManualFoldSource(
    {
      id: input.id,
      name: input.id,
      endpointUrl: input.endpointUrl,
      foldProjectId: "44444444-4444-4444-8444-444444444444",
      config: {
        slug: "test-p-map",
        ...(input.credentialRef ? { credentialRef: input.credentialRef } : {}),
      },
    },
    { projectId: input.projectId },
  );
}

describe("custom Fold sources on the instance's own endpoint", () => {
  it("opens the instance's own endpoint with an empty bearer when nothing was captured", async () => {
    const project = createProject({ name: "Instance endpoint" });
    addManualSource({ id: "manual-fold:instance", endpointUrl: INSTANCE_URL, projectId: project.id });

    expect(await bearerFor("manual-fold:instance")).toBe("Bearer ");
  });

  it("opens a foreign endpoint with an empty bearer when nothing was captured", async () => {
    const project = createProject({ name: "Foreign endpoint" });
    addManualSource({ id: "manual-fold:foreign", endpointUrl: FOREIGN_URL, projectId: project.id });

    expect(await bearerFor("manual-fold:foreign")).toBe("Bearer ");
  });

  /** The control: a captured credential is used, so an empty bearer above is
   *  the missing fallback and not a broken observation. */
  it("uses the captured credential when the source has one", async () => {
    const project = createProject({ name: "Captured" });
    const vaultService = await getVaultService();
    const material = Buffer.from(CAPTURED_TOKEN, "utf8");
    const item = await vaultService.createItem(
      {
        principalType: "operator",
        principalId: "fold-instance-endpoint",
        projectId: project.id,
        operator: true,
        consumer: "fold-instance-endpoint",
        purpose: "pin the captured-credential path",
      },
      {
        metadata: { kind: "api-key", title: "Captured Fold key", tags: [], aliases: [] },
        material,
      },
    );
    material.fill(0);
    const credentialRef = { source: "vault" as const, provider: "easy" as const, id: item.id };
    addManualSource({
      id: "manual-fold:captured",
      endpointUrl: INSTANCE_URL,
      projectId: project.id,
      credentialRef,
    });
    await linkFoldSourceCredential("manual-fold:captured", credentialRef, project.id);

    expect(await bearerFor("manual-fold:captured")).toBe(`Bearer ${CAPTURED_TOKEN}`);
  });
});
