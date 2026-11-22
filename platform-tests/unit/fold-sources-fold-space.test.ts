import { beforeEach, describe, expect, it, vi } from "vitest";
import type { VaultRef } from "player-one/plugin-sdk/vault";

import { FoldSpacesError } from "../../runtime/src/knowledge/fold-spaces/client.js";
import {
  createFoldSourcesService,
  type FoldSourcesServiceDependencies,
  type ManualFoldSourceRecord,
} from "../../runtime/src/knowledge/fold-sources/service.js";
import { FoldSourcesError } from "../../runtime/src/knowledge/fold-sources/types.js";

const PROJECT_ID = "cdb9f4d5-1111-4111-8111-111111111111";
const QUERY_URL = "https://query.spaces.example";
const CONTROL_URL = "https://control.spaces.example";
const SPACE = "docs-a1b2";
const TOKEN_REF = {
  source: "vault",
  provider: "player-one",
  id: "captured-pat",
} as const satisfies VaultRef;

describe("connecting a Fold Space as a Fold Source", () => {
  let sources: Map<string, ManualFoldSourceRecord>;
  let deps: FoldSourcesServiceDependencies;

  beforeEach(() => {
    sources = new Map();
    const links = new Map<string, Set<string>>();
    deps = {
      resolveProject: vi.fn(async () => PROJECT_ID),
      listProjects: vi.fn(async () => [{ id: PROJECT_ID, name: "Testing" }]),
      listAgentProjectIds: vi.fn(async () => [PROJECT_ID]),
      projectChangeRefusal: vi.fn(async () => undefined),
      listManualSources: vi.fn(async () => ({
        items: [],
        total: 0,
        projectIdsBySourceId: new Map(),
      })),
      getManualSource: vi.fn(async (id) => sources.get(id) ?? null),
      findSourceByIdentity: vi.fn(
        async (endpointUrl, foldProjectId) =>
          [...sources.values()].find(
            (s) => s.endpointUrl === endpointUrl && s.foldProjectId === foldProjectId,
          ) ?? null,
      ),
      createOrPromoteManualSource: vi.fn(async (source, projectId) => {
        sources.set(source.id, { ...source, custom: true, updatedAt: "2026-11-12T00:00:00.000Z" });
        if (projectId) links.set(source.id, new Set([projectId]));
      }),
      upsertManualSource: vi.fn(async (source) => {
        sources.set(source.id, { ...source, custom: true, updatedAt: "2026-11-12T00:00:00.000Z" });
      }),
      setSourceLinkedToProject: vi.fn(async () => undefined),
      listSourceProjectIds: vi.fn(async (id) => [...(links.get(id) ?? [])]),
      deleteManualSource: vi.fn(async (id) => {
        sources.delete(id);
      }),
      listResourceDerivedSourceIds: vi.fn(async () => new Set<string>()),
      isResourceDerivedSource: vi.fn(async () => false),
      hasCredential: vi.fn(async () => false),
      listCredentialSourceIds: vi.fn(async () => new Set<string>()),
      linkCredential: vi.fn(async () => ({ grantCreated: true })),
      unlinkCredential: vi.fn(async () => undefined),
      deleteLegacyCredential: vi.fn(async () => undefined),
      probeFoldProject: vi.fn(async () => {
        throw new Error("a Fold Space must never be opened as a Fold server");
      }),
      resolveInstanceFoldProject: vi.fn(async () => {
        throw new Error("a space id is never resolved as a Fold project slug");
      }),
      probeFoldSpace: vi.fn(async (input) => ({ id: input.space, title: "Docs" })),
      refuseSecondWayToSpace: vi.fn(async () => null),
      agentKeyRefusal: vi.fn(async () => null),
      emitUpdated: vi.fn(async () => undefined),
    };
  });

  const connect = (overrides: Record<string, unknown> = {}) =>
    createFoldSourcesService(deps).create(
      {
        project: PROJECT_ID,
        displayName: "Docs",
        backend: "fold-spaces",
        endpointUrl: QUERY_URL,
        foldProjectId: SPACE,
        controlUrl: CONTROL_URL,
        credentialRef: TOKEN_REF,
        ...overrides,
      },
      { actor: "ui" },
    );

  it("opens the space with its own token, then stores what the backend resolver reads", async () => {
    const { source } = await connect();

    expect(deps.probeFoldSpace).toHaveBeenCalledWith(
      expect.objectContaining({ queryUrl: QUERY_URL, space: SPACE, credentialRef: TOKEN_REF }),
    );
    // The token is granted to the source before the space is opened with it.
    expect(vi.mocked(deps.linkCredential).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.probeFoldSpace).mock.invocationCallOrder[0] ?? 0,
    );
    expect(source).toMatchObject({
      backend: "fold-spaces",
      endpointUrl: QUERY_URL,
      foldProjectId: SPACE,
      controlUrl: CONTROL_URL,
      linkedToProject: true,
    });
    // The space id is the slug, so agents read the space as fold:<space id>.
    const stored = [...sources.values()][0];
    expect(stored).toMatchObject({ backend: "fold-spaces", slug: SPACE, credentialRef: TOKEN_REF });
  });

  it("refuses a plain source for a space a memory account holds, before any grant or call to Fold", async () => {
    vi.mocked(deps.refuseSecondWayToSpace).mockResolvedValueOnce(
      new FoldSourcesError("source_is_connected_memory", "That space is already connected here as the memory Docs."),
    );
    await expect(connect()).rejects.toMatchObject({ code: "source_is_connected_memory" });
    expect(deps.refuseSecondWayToSpace).toHaveBeenCalledWith({ backend: "fold-spaces", foldProjectId: SPACE });
    expect(deps.linkCredential).not.toHaveBeenCalled();
    expect(deps.probeFoldSpace).not.toHaveBeenCalled();
    expect(sources.size).toBe(0);
  });

  it("asks what holds the space for every caller, the pages included: a memory's index record is never made here", async () => {
    vi.mocked(deps.refuseSecondWayToSpace).mockResolvedValue(
      new FoldSourcesError("source_reached_by_account", "The memory account Fold reaches that space."),
    );
    await expect(
      createFoldSourcesService(deps).create(
        {
          project: PROJECT_ID,
          displayName: "Docs",
          backend: "fold-spaces",
          endpointUrl: QUERY_URL,
          foldProjectId: SPACE,
          credentialRef: TOKEN_REF,
        },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "source_reached_by_account" });
    expect(deps.refuseSecondWayToSpace).toHaveBeenCalled();
    expect(deps.linkCredential).not.toHaveBeenCalled();
    expect(sources.size).toBe(0);
  });

  it("needs a token, since there is no instance credential to fall back on", async () => {
    await expect(connect({ credentialRef: undefined })).rejects.toMatchObject({
      code: "fold_space_token_required",
    });
    expect(deps.probeFoldSpace).not.toHaveBeenCalled();
    expect(sources.size).toBe(0);
  });

  it.each([
    ["a traversal", "../other"],
    ["capitals", "Docs-A1"],
    ["a slash", "docs/a1"],
    ["too short", "ab"],
    ["a leading hyphen", "-docs"],
    ["too long", `a${"b".repeat(63)}`],
    ["an encoded traversal", "%2e%2e"],
  ])("refuses a space id with %s before opening anything", async (_label, space) => {
    await expect(connect({ foldProjectId: space })).rejects.toMatchObject({
      code: "fold_space_id_invalid",
    });
    expect(deps.probeFoldSpace).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a plain-HTTP query address",
      { endpointUrl: "http://query.spaces.example" },
      "endpoint_url_insecure",
    ],
    [
      "a query address carrying credentials",
      { endpointUrl: "https://u:p@query.spaces.example" }, // pii-ok: a URL carrying credentials, the case refused
      "endpoint_url_invalid",
    ],
    [
      "a plain-HTTP control address",
      { controlUrl: "http://control.spaces.example" },
      "endpoint_url_insecure",
    ],
    ["an unknown backend", { backend: "fold-cloud" }, "backend_invalid"],
  ])("refuses %s", async (_label, overrides, code) => {
    await expect(connect(overrides)).rejects.toMatchObject({ code });
    expect(sources.size).toBe(0);
  });

  it("refuses a raw token in place of a vault reference", async () => {
    await expect(connect({ token: "pasted-raw-value" })).rejects.toMatchObject({ // secret-scan-ok: a made-up value the service must refuse
      code: "raw_credential_rejected",
    });
  });

  it.each([
    ["unauthorised", 401, "fold_space_token_refused"],
    ["not-found", 404, "fold_space_not_found"],
    ["not-permitted", 403, "fold_space_not_permitted"],
    ["rate-limited", 429, "fold_space_busy"],
    ["owner-suspended", 403, "fold_space_unavailable"],
  ])(
    "explains Fold's %s, keeps Fold's code, saves nothing and drops the new grant",
    async (foldCode, status, code) => {
      vi.mocked(deps.probeFoldSpace).mockRejectedValueOnce(
        new FoldSpacesError({ status, code: foldCode, detail: "from Fold" }),
      );
      const error = await connect().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(FoldSourcesError);
      expect(error).toMatchObject({ code, details: { foldCode, foldDetail: "from Fold" } });
      expect(sources.size).toBe(0);
      expect(deps.unlinkCredential).toHaveBeenCalledWith(expect.any(String), TOKEN_REF);
    },
  );

  it("refuses a space that answers with another id", async () => {
    vi.mocked(deps.probeFoldSpace).mockResolvedValueOnce({ id: "other-space", title: "Other" });
    await expect(connect()).rejects.toMatchObject({ code: "fold_project_mismatch" });
    expect(sources.size).toBe(0);
  });

  it("keeps a source's backend: an update naming the other one is refused", async () => {
    const { source } = await connect();
    await expect(
      createFoldSourcesService(deps).update(
        { project: PROJECT_ID, id: source.id, backend: "fold" },
        { actor: "ui" },
      ),
    ).rejects.toMatchObject({ code: "backend_change_unsupported" });
  });

  it("re-opens the space when its id changes, and keeps it a Fold Space", async () => {
    const { source } = await connect();
    const updated = await createFoldSourcesService(deps).update(
      { project: PROJECT_ID, id: source.id, foldProjectId: "notes-c3d4" },
      { actor: "ui" },
    );
    expect(deps.probeFoldSpace).toHaveBeenLastCalledWith(
      expect.objectContaining({ space: "notes-c3d4" }),
    );
    expect(updated.source).toMatchObject({
      backend: "fold-spaces",
      foldProjectId: "notes-c3d4",
      controlUrl: CONTROL_URL,
    });
    expect([...sources.values()][0]).toMatchObject({ slug: "notes-c3d4" });
  });

  it("leaves a Fold Opensource source as it was: no backend is stored for it", async () => {
    vi.mocked(deps.probeFoldProject).mockResolvedValueOnce({
      id: "20282ba8-2222-4222-8222-222222222222",
      slug: "handbook",
      name: "Handbook",
      provider: "github",
      root_path: "/srv/handbook",
      memory_count: 1,
      include: [],
      exclude: [],
      created_at: "2026-11-12T00:00:00.000Z",
      updated_at: "2026-11-12T00:00:00.000Z",
    });
    const { source } = await createFoldSourcesService(deps).create(
      {
        project: PROJECT_ID,
        displayName: "Handbook",
        endpointUrl: "https://fold.example.com",
        foldProjectId: "20282ba8-2222-4222-8222-222222222222",
        controlUrl: CONTROL_URL,
        credentialRef: TOKEN_REF,
      },
      { actor: "ui" },
    );
    expect(source.backend).toBe("fold");
    expect(source.controlUrl).toBeUndefined();
    expect([...sources.values()][0]?.backend).toBeUndefined();
    expect(deps.probeFoldSpace).not.toHaveBeenCalled();
  });
});
