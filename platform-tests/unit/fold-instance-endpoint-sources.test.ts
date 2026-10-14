/**
 * Custom Fold sources that point at one of THIS instance's own Fold endpoints.
 *
 * The instance already registers its endpoints and holds their tokens
 * (`fold-endpoint-credentials.ts`), and a non-manual catalogue row resolves its
 * credential from that registry. A hand-added ("manual") source does not: it
 * resolves only a captured vault item, and with none it opens the endpoint with
 * an EMPTY bearer token. Against a foreign Fold that is correct -- there is
 * nothing else to try. Against our own sidecar it is the failure the trigger
 * chat hit: `fold_sources create` answered "Player One could not open that Fold
 * project" for a project sitting on the very endpoint the instance is holding a
 * token for.
 *
 * The fallback below changes exactly one fact: with nothing captured and the
 * endpoint one of ours, the instance's own token goes on the wire. A foreign
 * endpoint still gets an empty bearer, which is the honest outcome when nothing
 * has been captured for it.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createProject } from "player-one/plugin-sdk/projects";
import { getClientForSource, getSource, listSources } from "../../runtime/src/context-sources/service.js";
import { getFoldSourcesService } from "../../runtime/src/knowledge/fold-sources/default-service.js";
import { createOrPromoteManualFoldSource } from "../../runtime/src/context-sources/store.js";
import { closePlayerOneDb, setPlayerOneDbPathForTests } from "../../runtime/src/player-one-db/database.js";
import {
  closeOrchestrationDb as closeDb,
  setOrchestrationDbPathForTests as setDbPathForTests,
} from "../../runtime/src/player-one-db/orchestration-store.js";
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

const FOLD_PROJECT_UUID = "44444444-4444-4444-8444-444444444444";
const INSTANCE_URL = "https://fold.instance.test";
const FOREIGN_URL = "https://fold.elsewhere.test";
const INSTANCE_TOKEN = "instance-fold-token"; // secret-scan-ok: test fixture
const CAPTURED_TOKEN = "captured-fold-token"; // secret-scan-ok: test fixture

const ENV_NAMES = [
  "PLAYER_ONE_STATE_DIR",
  "PLAYER_ONE_CONFIG_PATH",
  "PLAYER_ONE_VAULT_INSTALLATION_PROFILE",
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
  const configPath = join(directory, "1p.json");
  writeFileSync(configPath, `${JSON.stringify({ fold: { url: INSTANCE_URL } }, null, 2)}\n`, "utf8");
  process.env.PLAYER_ONE_STATE_DIR = directory;
  process.env.PLAYER_ONE_CONFIG_PATH = configPath;
  process.env.PLAYER_ONE_VAULT_INSTALLATION_PROFILE = "vault-native";
  process.env.FOLD_URL = INSTANCE_URL;
  process.env.FOLD_TOKEN = INSTANCE_TOKEN; // secret-scan-ok: test fixture
  delete process.env.FOLD_ENDPOINTS;

  setPlayerOneDbPathForTests(join(directory, "1p.db"));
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
  closePlayerOneDb();
  setDbPathForTests(null);
  setPlayerOneDbPathForTests(null);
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

/** Answer every Fold project read with one project, recording what was asked
 *  and with which bearer. */
function captureFoldRequests(): Array<{ url: string; authorization: string | null }> {
  const calls: Array<{ url: string; authorization: string | null }> = [];
  const project = {
    id: FOLD_PROJECT_UUID,
    slug: "test-p-map",
    name: "test-p-map",
    provider: "github",
    root_path: "/srv/test-p-map",
    memory_count: 3,
    include: ["**/*"],
    exclude: [],
    created_at: "2026-09-03T00:00:00.000Z",
    updated_at: "2026-09-03T00:00:00.000Z",
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(input), authorization: headers.Authorization ?? null });
    return new Response(JSON.stringify(project), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  return calls;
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
  it("opens the instance's own endpoint with the instance's token when nothing was captured", async () => {
    const project = createProject({ name: "Instance endpoint" });
    addManualSource({ id: "manual-fold:instance", endpointUrl: INSTANCE_URL, projectId: project.id });

    expect(await bearerFor("manual-fold:instance")).toBe(`Bearer ${INSTANCE_TOKEN}`);
  });

  it("opens a foreign endpoint with an empty bearer when nothing was captured", async () => {
    const project = createProject({ name: "Foreign endpoint" });
    addManualSource({ id: "manual-fold:foreign", endpointUrl: FOREIGN_URL, projectId: project.id });

    expect(await bearerFor("manual-fold:foreign")).toBe("Bearer ");
  });

  it("adds a project on this instance's own Fold by slug, with nothing captured", async () => {
    const project = createProject({ name: "No capture" });
    listSources();
    const calls = captureFoldRequests();

    const service = await getFoldSourcesService();
    const created = await service.create(
      {
        project: project.id,
        displayName: "test-p-map",
        endpointUrl: INSTANCE_URL,
        // The slug, which is what a person has after indexing. Fold's own API
        // takes either; the durable id is what gets stored.
        foldProjectId: "test-p-map",
      },
      { actor: "test" },
    );

    expect(created.source.foldProjectId).toBe(FOLD_PROJECT_UUID);
    expect(created.source.hasApiKey).toBe(false);
    expect(calls.map((call) => call.authorization)).toEqual([
      `Bearer ${INSTANCE_TOKEN}`,
      `Bearer ${INSTANCE_TOKEN}`,
    ]);
    expect(calls[0]?.url).toContain("/projects/test-p-map");
    expect(calls[1]?.url).toContain(`/projects/${FOLD_PROJECT_UUID}`);
  });

  it("refuses a slug on a Fold server this instance does not register", async () => {
    const project = createProject({ name: "Foreign slug" });
    listSources();
    captureFoldRequests();

    const service = await getFoldSourcesService();
    await expect(
      service.create(
        {
          project: project.id,
          displayName: "Somebody else's index",
          endpointUrl: FOREIGN_URL,
          foldProjectId: "test-p-map",
        },
        { actor: "test" },
      ),
    ).rejects.toMatchObject({ code: "fold_project_slug_unsupported" });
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
    const credentialRef = { source: "vault" as const, provider: "player-one" as const, id: item.id };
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
