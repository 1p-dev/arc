/**
 * A Fold index is probed with a credential that can actually see it.
 *
 * One endpoint can be reached with more than one token, and they see different
 * projects. The inventory used to key a candidate by endpoint and project only
 * and keep the FIRST client filed against that key, so a saved source whose own
 * credential cannot resolve the project shadowed the catalogue's working one:
 * the row still went available (the catalogue said so), but it carried the
 * client that answers 404.
 *
 * Measured on mai (2026-09-12, 87 sources): `player-one`, `fold-example` and
 * `fold-ui-example` are carried on a second Fold credential, every report
 * probe for them 404d, they fell through to counts with no file list, and the
 * sweep line read `84 with fold#44 report` of 87.
 *
 * The credential enters the candidate key as a DIGEST of the token and never as
 * the token. The canonical row is still one per endpoint and project, so the
 * `runtime_id` an agent holds does not change.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

import { FoldClient, type FoldProject } from "../../runtime/src/knowledge/fold-client.js";

const ENDPOINT = "https://fold.example.test";
const PROJECT = { id: "p-uuid", slug: "player-one", name: "Player One" } as unknown as FoldProject;

/** A client that resolves only the identifiers this credential can see. */
function clientSeeing(token: string, visible: Record<string, FoldProject>): FoldClient {
  const client = new FoldClient(ENDPOINT, token);
  Object.assign(client, {
    getProject: async (ref: string) => {
      const hit = visible[ref];
      if (hit) {
        return hit;
      }
      throw Object.assign(new Error(`Fold API GET /projects/${ref} failed (404)`), { status: 404 });
    },
    listProjects: async () => ({ projects: Object.values(visible) }),
  });
  return client;
}

const blindClient = clientSeeing("source-token-that-cannot-see-it", {});
const seeingClient = clientSeeing("catalogue-token", { [PROJECT.id]: PROJECT });

const savedSource = {
  id: "src-1",
  type: "fold",
  name: "Player One",
  description: null,
  endpointUrl: ENDPOINT,
  config: { url: ENDPOINT, slug: "player-one", projectId: PROJECT.id },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

vi.mock("../../runtime/src/context-sources/service.js", () => ({
  listSources: () => [savedSource],
  // The saved source's own credential no longer resolves the project; the
  // endpoint catalogue's does. Which is which is the whole test.
  getClientForSource: async (source: { id: string }) =>
    source.id === savedSource.id ? blindClient : seeingClient,
  resolveFoldEndpoints: async () => [{ url: ENDPOINT, tokenVar: "FOLD_TOKEN" }],
  sourceFoldProjectId: (source: { config: { projectId?: string } }) => source.config.projectId ?? null,
  syncSources: async () => undefined,
  getProjectDirectSourceIds: () => [],
}));

vi.mock("../../runtime/src/player-one-db/orchestration-store.js", () => ({
  getOrchestrationDb: () => {
    throw new Error("no orchestration db in this test");
  },
}));

vi.mock("../../runtime/src/projects/store.js", () => ({
  listProjects: () => [],
  listProjectsForEntity: () => [],
}));

vi.mock("../../runtime/src/knowledge/memory-systems.js", () => ({ listMemorySystems: () => [] }));

vi.mock("../../runtime/src/knowledge/fold-client.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../runtime/src/knowledge/fold-client.js")>()),
  getFoldBaseUrl: () => ENDPOINT,
}));

const { FoldRuntimeService, foldRuntimeId } = await import("../../runtime/src/knowledge/fold-runtime/service.js");

describe("FoldClient.credentialFingerprint", () => {
  it("identifies a credential without ever being one", () => {
    const token = "fold_live_abcdef0123456789"; // secret-scan-ok: a literal in a test
    const fingerprint = new FoldClient(ENDPOINT, token).credentialFingerprint();

    expect(fingerprint).not.toContain(token);
    expect(fingerprint).toMatch(/^[0-9a-f]{16}$/u);
    expect(new FoldClient("https://elsewhere.example.test", token).credentialFingerprint()).toBe(fingerprint);
    expect(new FoldClient(ENDPOINT, `${token}x`).credentialFingerprint()).not.toBe(fingerprint);
  });

  it("gives an unauthenticated client an identity of its own", () => {
    // "No credential" is not the same view of an endpoint as "some credential",
    // and merging the two is how a client that cannot see anything wins.
    expect(new FoldClient(ENDPOINT, "").credentialFingerprint()).toBe("anonymous");
  });
});

describe("the runtime inventory", () => {
  let service: InstanceType<typeof FoldRuntimeService>;

  beforeEach(() => {
    service = new FoldRuntimeService();
  });

  it("keeps one row and one runtime_id for a project two credentials reached", async () => {
    const inventory = await service.list();

    expect(inventory.items).toHaveLength(1);
    expect(inventory.items[0].runtime_id).toBe(foldRuntimeId(ENDPOINT, PROJECT.id));
    expect(inventory.items[0].available).toBe(true);
    expect(inventory.items[0].project.name).toBe("Player One");
  });

  it("never lets a credential reach an RPC payload", async () => {
    const inventory = await service.list();
    const body = JSON.stringify(inventory);

    expect(body).not.toContain("catalogue-token");
    expect(body).not.toContain("source-token-that-cannot-see-it");
    expect(Object.keys(inventory.items[0])).not.toContain("credentialKey");
    expect(Object.keys(inventory.items[0])).not.toContain("client");
  });

  it("hands the sweep the client that can see the project, not the first one filed", async () => {
    const targets = await service.sweepTargets();

    expect(targets).toHaveLength(1);
    // The bug: the saved source was filed first, so its blind client won and
    // every report probe for this project answered 404.
    expect(targets[0].client).toBe(seeingClient);
    expect(targets[0].client).not.toBe(blindClient);
    expect(targets[0].credentialKey).toBe(seeingClient.credentialFingerprint());
  });

  it("tells the sweep which view of the endpoint each target is, so a probe is not shared across credentials", async () => {
    const targets = await service.sweepTargets();

    expect(targets[0].endpointKey).toBe(ENDPOINT);
    expect(targets[0].credentialKey).toMatch(/^[0-9a-f]{16}$/u);
    expect(targets[0].credentialKey).not.toBe("none");
  });
});
